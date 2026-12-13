import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";
import { getBytes, hexlify } from "src/ethereUtils";

// A passkey as the source of a post-quantum key. Passkeys sign with P-256,
// which a quantum computer breaks, but the PRF extension of WebAuthn has an
// authenticator evaluate a secret keyed function (HMAC-SHA-256, the
// hmac-secret extension of CTAP2) of a value that the application gives: a
// secret that only the passkey gives back, behind the user verification of
// the device, and that is not derived from its P-256 key. Here that secret
// is the seed of a post-quantum key, which signs in software.
//
// The passkey then never signs anything that goes on chain, and its public
// key owns nothing.

/** The length of the output of the PRF extension, in bytes. */
const PRF_OUTPUT_LENGTH = 32;

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/**
 * The value that the PRF of a passkey is evaluated on by default. The
 * output depends on it: an application that changes it gets other keys.
 */
export const EXPERIMENTAL_PASSKEY_PRF_DEFAULT_INPUT =
	"abstractionkit/passkey-prf/post-quantum-key/v1";

/** The post-quantum schemes that a seed is derived for: each has its own seeds. */
export type ExperimentalPasskeyPrfScheme = "leanSPHINCS" | "falcon";

/** What tells the seeds derived from one PRF output apart. */
export interface ExperimentalPasskeyPrfSeedOptions {
	/**
	 * The index of the key: 0 by default. A passkey gives a new key for
	 * each index, to replace a key with (a leanSPHINCS key signs a limited
	 * number of messages).
	 */
	index?: number;
}

/** The `extensions` of a WebAuthn request that evaluates the PRF of a passkey. */
export interface ExperimentalPasskeyPrfExtension {
	prf: { eval: { first: Uint8Array } };
}

/** What of a WebAuthn credential the PRF output is read from. */
export interface ExperimentalPasskeyPrfCredential {
	getClientExtensionResults: () => unknown;
}

/** What of `navigator.credentials` the PRF output is asked through. */
export interface ExperimentalPasskeyCredentialsContainer {
	// biome-ignore lint/suspicious/noExplicitAny: the options and the result of navigator.credentials.get, which are the browser's
	get: (options: any) => any;
}

/** Params for {@link experimentalRequestPasskeyPrfOutput}. */
export interface ExperimentalRequestPasskeyPrfOutputParams {
	/** The relying party of the passkey: the domain it was created for. */
	rpId: string;
	/**
	 * The id of the passkey (`rawId` of the credential). Without it, the
	 * authenticator offers the user the passkeys it has for the relying party.
	 */
	credentialId?: Uint8Array | ArrayBuffer;
	/** The value that the PRF is evaluated on. Defaults to {@link EXPERIMENTAL_PASSKEY_PRF_DEFAULT_INPUT}. */
	prfInput?: string | Uint8Array;
	/** `navigator.credentials` by default: what asks the authenticator. */
	credentials?: ExperimentalPasskeyCredentialsContainer;
}

/**
 * **EXPERIMENTAL — not ready for production.** The `extensions` to add to
 * the options of `navigator.credentials.get` (or `create`) so that the
 * authenticator evaluates the PRF of the passkey.
 *
 * @example
 * const credential = await navigator.credentials.get({
 *   publicKey: { challenge, rpId, userVerification: "required", extensions: experimentalCreatePasskeyPrfExtension() },
 * });
 * const signer = ExperimentalLeanSphincsSigner.fromPasskeyPrf(experimentalGetPasskeyPrfOutput(credential));
 * @param prfInput - the value that the PRF is evaluated on; the same value gives the same output
 * @returns the extensions
 */
export function experimentalCreatePasskeyPrfExtension(
	prfInput: string | Uint8Array = EXPERIMENTAL_PASSKEY_PRF_DEFAULT_INPUT,
): ExperimentalPasskeyPrfExtension {
	const first = typeof prfInput === "string" ? utf8(prfInput) : Uint8Array.from(prfInput);
	if (first.length === 0) {
		throw new RangeError("the input of the PRF can't be empty");
	}
	return { prf: { eval: { first } } };
}

/**
 * **EXPERIMENTAL — not ready for production.** Read the output of the PRF
 * from the credential that `navigator.credentials.get` returned for a
 * request with {@link experimentalCreatePasskeyPrfExtension}.
 * @param credential - the credential
 * @returns the 32 bytes of the PRF output: **a secret**
 * @throws if there is no PRF output: the authenticator, or the browser,
 * does not support the PRF extension, or the request did not ask for it
 */
export function experimentalGetPasskeyPrfOutput(
	credential: ExperimentalPasskeyPrfCredential,
): Uint8Array {
	const results = (
		credential.getClientExtensionResults() as
			| { prf?: { results?: { first?: ArrayBuffer | Uint8Array } } }
			| undefined
	)?.prf?.results?.first;
	if (results == null) {
		throw new Error(
			"the credential has no PRF output: the authenticator or the browser does not support " +
				"the PRF extension of WebAuthn, or the request did not ask for it",
		);
	}
	const output = results instanceof Uint8Array ? Uint8Array.from(results) : new Uint8Array(results);
	if (output.length !== PRF_OUTPUT_LENGTH) {
		throw new RangeError(`a PRF output is ${PRF_OUTPUT_LENGTH} bytes, got ${output.length}`);
	}
	return output;
}

/**
 * **EXPERIMENTAL — not ready for production.** Ask a passkey for the
 * output of its PRF: a WebAuthn assertion, with user verification, whose
 * signature is not used.
 * @param params - the relying party, the passkey, and the input of the PRF
 * @returns the 32 bytes of the PRF output: **a secret**
 */
export async function experimentalRequestPasskeyPrfOutput(
	params: ExperimentalRequestPasskeyPrfOutputParams,
): Promise<Uint8Array> {
	const credentials =
		params.credentials ??
		(globalThis as { navigator?: { credentials?: ExperimentalPasskeyCredentialsContainer } })
			.navigator?.credentials;
	if (credentials == null) {
		throw new Error("there is no navigator.credentials here: pass `credentials`");
	}
	// nothing verifies the assertion: its challenge only has to be there
	const challenge = new Uint8Array(32);
	globalThis.crypto?.getRandomValues?.(challenge);
	const credential = await credentials.get({
		publicKey: {
			challenge,
			rpId: params.rpId,
			...(params.credentialId == null
				? {}
				: { allowCredentials: [{ type: "public-key", id: params.credentialId }] }),
			userVerification: "required",
			extensions: experimentalCreatePasskeyPrfExtension(params.prfInput),
		},
	});
	if (credential == null) {
		throw new Error("the authenticator returned no credential");
	}
	return experimentalGetPasskeyPrfOutput(credential);
}

/**
 * **EXPERIMENTAL — not ready for production.** Derive the seed of a
 * post-quantum key from the PRF output of a passkey: HKDF-SHA-256 of the
 * output, with the scheme and the index of the key as its context, so that
 * a passkey gives unrelated seeds for each.
 * @param prfOutput - the 32 bytes of the PRF output
 * @param scheme - the scheme that the seed is for
 * @param options - the index of the key
 * @returns the seed, 32 bytes, a 0x-prefixed hex string: **a secret**
 */
export function experimentalDeriveSeedFromPasskeyPrf(
	prfOutput: string | Uint8Array,
	scheme: ExperimentalPasskeyPrfScheme,
	options: ExperimentalPasskeyPrfSeedOptions = {},
): string {
	let output: Uint8Array;
	try {
		output = getBytes(prfOutput);
	} catch {
		throw new TypeError("a PRF output must be a 0x-prefixed hex string or bytes");
	}
	if (output.length !== PRF_OUTPUT_LENGTH) {
		throw new RangeError(`a PRF output is ${PRF_OUTPUT_LENGTH} bytes, got ${output.length}`);
	}
	const index = options.index ?? 0;
	if (!Number.isSafeInteger(index) || index < 0) {
		throw new RangeError("the index of a key is a non-negative integer");
	}
	return hexlify(
		hkdf(
			sha256,
			output,
			utf8("abstractionkit/passkey-prf/seed/v1"),
			utf8(`${scheme}/${index}`),
			32,
		),
	);
}
