// leanSPHINCS-160 in WebAssembly: js/lean-sphincs.mjs of
// https://github.com/candidelabs/lean-sphincs-wasm, with types, and with the
// module read from this package in the place of a file next to it.
//
// This is experimental: do not use it for keys that matter.

import { LEAN_SPHINCS_WASM_BASE64 } from "./module";

/** Bytes of a secret seed. */
export const SEED_LENGTH = 32;
/** Bytes of a public key: PK.seed || PK.root. */
export const PUBLIC_KEY_LENGTH = 40;
/** Bytes of a message. */
export const MESSAGE_LENGTH = 40;
/** Bytes of a signature. */
export const SIGNATURE_LENGTH = 6772;
/** Bytes of a leaf of the top tree of a key. */
export const LEAF_LENGTH = 20;

/** How much of the top tree a signer keeps, and with it how often the key may sign. */
export type LeanSphincsProfile = "standard" | "automated";

/**
 * The profiles of a key. A seed gives another key in each.
 */
export const PROFILES = Object.freeze({
	/** 2^10 leaves: 130,687 signatures. */
	standard: Object.freeze({ b: 10, leaves: 1 << 10, maxSignatures: 130_687 }),
	/** 2^20 leaves: 33,981,680 signatures. About a thousand times the work to make. */
	automated: Object.freeze({ b: 20, leaves: 1 << 20, maxSignatures: 33_981_680 }),
});

/** A key in the memory of the module. */
export interface WasmKey {
	/** PK.seed || PK.root, 40 bytes. */
	readonly publicKey: Uint8Array;
	readonly profile: LeanSphincsProfile;
	/** The number of signing requests that the key may serve. Nothing here counts them. */
	readonly maxSignatures: number;
	/**
	 * Sign a 40-byte message. The same key and message give the same signature.
	 * It is computed twice and compared, against faults of the machine.
	 */
	sign(message: Uint8Array): Uint8Array;
	/** The leaves of the top tree, to keep: with the seed, keyFromLeaves makes the key again. Not secret. */
	leaves(): Uint8Array;
	/** Wipes the secrets of the key in the memory of the module, and frees it. It signs no more. */
	free(): void;
}

/** What the module exports: src/ffi.rs of lean-sphincs-wasm. */
interface Exports {
	memory: WebAssembly.Memory;
	ls_alloc(length: number): number;
	ls_dealloc(pointer: number, length: number): void;
	ls_top_leaves(seed: number, b: number, start: number, end: number, out: number): number;
	ls_key_from_leaves(seed: number, b: number, leaves: number, count: number): number;
	ls_key_generate(seed: number, b: number): number;
	ls_key_free(key: number): void;
	ls_key_public_key(key: number, out: number): void;
	ls_key_leaves(key: number, out: number): void;
	ls_sign(key: number, message: number, out: number): number;
	ls_verify(
		publicKey: number,
		publicKeyLength: number,
		message: number,
		messageLength: number,
		signature: number,
		signatureLength: number,
	): number;
}

function profileOf(name: LeanSphincsProfile) {
	if (!Object.hasOwn(PROFILES, name)) {
		throw new RangeError(`unknown leanSPHINCS profile: ${name} (standard or automated)`);
	}
	return PROFILES[name];
}

function bytesOf(value: Uint8Array, length: number | undefined, name: string): Uint8Array {
	if (!(value instanceof Uint8Array)) {
		throw new TypeError(`${name} must be a Uint8Array`);
	}
	if (length !== undefined && value.length !== length) {
		throw new RangeError(`${name} must be ${length} bytes`);
	}
	return value;
}

function wasmBytes(): Uint8Array<ArrayBuffer> {
	const text = atob(LEAN_SPHINCS_WASM_BASE64);
	const bytes = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i++) {
		bytes[i] = text.charCodeAt(i);
	}
	return bytes;
}

let loading: Promise<LeanSphincsWasm> | undefined;

/**
 * The module, loaded once: it is compiled at the first call, and not before.
 */
export function loadLeanSphincsWasm(): Promise<LeanSphincsWasm> {
	loading ??= (async () => {
		const module = await WebAssembly.compile(wasmBytes());
		const instance = await WebAssembly.instantiate(module, {});
		return new LeanSphincsWasm(instance.exports as unknown as Exports, module);
	})();
	// a failure is not kept: the next call tries again
	loading.catch(() => {
		loading = undefined;
	});
	return loading;
}

/** A loaded module. Make one with {@link loadLeanSphincsWasm}. */
export class LeanSphincsWasm {
	readonly #wasm: Exports;
	/** The compiled module, to hand to workers: it can be posted to them. */
	readonly module: WebAssembly.Module;

	constructor(exports: Exports, module: WebAssembly.Module) {
		this.#wasm = exports;
		this.module = module;
	}

	/** Copies `bytes` into the memory of the module. Free it with #free. */
	#put(bytes: Uint8Array): number {
		const pointer = this.#wasm.ls_alloc(bytes.length);
		new Uint8Array(this.#wasm.memory.buffer, pointer, bytes.length).set(bytes);
		return pointer;
	}

	/** A copy of `length` bytes of the memory of the module. */
	#get(pointer: number, length: number): Uint8Array {
		return new Uint8Array(this.#wasm.memory.buffer, pointer, length).slice();
	}

	#free(pointer: number, length: number): void {
		// wipes, then frees
		this.#wasm.ls_dealloc(pointer, length);
	}

	/**
	 * The key of a seed. A standard key takes a tenth of a second, and an
	 * automated one more than a minute: see {@link topLeaves} to share that work.
	 *
	 * @param seed - 32 random bytes. Whoever has them has the key.
	 */
	generateKey(seed: Uint8Array, profile: LeanSphincsProfile = "standard"): WasmKey {
		const { b } = profileOf(profile);
		const seedAt = this.#put(bytesOf(seed, SEED_LENGTH, "the seed"));
		try {
			return this.#key(this.#wasm.ls_key_generate(seedAt, b), profile);
		} finally {
			this.#free(seedAt, SEED_LENGTH);
		}
	}

	/**
	 * The leaves `start` to `end - 1` of the top tree of a key, 20 bytes each.
	 * This is nearly all of the work of making a key, and the leaves do not
	 * depend on each other: workers can each do a range, and
	 * {@link keyFromComputedLeaves} puts them together. The leaves are not secret.
	 */
	topLeaves(seed: Uint8Array, profile: LeanSphincsProfile, start: number, end: number): Uint8Array {
		const { b, leaves } = profileOf(profile);
		if (
			!Number.isInteger(start) ||
			!Number.isInteger(end) ||
			start < 0 ||
			start > end ||
			end > leaves
		) {
			throw new RangeError(`the leaves of a ${profile} key are 0 to ${leaves}`);
		}
		const length = (end - start) * LEAF_LENGTH;
		const seedAt = this.#put(bytesOf(seed, SEED_LENGTH, "the seed"));
		const out = this.#wasm.ls_alloc(length);
		try {
			if (this.#wasm.ls_top_leaves(seedAt, b, start, end, out) !== 0) {
				throw new Error("leanSPHINCS: no leaves");
			}
			return this.#get(out, length);
		} finally {
			this.#free(seedAt, SEED_LENGTH);
			this.#free(out, length);
		}
	}

	/**
	 * The key of a seed, from all of the leaves of its top tree, in order:
	 * those of {@link topLeaves}, or of the `leaves()` of the key, kept from
	 * an earlier time.
	 *
	 * @param publicKey - the key that is expected, kept with the seed: leaves
	 * of another seed or profile, or changed ones, are refused. A key of
	 * other leaves must not sign. Its signatures do not verify, and whoever
	 * chose the leaves can come to forge those of the real key with them.
	 */
	keyFromLeaves(
		seed: Uint8Array,
		profile: LeanSphincsProfile,
		leaves: Uint8Array,
		publicKey: Uint8Array,
	): WasmKey {
		bytesOf(publicKey, PUBLIC_KEY_LENGTH, "the public key");
		const key = this.keyFromComputedLeaves(seed, profile, leaves);
		if (!key.publicKey.every((byte, at) => byte === publicKey[at])) {
			key.free();
			throw new Error("leanSPHINCS: these are not the leaves of the key that is expected");
		}
		return key;
	}

	/**
	 * {@link keyFromLeaves} without the public key, for leaves that
	 * {@link topLeaves} gave in this process and that nothing else could
	 * change: a key is first made this way. For leaves that were kept, use
	 * keyFromLeaves.
	 */
	keyFromComputedLeaves(
		seed: Uint8Array,
		profile: LeanSphincsProfile,
		leaves: Uint8Array,
	): WasmKey {
		const { b, leaves: count } = profileOf(profile);
		bytesOf(leaves, count * LEAF_LENGTH, `the leaves of a ${profile} key`);
		const seedAt = this.#put(bytesOf(seed, SEED_LENGTH, "the seed"));
		const leavesAt = this.#put(leaves);
		try {
			return this.#key(this.#wasm.ls_key_from_leaves(seedAt, b, leavesAt, count), profile);
		} finally {
			this.#free(seedAt, SEED_LENGTH);
			this.#free(leavesAt, leaves.length);
		}
	}

	#key(handle: number, profile: LeanSphincsProfile): WasmKey {
		if (handle === 0) {
			throw new Error("leanSPHINCS: no key");
		}
		const wasm = this.#wasm;
		const out = wasm.ls_alloc(PUBLIC_KEY_LENGTH);
		wasm.ls_key_public_key(handle, out);
		const publicKey = this.#get(out, PUBLIC_KEY_LENGTH);
		this.#free(out, PUBLIC_KEY_LENGTH);

		let freed = false;
		const live = () => {
			if (freed) throw new Error("leanSPHINCS: the key was freed");
		};
		return {
			publicKey,
			profile,
			maxSignatures: PROFILES[profile].maxSignatures,
			sign: (message) => {
				live();
				const messageAt = this.#put(bytesOf(message, MESSAGE_LENGTH, "the message"));
				const signatureAt = wasm.ls_alloc(SIGNATURE_LENGTH);
				try {
					const result = wasm.ls_sign(handle, messageAt, signatureAt);
					if (result === -2) {
						// made twice, the two differ, or it does not verify: a computation
						// went wrong, and such a signature helps a forger
						throw new Error(
							"leanSPHINCS: a computation went wrong, and the signature is not given",
						);
					}
					if (result !== 0) {
						throw new Error("leanSPHINCS: no signature");
					}
					return this.#get(signatureAt, SIGNATURE_LENGTH);
				} finally {
					this.#free(messageAt, MESSAGE_LENGTH);
					this.#free(signatureAt, SIGNATURE_LENGTH);
				}
			},
			leaves: () => {
				live();
				const length = PROFILES[profile].leaves * LEAF_LENGTH;
				const at = wasm.ls_alloc(length);
				try {
					wasm.ls_key_leaves(handle, at);
					return this.#get(at, length);
				} finally {
					this.#free(at, length);
				}
			},
			free: () => {
				if (!freed) {
					freed = true;
					wasm.ls_key_free(handle);
				}
			},
		};
	}

	/**
	 * Whether `signature` is one of `message` under `publicKey`. Inputs of
	 * another length are not. It does not depend on the profile of the key.
	 */
	verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
		bytesOf(publicKey, undefined, "the public key");
		bytesOf(message, undefined, "the message");
		bytesOf(signature, undefined, "the signature");
		// before anything is copied: the memory of the module grows and does not shrink,
		// and a copy that is too large for it is a trap
		if (
			publicKey.length !== PUBLIC_KEY_LENGTH ||
			message.length !== MESSAGE_LENGTH ||
			signature.length !== SIGNATURE_LENGTH
		) {
			return false;
		}
		const publicKeyAt = this.#put(publicKey);
		const messageAt = this.#put(message);
		const signatureAt = this.#put(signature);
		try {
			return (
				this.#wasm.ls_verify(
					publicKeyAt,
					publicKey.length,
					messageAt,
					message.length,
					signatureAt,
					signature.length,
				) === 1
			);
		} finally {
			this.#free(publicKeyAt, publicKey.length);
			this.#free(messageAt, message.length);
			this.#free(signatureAt, signature.length);
		}
	}
}
