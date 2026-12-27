import { getBytes, hexlify } from "../../ethereUtils";
import type { LeanSphincsPublicKey, PQSigner } from "./LeanSphincsSigner";
import { concatBytes } from "./scheme";
import {
	assertSignatureCount,
	type SignatureCountOptions,
	type SignatureCountStore,
	SignatureCounter,
} from "./signatureCount";
import {
	type LeanSphincsProfile,
	loadLeanSphincsWasm,
	MESSAGE_LENGTH,
	PROFILES,
	SEED_LENGTH,
	type WasmKey,
} from "./wasm/leanSphincsWasm";

export type { LeanSphincsProfile } from "./wasm/leanSphincsWasm";

/** Bytes of a half of a public key. */
const HALF = 20;

/** The message that a signer contract verifies for a hash: the hash, then zero bytes. */
function messageOfHash(hash: string): Uint8Array {
	const bytes = getBytes(hash);
	if (bytes.length !== 32) {
		throw new RangeError("the hash must be 32 bytes");
	}
	return concatBytes(bytes, new Uint8Array(MESSAGE_LENGTH - 32));
}

function seedOf(seed: string | Uint8Array): Uint8Array {
	// a copy, so that the caller can erase its own
	const bytes = Uint8Array.from(getBytes(seed));
	if (bytes.length !== SEED_LENGTH) {
		throw new RangeError(`the seed must be ${SEED_LENGTH} bytes`);
	}
	return bytes;
}

function wholeKey(publicKey: LeanSphincsPublicKey): Uint8Array {
	const seed = getBytes(publicKey.seed);
	const root = getBytes(publicKey.root);
	if (seed.length !== HALF || root.length !== HALF) {
		throw new RangeError(`the halves of a public key are ${HALF} bytes each`);
	}
	return concatBytes(seed, root);
}

/**
 * A leanSPHINCS key in WebAssembly: the keys and the signatures of
 * {@link LeanSphincsSigner}, made by the module of
 * https://github.com/candidelabs/lean-sphincs-wasm, which is part of this
 * package. A standard key takes a tenth of a second and a signature 25 ms, in
 * the place of seconds and half a second.
 *
 * **Experimental.** Do not use it for keys that matter.
 *
 * A key must not sign more than {@link maxSignatures} times. Every signing
 * attempt is counted in the store that the signer is made with, before the
 * key is used, and the signer signs no more at that number. The store is what
 * remembers: one store for a key, wherever the key signs.
 *
 * The secrets of the key are in the memory of the module: call {@link free}
 * when the key is no longer needed, which zeroes them.
 *
 * @example
 * const store = fileSignatureCountStore("lean-sphincs-counts.json", require("node:fs/promises"));
 * const seed = crypto.getRandomValues(new Uint8Array(32));
 * const signer = await WasmLeanSphincsSigner.fromSeed(seed, store, { startAt: 0 });
 * const signature = await signer.signHash(safeTxHash);
 * signer.free();
 */
export class WasmLeanSphincsSigner implements PQSigner {
	readonly publicKey: LeanSphincsPublicKey;
	/** "standard", or "automated": a key that signs far more often, and takes far longer to make. */
	readonly profile: LeanSphincsProfile;
	/** The number of signatures that the key may make. */
	readonly maxSignatures: number;

	// A private field, so that logging or serializing a signer does not expose it.
	readonly #key: WasmKey;
	readonly #counter: SignatureCounter;
	#freed = false;

	private constructor(key: WasmKey, store: SignatureCountStore, options: SignatureCountOptions) {
		this.#key = key;
		this.profile = key.profile;
		this.maxSignatures = key.maxSignatures;
		this.publicKey = {
			seed: hexlify(key.publicKey.subarray(0, HALF)),
			root: hexlify(key.publicKey.subarray(HALF)),
		};
		this.#counter = new SignatureCounter(store, this.publicKey, key.maxSignatures, options);
	}

	/**
	 * Make the key of a secret seed. A standard key is the one that
	 * {@link LeanSphincsSigner.fromSeed} makes of the same seed.
	 *
	 * An automated key takes more than a minute, and blocks the thread for it.
	 * Its work can be shared between workers with {@link topLeaves}, and kept
	 * with {@link leaves}.
	 *
	 * @param seed - 32 random bytes, or their hex string. Whoever has it has the key.
	 * @param store - where the signing attempts of the key are counted
	 * @param options.profile - "standard" (the default) or "automated"
	 * @param options.startAt - the count of a key that the store has not
	 * seen: 0 for a new key. Without it such a key does not sign.
	 */
	static async fromSeed(
		seed: string | Uint8Array,
		store: SignatureCountStore,
		options: SignatureCountOptions & { profile?: LeanSphincsProfile } = {},
	): Promise<WasmLeanSphincsSigner> {
		const bytes = seedOf(seed);
		try {
			// before the work of the key: a signer without a store is not made
			assertSignatureCount(store, options);
			const wasm = await loadLeanSphincsWasm();
			const key = wasm.generateKey(bytes, options.profile ?? "standard");
			const signer = new WasmLeanSphincsSigner(key, store, options);
			await signer.#counter.register();
			return signer;
		} finally {
			bytes.fill(0);
		}
	}

	/**
	 * Make the key of a seed again from the leaves of its top tree, which
	 * {@link leaves} gave at an earlier time: an automated key in a fifth of a
	 * second.
	 *
	 * @param leaves - all of the leaves, 20 bytes each. They are not secret.
	 * @param publicKey - the key that is expected, kept with the seed where
	 * nobody else can change it. Leaves that do not give it are refused: a key
	 * of changed leaves must not sign, because whoever changed them could come
	 * to forge signatures of the real key.
	 * @param store - where the signing attempts of the key are counted: the
	 * store that counted them when the key was made
	 */
	static async fromLeaves(
		seed: string | Uint8Array,
		profile: LeanSphincsProfile,
		leaves: Uint8Array,
		publicKey: LeanSphincsPublicKey,
		store: SignatureCountStore,
		options: SignatureCountOptions = {},
	): Promise<WasmLeanSphincsSigner> {
		const expected = wholeKey(publicKey);
		const bytes = seedOf(seed);
		try {
			assertSignatureCount(store, options);
			const wasm = await loadLeanSphincsWasm();
			const key = wasm.keyFromLeaves(bytes, profile, leaves, expected);
			const signer = new WasmLeanSphincsSigner(key, store, options);
			await signer.#counter.register();
			return signer;
		} finally {
			bytes.fill(0);
		}
	}

	/**
	 * The leaves `start` to `end - 1` of the top tree of a key, 20 bytes each:
	 * nearly all of the work of making it. They do not depend on each other,
	 * so workers can each compute a range. All of them, in order, with the
	 * public key that is expected, give the key: {@link fromLeaves}.
	 */
	static async topLeaves(
		seed: string | Uint8Array,
		profile: LeanSphincsProfile,
		start: number,
		end: number,
	): Promise<Uint8Array> {
		const bytes = seedOf(seed);
		try {
			return (await loadLeanSphincsWasm()).topLeaves(bytes, profile, start, end);
		} finally {
			bytes.fill(0);
		}
	}

	/** The number of leaves of the top tree of a key of a profile. */
	static leafCount(profile: LeanSphincsProfile): number {
		return PROFILES[profile].leaves;
	}

	/** Sign a 32-byte hash, as Safe's signer contract verifies it. One signing attempt. */
	async signHash(hash: string): Promise<`0x${string}`> {
		return this.signMessage(messageOfHash(hash));
	}

	/**
	 * Sign a raw message of 40 bytes. To sign for an account, use {@link signHash}.
	 * One signing attempt: it is counted, and the count saved, before the key is used.
	 *
	 * @throws if the key has made all of its signatures, or if the store has
	 * not seen it and no `startAt` was given
	 */
	async signMessage(message: string | Uint8Array): Promise<`0x${string}`> {
		const bytes = getBytes(message);
		if (bytes.length !== MESSAGE_LENGTH) {
			throw new RangeError(`the message must be ${MESSAGE_LENGTH} bytes`);
		}
		// nothing is asked of a key that was freed, so nothing is counted
		if (this.#freed) {
			throw new Error("leanSPHINCS: the key was freed");
		}
		await this.#counter.attempt();
		return hexlify(this.#key.sign(bytes));
	}

	/** The number of signing attempts of the key so far, as the store has it. */
	signatureCount(): Promise<number> {
		return this.#counter.count();
	}

	/** The leaves of the top tree of the key, for {@link fromLeaves}. They are not secret. */
	leaves(): Uint8Array {
		return this.#key.leaves();
	}

	/** Zeroes the secrets of the key in the memory of the module. The signer signs no more. */
	free(): void {
		this.#freed = true;
		this.#key.free();
	}

	/** Whether a signature of a 32-byte hash is valid, as Safe's signer contract checks it. */
	static async verifyHash(
		publicKey: LeanSphincsPublicKey,
		hash: string,
		signature: string | Uint8Array,
	): Promise<boolean> {
		return WasmLeanSphincsSigner.verifyMessage(publicKey, messageOfHash(hash), signature);
	}

	/** Whether a signature of a raw message is valid. Inputs of another length are not. */
	static async verifyMessage(
		publicKey: LeanSphincsPublicKey,
		message: string | Uint8Array,
		signature: string | Uint8Array,
	): Promise<boolean> {
		const seed = getBytes(publicKey.seed);
		const root = getBytes(publicKey.root);
		if (seed.length !== HALF || root.length !== HALF) {
			return false;
		}
		const wasm = await loadLeanSphincsWasm();
		return wasm.verify(concatBytes(seed, root), getBytes(message), getBytes(signature));
	}
}
