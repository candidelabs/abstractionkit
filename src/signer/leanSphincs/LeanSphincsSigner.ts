import { getBytes, hexlify } from "../../ethereUtils";
import { concatBytes, createScheme, type SecretKey } from "./scheme";
import {
	assertSignatureCount,
	type SignatureCountOptions,
	type SignatureCountStore,
	SignatureCounter,
} from "./signatureCount";

/** A leanSPHINCS public key: its two halves, of 20 bytes each, as 0x-prefixed hex strings. */
export interface LeanSphincsPublicKey {
	/** The first half of the key (`PK.seed`, `PUBKEY_SEED` in Safe's signer contract). Not secret. */
	seed: `0x${string}`;
	/** The second half of the key (`PK.root`, `PUBKEY_ROOT` in Safe's signer contract). */
	root: `0x${string}`;
}

/**
 * A holder of a leanSPHINCS key that signs 32-byte hashes. Implement it to keep
 * the key elsewhere, for example in a worker or behind a remote service.
 */
export interface PQSigner {
	readonly publicKey: LeanSphincsPublicKey;
	/**
	 * Sign `hash` followed by zero bytes up to the length of a message.
	 * @returns the raw signature, with no Safe encoding around it
	 */
	signHash(hash: `0x${string}`): `0x${string}` | Promise<`0x${string}`>;
}

/** Bytes of a message. */
const MESSAGE_LENGTH = 40;

/** The number of signatures that a key may make. */
const MAX_SIGNATURES = 130_687;

/**
 * leanSPHINCS-160: 20-byte halves of the key, 40-byte messages and 6,772-byte
 * signatures. The parameters of the protocol verifier of EIP-8141 and of
 * Safe's signer contract (safe-fndn/safe-smart-account#1191).
 */
const SCHEME = createScheme({
	N: 20,
	LAYERS: [5, 5, 20],
	K: 17,
	V: 40,
	T: 375,
	MESSAGE_LENGTH,
	CONTEXT: "leanSPHINCS:160-v1",
});

/** The message that a signer contract verifies for a hash: the hash, then zero bytes. */
function messageOfHash(hash: string): Uint8Array {
	const bytes = getBytes(hash);
	if (bytes.length !== 32) {
		throw new RangeError("the hash must be 32 bytes");
	}
	return concatBytes(bytes, new Uint8Array(MESSAGE_LENGTH - 32));
}

/**
 * A leanSPHINCS (post-quantum, hash-based) key, in TypeScript, with the 160
 * parameters. Its signatures are the ones that the protocol verifier of
 * EIP-8141 and Safe's `LeanSphincsSigner` contract accept.
 *
 * **Experimental.** The scheme is under audit upstream and may change, and this
 * implementation is not audited. It is not constant time, and it holds the
 * secret seed in memory.
 *
 * A key must not sign more than {@link maxSignatures} times. Every signing
 * attempt is counted in the store that the signer is made with, before the
 * key is used, and the signer signs no more at that number. The store is what
 * remembers: one store for a key, wherever the key signs.
 *
 * Making a key takes a few seconds and a signature about half a second, and both
 * block the thread. In a user interface, run them in a worker.
 *
 * @example
 * const store = fileSignatureCountStore("lean-sphincs-counts.json", require("node:fs/promises"));
 * const seed = crypto.getRandomValues(new Uint8Array(32));
 * const signer = LeanSphincsSigner.fromSeed(seed, store, { startAt: 0 });
 * const signature = await signer.signHash(safeTxHash);
 */
export class LeanSphincsSigner implements PQSigner {
	readonly publicKey: LeanSphincsPublicKey;
	/** The number of signatures that the key may make. */
	readonly maxSignatures: number = MAX_SIGNATURES;

	// A private field, so that logging or serializing a signer does not expose it.
	readonly #secretKey: SecretKey;
	readonly #counter: SignatureCounter;

	private constructor(
		secretKey: SecretKey,
		store: SignatureCountStore,
		options: SignatureCountOptions,
	) {
		this.#secretKey = secretKey;
		this.publicKey = { seed: hexlify(secretKey.P), root: hexlify(secretKey.root) };
		this.#counter = new SignatureCounter(store, this.publicKey, MAX_SIGNATURES, options);
		// not waited for: an attempt waits for it
		void this.#counter.register();
	}

	/**
	 * Make the key of a secret seed.
	 * @param seed - 32 random bytes, or their hex string. Whoever has it has the key.
	 * @param store - where the signing attempts of the key are counted
	 * @param options.startAt - the count of a key that the store has not
	 * seen: 0 for a new key. Without it such a key does not sign.
	 */
	static fromSeed(
		seed: string | Uint8Array,
		store: SignatureCountStore,
		options: SignatureCountOptions = {},
	): LeanSphincsSigner {
		// a copy, so that the caller can erase its own
		const bytes = Uint8Array.from(getBytes(seed));
		if (bytes.length !== 32) {
			throw new RangeError("the seed must be 32 bytes");
		}
		// before the work of the key: a signer without a store is not made
		assertSignatureCount(store, options);
		return new LeanSphincsSigner(SCHEME.keygen(bytes), store, options);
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
		await this.#counter.attempt();
		return hexlify(SCHEME.sign(this.#secretKey, bytes));
	}

	/** The number of signing attempts of the key so far, as the store has it. */
	signatureCount(): Promise<number> {
		return this.#counter.count();
	}

	/** Whether a signature of a 32-byte hash is valid, as Safe's signer contract checks it. */
	static verifyHash(
		publicKey: LeanSphincsPublicKey,
		hash: string,
		signature: string | Uint8Array,
	): boolean {
		return LeanSphincsSigner.verifyMessage(publicKey, messageOfHash(hash), signature);
	}

	/** Whether a signature of a raw message is valid. Inputs of another length are not. */
	static verifyMessage(
		publicKey: LeanSphincsPublicKey,
		message: string | Uint8Array,
		signature: string | Uint8Array,
	): boolean {
		return SCHEME.verify(
			getBytes(publicKey.seed),
			getBytes(publicKey.root),
			getBytes(message),
			getBytes(signature),
		);
	}
}
