import { getBytes, hexlify } from "../../ethereUtils";
import { concatBytes, createScheme, type SecretKey } from "./scheme";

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
 * A key must not sign more than {@link maxSignatures} times. Nothing here
 * counts them, so an application that signs a lot has to.
 *
 * Making a key takes a few seconds and a signature about half a second, and both
 * block the thread. In a user interface, run them in a worker.
 *
 * @example
 * const signer = LeanSphincsSigner.fromSeed(crypto.getRandomValues(new Uint8Array(32)));
 * const signature = signer.signHash(safeTxHash);
 */
export class LeanSphincsSigner implements PQSigner {
	readonly publicKey: LeanSphincsPublicKey;
	/** The number of signatures that the key may make. */
	readonly maxSignatures: number = MAX_SIGNATURES;

	// A private field, so that logging or serializing a signer does not expose it.
	readonly #secretKey: SecretKey;

	private constructor(secretKey: SecretKey) {
		this.#secretKey = secretKey;
		this.publicKey = { seed: hexlify(secretKey.P), root: hexlify(secretKey.root) };
	}

	/**
	 * Make the key of a secret seed.
	 * @param seed - 32 random bytes, or their hex string. Whoever has it has the key.
	 */
	static fromSeed(seed: string | Uint8Array): LeanSphincsSigner {
		// a copy, so that the caller can erase its own
		const bytes = Uint8Array.from(getBytes(seed));
		if (bytes.length !== 32) {
			throw new RangeError("the seed must be 32 bytes");
		}
		return new LeanSphincsSigner(SCHEME.keygen(bytes));
	}

	/** Sign a 32-byte hash, as Safe's signer contract verifies it. */
	signHash(hash: string): `0x${string}` {
		return this.signMessage(messageOfHash(hash));
	}

	/** Sign a raw message of 40 bytes. To sign for an account, use {@link signHash}. */
	signMessage(message: string | Uint8Array): `0x${string}` {
		const bytes = getBytes(message);
		if (bytes.length !== MESSAGE_LENGTH) {
			throw new RangeError(`the message must be ${MESSAGE_LENGTH} bytes`);
		}
		return hexlify(SCHEME.sign(this.#secretKey, bytes));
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
