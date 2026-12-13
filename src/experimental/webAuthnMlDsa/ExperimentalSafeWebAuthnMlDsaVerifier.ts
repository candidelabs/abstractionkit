import { encodeAbiParameters, getBytes, hexlify, keccak256 } from "src/ethereUtils";
import type { ExternalSigner } from "src/signer/types";
import { type MetaTransaction, Operation } from "src/types";
import type { SignerSignaturePair } from "../../account/Safe/types";
import { createCallData } from "../../utils";
import {
	createReplaceSharedSignerMetaTransactions,
	createSharedSignerSafeInitializerCallData,
	createSignerProxyAddress,
	type ExperimentalSharedSignerSafeInitializerParams,
} from "../safeSignerContracts";
import {
	EXPERIMENTAL_WEBAUTHN_ML_DSA_SHARED_SIGNER,
	EXPERIMENTAL_WEBAUTHN_ML_DSA_SIGNER_FACTORY,
	EXPERIMENTAL_WEBAUTHN_ML_DSA_SIGNER_PROXY_CREATION_CODE,
	EXPERIMENTAL_WEBAUTHN_ML_DSA_SIGNER_SINGLETON,
	EXPERIMENTAL_WEBAUTHN_ML_DSA_VERIFIER,
} from "./constants";
import { expandMlDsa44PublicKey } from "./expandPublicKey";

/**
 * The public key of a WebAuthn credential of the ML-DSA-44 algorithm, as
 * ZKNOX's ML-DSA verifier reads it: the **expanded** key,
 * `abi.encode(bytes aHat, bytes tr, bytes t1)`, some 22,400 bytes, and not
 * the 1312 bytes that an authenticator gives:
 * `ExperimentalSafeWebAuthnMlDsaVerifier.expandPublicKey` expands a key.
 */
export interface ExperimentalWebAuthnMlDsaPublicKey {
	/** The expanded public key, a 0x-prefixed hex string. */
	expandedPublicKey: string;
}

/** A WebAuthn assertion by a credential of the ML-DSA-44 algorithm, as the signer contracts take it. */
export interface ExperimentalWebAuthnMlDsaAssertion {
	/** The authenticator data of the assertion, a 0x-prefixed hex string. */
	authenticatorData: string;
	/**
	 * The fields of the client data JSON after its challenge, without the
	 * braces: for example `"origin":"https://example.com","crossOrigin":false`.
	 */
	clientDataFields: string;
	/** The ML-DSA-44 signature of the assertion, 2420 bytes, a 0x-prefixed hex string. */
	signature: string;
}

/**
 * What signs with a WebAuthn credential of the ML-DSA-44 algorithm: an
 * authenticator, behind a function that asks it for an assertion.
 */
export interface ExperimentalWebAuthnMlDsaKeySigner {
	publicKey: ExperimentalWebAuthnMlDsaPublicKey;
	/**
	 * Asks the authenticator for an assertion of a challenge, with user
	 * verification.
	 * @param challenge - the WebAuthn challenge: the hash to sign, a
	 * 0x-prefixed hex string of 32 bytes
	 * @returns the assertion
	 */
	signChallenge: (
		challenge: string,
	) => ExperimentalWebAuthnMlDsaAssertion | Promise<ExperimentalWebAuthnMlDsaAssertion>;
}

export function isExperimentalWebAuthnMlDsaPublicKey(
	value: unknown,
): value is ExperimentalWebAuthnMlDsaPublicKey {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as ExperimentalWebAuthnMlDsaPublicKey).expandedPublicKey === "string"
	);
}

export function isExperimentalWebAuthnMlDsaKeySigner(
	value: unknown,
): value is ExperimentalWebAuthnMlDsaKeySigner {
	return (
		typeof value === "object" &&
		value !== null &&
		isExperimentalWebAuthnMlDsaPublicKey((value as ExperimentalWebAuthnMlDsaKeySigner).publicKey) &&
		typeof (value as ExperimentalWebAuthnMlDsaKeySigner).signChallenge === "function"
	);
}

/**
 * Overrides of the Safe WebAuthn ML-DSA signer contracts that the
 * {@link ExperimentalSafeWebAuthnMlDsaVerifier} helpers use. Every field
 * defaults to the matching `DEFAULT_*` constant of the class.
 */
export interface ExperimentalWebAuthnMlDsaVerifierOverrides {
	/** The ML-DSA verifier contract that a signer names. */
	webAuthnMlDsaVerifier?: string;
	/** The factory of the public key contracts and of the signer proxies. */
	webAuthnMlDsaSignerFactory?: string;
	/** The singleton behind the signer proxies. */
	webAuthnMlDsaSignerSingleton?: string;
	/** The creation code of a signer proxy. */
	webAuthnMlDsaSignerProxyCreationCode?: string;
	/** The shared signer. */
	webAuthnMlDsaSharedSigner?: string;
}

/**
 * The parameters of the `setup` of a new Safe owned with a WebAuthn ML-DSA
 * credential through the shared signer
 * ({@link ExperimentalSafeWebAuthnMlDsaVerifier.createSafeInitializerCallData}).
 */
export interface ExperimentalWebAuthnMlDsaSafeInitializerParams
	extends ExperimentalWebAuthnMlDsaVerifierOverrides,
		ExperimentalSharedSignerSafeInitializerParams {}

/**
 * **EXPERIMENTAL — not ready for production.** Helpers for Safe accounts
 * owned with a WebAuthn credential (a passkey) of the ML-DSA-44 algorithm
 * (post-quantum, lattice-based), through the Safe WebAuthn ML-DSA signer
 * contracts (https://github.com/candidelabs/safe-webauthn-mldsa-signer),
 * the counterpart for ML-DSA of the Safe passkey module. Signatures are
 * verified by ZKNOX's ML-DSA verifier.
 *
 * As for the other signer contracts in that style, a credential owns a
 * Safe through a **signer proxy**, one per public key and verifier
 * ({@link createSignerAddress}), or through the **shared signer**, which
 * reads the key of the Safe that calls it from its storage.
 *
 * What is particular to ML-DSA: the verifier reads the expanded public key,
 * some 22,400 bytes, from a **public key contract**, which has to be
 * created, once per key, by a transaction of its own
 * ({@link createDeployPublicKeyMetaTransaction}) **before** the first user
 * operation signed with the key: it is too large to be created within one.
 *
 * `ExperimentalSafeLeanSphincsAccount` is the Safe account class that takes
 * these public keys as owners and signers, and uses these helpers.
 *
 * What makes this unfit for production:
 * - neither the verifier nor the signer contracts are audited, and the
 *   message that an ML-DSA authenticator signs is presumed, not tested
 *   against one;
 * - few authenticators make ML-DSA credentials;
 * - the contracts are deployed only where somebody ran their deployment
 *   script: the default addresses are where they *would* be;
 * - the verification of a signature takes about 8 million gas, which
 *   leaves a user operation just under the 10 million of verification gas
 *   that bundlers accept.
 */
export class ExperimentalSafeWebAuthnMlDsaVerifier {
	static readonly DEFAULT_WEBAUTHN_ML_DSA_VERIFIER: string = EXPERIMENTAL_WEBAUTHN_ML_DSA_VERIFIER;
	static readonly DEFAULT_WEBAUTHN_ML_DSA_SIGNER_FACTORY: string =
		EXPERIMENTAL_WEBAUTHN_ML_DSA_SIGNER_FACTORY;
	static readonly DEFAULT_WEBAUTHN_ML_DSA_SIGNER_SINGLETON: string =
		EXPERIMENTAL_WEBAUTHN_ML_DSA_SIGNER_SINGLETON;
	static readonly DEFAULT_WEBAUTHN_ML_DSA_SHARED_SIGNER: string =
		EXPERIMENTAL_WEBAUTHN_ML_DSA_SHARED_SIGNER;
	static readonly DEFAULT_WEBAUTHN_ML_DSA_SIGNER_PROXY_CREATION_CODE: string =
		EXPERIMENTAL_WEBAUTHN_ML_DSA_SIGNER_PROXY_CREATION_CODE;

	/** The length of an ML-DSA-44 signature, in bytes. */
	static readonly ML_DSA_SIGNATURE_LENGTH = 2420;
	/**
	 * What the verification of a signature by a signer takes: the gas to
	 * add to a `verificationGasLimit` that was estimated with a dummy
	 * signature ({@link createDummySignerSignaturePair}), whose verification
	 * stops before the verifier is called.
	 *
	 * The verifier takes about 8.1 million gas, some calls deep in the
	 * validation of a user operation, each of which keeps a 64th of the gas
	 * it has: 8.8 million was not enough in tests. And there is little room
	 * above: the Voltaire bundler refuses a `verificationGasLimit` over 10
	 * million, which the first user operation of a Safe, that also creates
	 * it, comes close to with this.
	 */
	static readonly VERIFICATION_GAS_ALLOWANCE = 9_400_000n;

	private static expandedPublicKeyBytes(publicKey: ExperimentalWebAuthnMlDsaPublicKey): Uint8Array {
		let bytes: Uint8Array;
		try {
			bytes = getBytes(publicKey.expandedPublicKey);
		} catch {
			throw new TypeError("an expanded ML-DSA public key must be a 0x-prefixed hex string");
		}
		if (bytes.length === 0) {
			throw new RangeError("an expanded ML-DSA public key can't be empty");
		}
		return bytes;
	}

	/**
	 * Expand an ML-DSA-44 public key, as an authenticator gives it (1312
	 * bytes, the encoding of FIPS 204), into the public key that these
	 * helpers and `ExperimentalSafeLeanSphincsAccount` take.
	 * @param publicKey - the 1312 bytes of the key, a 0x-prefixed hex string or bytes
	 * @returns the expanded public key
	 */
	public static expandPublicKey(
		publicKey: string | Uint8Array,
	): ExperimentalWebAuthnMlDsaPublicKey {
		return { expandedPublicKey: expandMlDsa44PublicKey(publicKey) };
	}

	/**
	 * Compute the deterministic address of the public key contract of an
	 * expanded ML-DSA public key: the contract that holds the key, which
	 * signers name. It may not be created yet.
	 * @param publicKey - the expanded public key
	 * @param overrides - overrides for the default values
	 * @returns the address of the public key contract
	 */
	public static createPublicKeyAddress(
		publicKey: ExperimentalWebAuthnMlDsaPublicKey,
		overrides: ExperimentalWebAuthnMlDsaVerifierOverrides = {},
	): string {
		const cls = ExperimentalSafeWebAuthnMlDsaVerifier;
		const data = cls.expandedPublicKeyBytes(publicKey);
		// the creation code of the contract: a prefix that returns what follows it, a zero byte and the key
		const length = (data.length + 1).toString(16).padStart(8, "0");
		const creationCode = `0x63${length}80600e6000396000f300${hexlify(data).slice(2)}`;
		// a "proxy" whose creation code is the whole contract, without constructor arguments
		return createSignerProxyAddress(
			overrides.webAuthnMlDsaSignerFactory ?? cls.DEFAULT_WEBAUTHN_ML_DSA_SIGNER_FACTORY,
			creationCode,
			"0x",
		);
	}

	/**
	 * Create a MetaTransaction that creates the public key contract of an
	 * expanded ML-DSA public key (`createPublicKey` of the factory). Anyone
	 * can send it, and it does nothing if the contract exists. It writes
	 * some 22,400 bytes of code, about 5 million gas: a transaction of its
	 * own, to send **before** the first user operation signed with the key.
	 * @param publicKey - the expanded public key
	 * @param overrides - overrides for the default values
	 * @returns a metaTransaction
	 */
	public static createDeployPublicKeyMetaTransaction(
		publicKey: ExperimentalWebAuthnMlDsaPublicKey,
		overrides: ExperimentalWebAuthnMlDsaVerifierOverrides = {},
	): MetaTransaction {
		const cls = ExperimentalSafeWebAuthnMlDsaVerifier;
		return {
			to: overrides.webAuthnMlDsaSignerFactory ?? cls.DEFAULT_WEBAUTHN_ML_DSA_SIGNER_FACTORY,
			value: 0n,
			data: createCallData(
				"0xa75c127b", // createPublicKey(bytes)
				["bytes"],
				[hexlify(cls.expandedPublicKeyBytes(publicKey))],
			),
		};
	}

	/**
	 * Compute the deterministic address of the signer proxy of a public
	 * key: the owner of a Safe owned with that credential (other than
	 * through the shared signer). The signer may not be created yet.
	 * @param publicKey - the expanded public key
	 * @param overrides - overrides for the default values
	 * @returns the signer address
	 */
	public static createSignerAddress(
		publicKey: ExperimentalWebAuthnMlDsaPublicKey,
		overrides: ExperimentalWebAuthnMlDsaVerifierOverrides = {},
	): string {
		const cls = ExperimentalSafeWebAuthnMlDsaVerifier;
		return createSignerProxyAddress(
			overrides.webAuthnMlDsaSignerFactory ?? cls.DEFAULT_WEBAUTHN_ML_DSA_SIGNER_FACTORY,
			overrides.webAuthnMlDsaSignerProxyCreationCode ??
				cls.DEFAULT_WEBAUTHN_ML_DSA_SIGNER_PROXY_CREATION_CODE,
			encodeAbiParameters(
				["address", "address", "address"],
				[
					overrides.webAuthnMlDsaSignerSingleton ?? cls.DEFAULT_WEBAUTHN_ML_DSA_SIGNER_SINGLETON,
					cls.createPublicKeyAddress(publicKey, overrides),
					overrides.webAuthnMlDsaVerifier ?? cls.DEFAULT_WEBAUTHN_ML_DSA_VERIFIER,
				],
			),
		);
	}

	/**
	 * Create a MetaTransaction that creates the signer proxy of a public
	 * key (`createSigner` of the factory). Anyone can send it, and it does
	 * nothing if the signer exists. It does not create the public key
	 * contract ({@link createDeployPublicKeyMetaTransaction}).
	 * @param publicKey - the expanded public key
	 * @param overrides - overrides for the default values
	 * @returns a metaTransaction
	 */
	public static createDeploySignerMetaTransaction(
		publicKey: ExperimentalWebAuthnMlDsaPublicKey,
		overrides: ExperimentalWebAuthnMlDsaVerifierOverrides = {},
	): MetaTransaction {
		const cls = ExperimentalSafeWebAuthnMlDsaVerifier;
		return {
			to: overrides.webAuthnMlDsaSignerFactory ?? cls.DEFAULT_WEBAUTHN_ML_DSA_SIGNER_FACTORY,
			value: 0n,
			data: createCallData(
				"0x04b3bd99", // createSigner(address,address)
				["address", "address"],
				[
					cls.createPublicKeyAddress(publicKey, overrides),
					overrides.webAuthnMlDsaVerifier ?? cls.DEFAULT_WEBAUTHN_ML_DSA_VERIFIER,
				],
			),
		};
	}

	/**
	 * Create a MetaTransaction that configures the shared signer of a Safe
	 * with a public key (`configure`): a **delegate call**, as the address
	 * of the public key contract is written to the storage of the Safe.
	 * @param publicKey - the expanded public key
	 * @param overrides - overrides for the default values
	 * @returns a metaTransaction, to execute as a delegate call
	 */
	public static createConfigureSharedSignerMetaTransaction(
		publicKey: ExperimentalWebAuthnMlDsaPublicKey,
		overrides: ExperimentalWebAuthnMlDsaVerifierOverrides = {},
	): MetaTransaction {
		const cls = ExperimentalSafeWebAuthnMlDsaVerifier;
		return {
			to: overrides.webAuthnMlDsaSharedSigner ?? cls.DEFAULT_WEBAUTHN_ML_DSA_SHARED_SIGNER,
			value: 0n,
			data: createCallData(
				"0xc5119ef9", // configure((address,address))
				["address", "address"],
				[
					cls.createPublicKeyAddress(publicKey, overrides),
					overrides.webAuthnMlDsaVerifier ?? cls.DEFAULT_WEBAUTHN_ML_DSA_VERIFIER,
				],
			),
			operation: Operation.Delegate,
		};
	}

	/**
	 * Create the MetaTransactions that replace the shared signer, as an
	 * owner of a Safe, with the signer proxy of the key: the first creates
	 * the proxy, the second swaps the owners.
	 * @param accountAddress - the Safe
	 * @param publicKey - the expanded public key
	 * @param overrides - overrides for the default values; `prevOwner` is
	 * the owner before the shared signer in the Safe's list of owners, the
	 * sentinel when the shared signer is the first owner (the default)
	 * @returns the two metaTransactions
	 */
	public static createReplaceSharedSignerMetaTransactions(
		accountAddress: string,
		publicKey: ExperimentalWebAuthnMlDsaPublicKey,
		overrides: ExperimentalWebAuthnMlDsaVerifierOverrides & { prevOwner?: string } = {},
	): [MetaTransaction, MetaTransaction] {
		const cls = ExperimentalSafeWebAuthnMlDsaVerifier;
		return createReplaceSharedSignerMetaTransactions(
			accountAddress,
			overrides.webAuthnMlDsaSharedSigner ?? cls.DEFAULT_WEBAUTHN_ML_DSA_SHARED_SIGNER,
			cls.createDeploySignerMetaTransaction(publicKey, overrides),
			cls.createSignerAddress(publicKey, overrides),
			overrides.prevOwner,
		);
	}

	/**
	 * The `setup` call data of a Safe owned with a WebAuthn ML-DSA
	 * credential through the shared signer: it enables the ERC-4337 module
	 * and configures the shared signer with the key, both in the delegate
	 * call of the setup, and makes the shared signer the first owner.
	 * @param publicKey - the expanded public key
	 * @param params - the module of the Safe, its other owners and threshold,
	 * and overrides for the default values
	 * @returns the call data of `setup`
	 */
	public static createSafeInitializerCallData(
		publicKey: ExperimentalWebAuthnMlDsaPublicKey,
		params: ExperimentalWebAuthnMlDsaSafeInitializerParams,
	): string {
		const cls = ExperimentalSafeWebAuthnMlDsaVerifier;
		return createSharedSignerSafeInitializerCallData(
			params.webAuthnMlDsaSharedSigner ?? cls.DEFAULT_WEBAUTHN_ML_DSA_SHARED_SIGNER,
			cls.createConfigureSharedSignerMetaTransaction(publicKey, params),
			params,
		);
	}

	/**
	 * The signature that a signer takes for a WebAuthn assertion:
	 * `abi.encode(bytes authenticatorData, string clientDataFields, bytes signature)`.
	 * @param assertion - the assertion of the authenticator
	 * @returns the signature, a 0x-prefixed hex string
	 */
	public static createSignature(assertion: ExperimentalWebAuthnMlDsaAssertion): string {
		const length = getBytes(assertion.signature).length;
		if (length !== ExperimentalSafeWebAuthnMlDsaVerifier.ML_DSA_SIGNATURE_LENGTH) {
			throw new RangeError(
				`an ML-DSA-44 signature is ${ExperimentalSafeWebAuthnMlDsaVerifier.ML_DSA_SIGNATURE_LENGTH} bytes, got ${length}`,
			);
		}
		return encodeAbiParameters(
			["bytes", "string", "bytes"],
			[assertion.authenticatorData, assertion.clientDataFields, assertion.signature],
		);
	}

	/**
	 * A signer's signature of a hash, as a Safe signer takes it: the
	 * assertion of the hash, as a challenge, by its authenticator.
	 * @param signer - the WebAuthn ML-DSA signer
	 * @param hash - the hash, a 0x-prefixed hex string of 32 bytes
	 * @returns the signature; a promise of it for a signer that signs asynchronously
	 */
	public static signHash(
		signer: ExperimentalWebAuthnMlDsaKeySigner,
		hash: string,
	): string | Promise<string> {
		const cls = ExperimentalSafeWebAuthnMlDsaVerifier;
		const assertion = signer.signChallenge(hash);
		return assertion instanceof Promise
			? assertion.then((a) => cls.createSignature(a))
			: cls.createSignature(assertion);
	}

	/**
	 * A signer/signature pair of a WebAuthn ML-DSA signature, for
	 * `formatSignaturesToUseroperationSignature` and the other signature
	 * helpers of `SafeAccount`: a contract signature of the owner
	 * `signerAddress`.
	 * @param signerAddress - the owner that the Safe asks: the signer proxy
	 * of the key ({@link createSignerAddress}) or the shared signer
	 * @param signature - the signature ({@link createSignature})
	 * @returns the pair
	 */
	public static createSignerSignaturePair(
		signerAddress: string,
		signature: string,
	): SignerSignaturePair {
		if (
			getBytes(signature).length < ExperimentalSafeWebAuthnMlDsaVerifier.ML_DSA_SIGNATURE_LENGTH
		) {
			throw new RangeError(
				"a WebAuthn ML-DSA signature holds an ML-DSA-44 signature of 2420 bytes",
			);
		}
		return { signer: signerAddress, signature, isContractSignature: true };
	}

	/**
	 * A dummy signer/signature pair for gas estimation
	 * (`dummySignerSignaturePairs` of `createUserOperation`): a signature of
	 * the size of a real one, without zero bytes where a real one has
	 * nearly none.
	 *
	 * Its authenticator data lacks the user verification flag, so its
	 * verification stops before the verifier is called: add
	 * {@link VERIFICATION_GAS_ALLOWANCE} to the `verificationGasLimit` that
	 * is estimated with it.
	 * @param signerAddress - the owner that the Safe asks: the signer proxy
	 * of the key or the shared signer
	 * @returns the pair
	 */
	public static createDummySignerSignaturePair(signerAddress: string): SignerSignaturePair {
		return {
			signer: signerAddress,
			signature: ExperimentalSafeWebAuthnMlDsaVerifier.createSignature({
				// 37 bytes whose flags (the 33rd) have no user verification bit
				authenticatorData: `0x${"eb".repeat(37)}`,
				clientDataFields: '"origin":"https://dummy.example.com","crossOrigin":false',
				signature: `0x${"ee".repeat(ExperimentalSafeWebAuthnMlDsaVerifier.ML_DSA_SIGNATURE_LENGTH)}`,
			}),
			isContractSignature: true,
		};
	}

	/**
	 * The Keccak-256 hash of an expanded public key: a short name for it.
	 * @param publicKey - the expanded public key
	 * @returns the hash
	 */
	public static createPublicKeyHash(publicKey: ExperimentalWebAuthnMlDsaPublicKey): string {
		return keccak256(ExperimentalSafeWebAuthnMlDsaVerifier.expandedPublicKeyBytes(publicKey));
	}
}

/** Params for {@link fromExperimentalSafeWebAuthnMlDsa}. */
export interface FromExperimentalSafeWebAuthnMlDsaParams
	extends ExperimentalWebAuthnMlDsaVerifierOverrides {
	/** What signs. */
	signer: ExperimentalWebAuthnMlDsaKeySigner;
	/**
	 * Whether the Safe asks the shared signer (true: the first user
	 * operation of a Safe created with the key, which replaces the shared
	 * signer) or the signer proxy of the key (false).
	 */
	isInit: boolean;
}

/**
 * **EXPERIMENTAL — not ready for production.** Wrap a WebAuthn ML-DSA
 * signer as an {@link ExternalSigner} for the `signUserOperationWithSigners`
 * methods of the Safe accounts: a contract signer, whose address is the
 * shared signer or the signer proxy of the key.
 */
export function fromExperimentalSafeWebAuthnMlDsa(
	params: FromExperimentalSafeWebAuthnMlDsaParams,
): ExternalSigner<unknown> {
	const { signer, isInit, ...overrides } = params;
	const address = isInit
		? (overrides.webAuthnMlDsaSharedSigner ??
			ExperimentalSafeWebAuthnMlDsaVerifier.DEFAULT_WEBAUTHN_ML_DSA_SHARED_SIGNER)
		: ExperimentalSafeWebAuthnMlDsaVerifier.createSignerAddress(signer.publicKey, overrides);

	return {
		address: address as `0x${string}`,
		type: "contract",
		signHash: async (hash) =>
			(await ExperimentalSafeWebAuthnMlDsaVerifier.signHash(signer, hash)) as `0x${string}`,
	};
}
