import { getBytes, hexlify, keccak256 } from "src/ethereUtils";

/**
 * A Falcon-512 public key as ZKNOX's ETHFALCON verifier takes it: the key
 * in the NTT domain, 1024 bytes (32 words of 16 coefficients of 16 bits).
 * This is not the 897-byte encoding of the Falcon specification; ZKNOX's
 * tooling (https://github.com/ZKNoxHQ/ETHFALCON) gives it.
 */
export interface ExperimentalFalconPublicKey {
	/** The 1024 bytes of the key, a 0x-prefixed hex string. */
	falconPublicKey: string;
}

/**
 * What signs with a Falcon key: an `ExperimentalFalconSigner`, or anything
 * with the public key and a `signMessage` (a signer that lives elsewhere,
 * whose `signMessage` can then return a promise). ETHFALCON is not the
 * Falcon of NIST (its hash-to-point is Keccak-based): standard Falcon
 * libraries do not produce its signatures.
 */
export interface ExperimentalFalconKeySigner {
	publicKey: ExperimentalFalconPublicKey;
	/**
	 * Signs a message with ETHFALCON.
	 * @param message - the bytes to sign, a 0x-prefixed hex string. The
	 * account classes pass the 64 bytes `domain tag || hash`.
	 * @returns the signature as ZKNOX's verifier takes it, 1064 bytes: the
	 * 40-byte salt, then the 32 words of `s2`
	 */
	signMessage: (message: string) => string | Promise<string>;
}

/** The length of a Falcon public key in the NTT domain, in bytes. */
export const EXPERIMENTAL_FALCON_PUBLIC_KEY_LENGTH = 1024;
/** The length of an ETHFALCON signature (salt and `s2`), in bytes. */
export const EXPERIMENTAL_FALCON_RAW_SIGNATURE_LENGTH = 1064;
/**
 * The length of a signature as the Falcon contracts of this SDK take it:
 * the ETHFALCON signature followed by the public key, of which the
 * contracts keep the hash.
 */
export const EXPERIMENTAL_FALCON_SIGNATURE_LENGTH = 2088;

export function isExperimentalFalconPublicKey(
	value: unknown,
): value is ExperimentalFalconPublicKey {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as ExperimentalFalconPublicKey).falconPublicKey === "string"
	);
}

export function isExperimentalFalconKeySigner(
	value: unknown,
): value is ExperimentalFalconKeySigner {
	return (
		typeof value === "object" &&
		value !== null &&
		isExperimentalFalconPublicKey((value as ExperimentalFalconKeySigner).publicKey) &&
		typeof (value as ExperimentalFalconKeySigner).signMessage === "function"
	);
}

function bytesOfLength(value: string, length: number, what: string): string {
	let bytes: Uint8Array;
	try {
		bytes = getBytes(value);
	} catch {
		throw new TypeError(`${what} must be a 0x-prefixed hex string of ${length} bytes`);
	}
	if (bytes.length !== length) {
		throw new RangeError(`${what} must be ${length} bytes, got ${bytes.length}`);
	}
	return hexlify(bytes);
}

/** The 1024 bytes of a Falcon public key, checked. */
export function experimentalFalconPublicKeyBytes(publicKey: ExperimentalFalconPublicKey): string {
	return bytesOfLength(
		publicKey.falconPublicKey,
		EXPERIMENTAL_FALCON_PUBLIC_KEY_LENGTH,
		"a Falcon public key (falconPublicKey)",
	);
}

/**
 * The Keccak-256 hash of a Falcon public key: what a Falcon simple account
 * and a Safe Falcon signer keep of the key.
 */
export function experimentalFalconPublicKeyHash(publicKey: ExperimentalFalconPublicKey): string {
	return keccak256(experimentalFalconPublicKeyBytes(publicKey));
}

/**
 * The signature that the Falcon contracts take, 2088 bytes: an ETHFALCON
 * signature (1064 bytes) followed by the public key that made it.
 */
export function experimentalFalconSignatureWithPublicKey(
	rawSignature: string,
	publicKey: ExperimentalFalconPublicKey,
): string {
	const signature = bytesOfLength(
		rawSignature,
		EXPERIMENTAL_FALCON_RAW_SIGNATURE_LENGTH,
		"an ETHFALCON signature (salt and s2)",
	);
	return `${signature}${experimentalFalconPublicKeyBytes(publicKey).slice(2)}`;
}
