import { encodeAbiParameters, getBytes } from "src/ethereUtils";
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
	EXPERIMENTAL_FALCON_SHARED_SIGNER,
	EXPERIMENTAL_FALCON_SIGNER_FACTORY,
	EXPERIMENTAL_FALCON_SIGNER_PROXY_CREATION_CODE,
	EXPERIMENTAL_FALCON_SIGNER_SINGLETON,
	EXPERIMENTAL_FALCON_VERIFIER,
} from "./constants";
import {
	EXPERIMENTAL_FALCON_SIGNATURE_LENGTH,
	type ExperimentalFalconKeySigner,
	type ExperimentalFalconPublicKey,
	experimentalFalconPublicKeyHash,
	experimentalFalconSignatureWithPublicKey,
} from "./types";

/**
 * Overrides of the Safe Falcon signer contracts that the
 * {@link ExperimentalSafeFalconVerifier} helpers use. Every field defaults
 * to the matching `DEFAULT_*` constant of the class.
 */
export interface ExperimentalFalconVerifierOverrides {
	/** The ETHFALCON verifier contract that a signer names. */
	falconVerifier?: string;
	/** The factory of the signer proxies. */
	falconSignerFactory?: string;
	/** The singleton behind the signer proxies. */
	falconSignerSingleton?: string;
	/** The creation code of a signer proxy. */
	falconSignerProxyCreationCode?: string;
	/** The shared signer. */
	falconSharedSigner?: string;
}

/**
 * The parameters of the `setup` of a new Safe owned with a Falcon key
 * through the shared signer
 * ({@link ExperimentalSafeFalconVerifier.createSafeInitializerCallData}).
 */
export interface ExperimentalFalconSafeInitializerParams
	extends ExperimentalFalconVerifierOverrides,
		ExperimentalSharedSignerSafeInitializerParams {}

/**
 * **EXPERIMENTAL — not ready for production.** Helpers for Safe accounts
 * owned with a Falcon-512 (post-quantum, lattice-based) key, through the
 * Safe Falcon signer contracts
 * (https://github.com/candidelabs/safe-falcon-signer), the counterpart for
 * Falcon of the Safe passkey module. Signatures are verified by ZKNOX's
 * ETHFALCON verifier.
 *
 * As for the other signer contracts in that style, a key owns a Safe
 * through a **signer proxy**, one per public key and verifier
 * ({@link createSignerAddress}), or through the **shared signer**, which
 * reads the key of the Safe that calls it from its storage, and is what
 * lets a Safe be created by its first user operation.
 *
 * The contracts keep the Keccak-256 hash of a key, and a signature carries
 * the key: it is 2088 bytes, an ETHFALCON signature (1064) and the public
 * key (1024). A signer is an `ExperimentalFalconSigner`, or an
 * {@link ExperimentalFalconKeySigner} of your own.
 *
 * `ExperimentalSafeLeanSphincsAccount` is the Safe account class that takes
 * Falcon public keys as owners and signers, and uses these helpers.
 *
 * What makes this unfit for production:
 * - ETHFALCON is not the Falcon of NIST, and neither its verifier nor the
 *   signer contracts are audited;
 * - the contracts are deployed only where somebody ran their deployment
 *   script: the default addresses are where they *would* be;
 * - the verification of a signature takes about 1.35 million gas.
 */
export class ExperimentalSafeFalconVerifier {
	static readonly DEFAULT_FALCON_VERIFIER: string = EXPERIMENTAL_FALCON_VERIFIER;
	static readonly DEFAULT_FALCON_SIGNER_FACTORY: string = EXPERIMENTAL_FALCON_SIGNER_FACTORY;
	static readonly DEFAULT_FALCON_SIGNER_SINGLETON: string = EXPERIMENTAL_FALCON_SIGNER_SINGLETON;
	static readonly DEFAULT_FALCON_SHARED_SIGNER: string = EXPERIMENTAL_FALCON_SHARED_SIGNER;
	static readonly DEFAULT_FALCON_SIGNER_PROXY_CREATION_CODE: string =
		EXPERIMENTAL_FALCON_SIGNER_PROXY_CREATION_CODE;

	/**
	 * The domain tag of the messages that a key signs for a Safe signer:
	 * the message is `MESSAGE_DOMAIN || hash`, 64 bytes
	 * (`keccak256("SafeFalconSigner")`).
	 */
	static readonly MESSAGE_DOMAIN =
		"0x9873904f91a396cf6fd8c021ccf17328d39f24db4a2ce4d72c94ee41d74cd5ad";
	/** The length of the signature that a signer takes, in bytes: an ETHFALCON signature and the public key. */
	static readonly SIGNATURE_LENGTH = EXPERIMENTAL_FALCON_SIGNATURE_LENGTH;
	/**
	 * What the verification of a signature by a signer takes, with room:
	 * the gas to add to a `verificationGasLimit` that was estimated with a
	 * dummy signature ({@link createDummySignerSignaturePair}), whose
	 * verification stops before the verifier is called.
	 */
	static readonly VERIFICATION_GAS_ALLOWANCE = 1_500_000n;

	/**
	 * Compute the deterministic address of the signer proxy of a Falcon
	 * public key: the owner of a Safe owned with that key (other than
	 * through the shared signer). The signer may not be created yet.
	 * @param publicKey - the Falcon public key
	 * @param overrides - overrides for the default values
	 * @returns the signer address
	 */
	public static createSignerAddress(
		publicKey: ExperimentalFalconPublicKey,
		overrides: ExperimentalFalconVerifierOverrides = {},
	): string {
		const cls = ExperimentalSafeFalconVerifier;
		return createSignerProxyAddress(
			overrides.falconSignerFactory ?? cls.DEFAULT_FALCON_SIGNER_FACTORY,
			overrides.falconSignerProxyCreationCode ?? cls.DEFAULT_FALCON_SIGNER_PROXY_CREATION_CODE,
			encodeAbiParameters(
				["address", "bytes32", "address"],
				[
					overrides.falconSignerSingleton ?? cls.DEFAULT_FALCON_SIGNER_SINGLETON,
					experimentalFalconPublicKeyHash(publicKey),
					overrides.falconVerifier ?? cls.DEFAULT_FALCON_VERIFIER,
				],
			),
		);
	}

	/**
	 * Create a MetaTransaction that creates the signer proxy of a Falcon
	 * public key (`createSigner` of the factory). Anyone can send it, and it
	 * does nothing if the signer exists.
	 * @param publicKey - the Falcon public key
	 * @param overrides - overrides for the default values
	 * @returns a metaTransaction
	 */
	public static createDeploySignerMetaTransaction(
		publicKey: ExperimentalFalconPublicKey,
		overrides: ExperimentalFalconVerifierOverrides = {},
	): MetaTransaction {
		const cls = ExperimentalSafeFalconVerifier;
		return {
			to: overrides.falconSignerFactory ?? cls.DEFAULT_FALCON_SIGNER_FACTORY,
			value: 0n,
			data: createCallData(
				"0x98e5f133", // createSigner(bytes32,address)
				["bytes32", "address"],
				[
					experimentalFalconPublicKeyHash(publicKey),
					overrides.falconVerifier ?? cls.DEFAULT_FALCON_VERIFIER,
				],
			),
		};
	}

	/**
	 * Create a MetaTransaction that configures the shared signer of a Safe
	 * with a Falcon public key (`configure`): a **delegate call**, as the
	 * hash of the key is written to the storage of the Safe.
	 * @param publicKey - the Falcon public key
	 * @param overrides - overrides for the default values
	 * @returns a metaTransaction, to execute as a delegate call
	 */
	public static createConfigureSharedSignerMetaTransaction(
		publicKey: ExperimentalFalconPublicKey,
		overrides: ExperimentalFalconVerifierOverrides = {},
	): MetaTransaction {
		const cls = ExperimentalSafeFalconVerifier;
		return {
			to: overrides.falconSharedSigner ?? cls.DEFAULT_FALCON_SHARED_SIGNER,
			value: 0n,
			data: createCallData(
				"0xa7808550", // configure((bytes32,address))
				["bytes32", "address"],
				[
					experimentalFalconPublicKeyHash(publicKey),
					overrides.falconVerifier ?? cls.DEFAULT_FALCON_VERIFIER,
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
	 * @param publicKey - the Falcon public key
	 * @param overrides - overrides for the default values; `prevOwner` is
	 * the owner before the shared signer in the Safe's list of owners, the
	 * sentinel when the shared signer is the first owner (the default)
	 * @returns the two metaTransactions
	 */
	public static createReplaceSharedSignerMetaTransactions(
		accountAddress: string,
		publicKey: ExperimentalFalconPublicKey,
		overrides: ExperimentalFalconVerifierOverrides & { prevOwner?: string } = {},
	): [MetaTransaction, MetaTransaction] {
		const cls = ExperimentalSafeFalconVerifier;
		return createReplaceSharedSignerMetaTransactions(
			accountAddress,
			overrides.falconSharedSigner ?? cls.DEFAULT_FALCON_SHARED_SIGNER,
			cls.createDeploySignerMetaTransaction(publicKey, overrides),
			cls.createSignerAddress(publicKey, overrides),
			overrides.prevOwner,
		);
	}

	/**
	 * The `setup` call data of a Safe owned with a Falcon key through the
	 * shared signer: it enables the ERC-4337 module and configures the
	 * shared signer with the key, both in the delegate call of the setup,
	 * and makes the shared signer the first owner.
	 * @param publicKey - the Falcon public key
	 * @param params - the module of the Safe, its other owners and threshold,
	 * and overrides for the default values
	 * @returns the call data of `setup`
	 */
	public static createSafeInitializerCallData(
		publicKey: ExperimentalFalconPublicKey,
		params: ExperimentalFalconSafeInitializerParams,
	): string {
		const cls = ExperimentalSafeFalconVerifier;
		return createSharedSignerSafeInitializerCallData(
			params.falconSharedSigner ?? cls.DEFAULT_FALCON_SHARED_SIGNER,
			cls.createConfigureSharedSignerMetaTransaction(publicKey, params),
			params,
		);
	}

	/**
	 * The message that a key signs for a hash that a Safe has its owners
	 * sign: the domain tag of the Safe signers, then the hash.
	 * @param hash - the hash, a 0x-prefixed hex string of 32 bytes
	 * @returns the message, a 0x-prefixed hex string of 64 bytes
	 */
	public static createMessageToSign(hash: string): string {
		if (getBytes(hash).length !== 32) {
			throw new RangeError("a hash to sign is 32 bytes");
		}
		return `${ExperimentalSafeFalconVerifier.MESSAGE_DOMAIN}${hash.slice(2).toLowerCase()}`;
	}

	/**
	 * A signer's signature of a hash, as a Safe signer takes it: its
	 * ETHFALCON signature of the tagged hash, followed by its public key.
	 * @param signer - the Falcon signer
	 * @param hash - the hash, a 0x-prefixed hex string of 32 bytes
	 * @returns the signature, 2088 bytes; a promise of it for a signer that signs asynchronously
	 */
	public static signHash(
		signer: ExperimentalFalconKeySigner,
		hash: string,
	): string | Promise<string> {
		const signature = signer.signMessage(ExperimentalSafeFalconVerifier.createMessageToSign(hash));
		return typeof signature === "string"
			? experimentalFalconSignatureWithPublicKey(signature, signer.publicKey)
			: signature.then((s) => experimentalFalconSignatureWithPublicKey(s, signer.publicKey));
	}

	/**
	 * A signer/signature pair of a Falcon signature, for
	 * `formatSignaturesToUseroperationSignature` and the other signature
	 * helpers of `SafeAccount`: a contract signature of the owner
	 * `signerAddress`.
	 * @param signerAddress - the owner that the Safe asks: the signer proxy
	 * of the key ({@link createSignerAddress}) or the shared signer
	 * @param signature - the signature, 2088 bytes ({@link signHash})
	 * @returns the pair
	 */
	public static createSignerSignaturePair(
		signerAddress: string,
		signature: string,
	): SignerSignaturePair {
		const length = getBytes(signature).length;
		if (length !== ExperimentalSafeFalconVerifier.SIGNATURE_LENGTH) {
			throw new RangeError(
				`a Falcon signature with its public key is ${ExperimentalSafeFalconVerifier.SIGNATURE_LENGTH} bytes, got ${length}`,
			);
		}
		return { signer: signerAddress, signature, isContractSignature: true };
	}

	/**
	 * A dummy signer/signature pair for gas estimation
	 * (`dummySignerSignaturePairs` of `createUserOperation`): a signature of
	 * the right length, and without zero bytes, as a real one nearly is, so
	 * that its calldata is priced as a real one's.
	 *
	 * Its public key is the key of no signer, so its verification stops
	 * before the verifier is called: add {@link VERIFICATION_GAS_ALLOWANCE}
	 * to the `verificationGasLimit` that is estimated with it.
	 * @param signerAddress - the owner that the Safe asks: the signer proxy
	 * of the key or the shared signer
	 * @returns the pair
	 */
	public static createDummySignerSignaturePair(signerAddress: string): SignerSignaturePair {
		return {
			signer: signerAddress,
			signature: `0x${"ee".repeat(ExperimentalSafeFalconVerifier.SIGNATURE_LENGTH)}`,
			isContractSignature: true,
		};
	}
}

/** Params for {@link fromExperimentalSafeFalcon}. */
export interface FromExperimentalSafeFalconParams extends ExperimentalFalconVerifierOverrides {
	/** What signs. */
	signer: ExperimentalFalconKeySigner;
	/**
	 * Whether the Safe asks the shared signer (true: the first user
	 * operation of a Safe created with the key, which replaces the shared
	 * signer) or the signer proxy of the key (false). As for
	 * `fromSafeWebauthn`: `userOperation.nonce === 0n`.
	 */
	isInit: boolean;
}

/**
 * **EXPERIMENTAL — not ready for production.** Wrap a Falcon signer as an
 * {@link ExternalSigner} for the `signUserOperationWithSigners` methods of
 * the Safe accounts: a contract signer, whose address is the shared signer
 * or the signer proxy of the key.
 */
export function fromExperimentalSafeFalcon(
	params: FromExperimentalSafeFalconParams,
): ExternalSigner<unknown> {
	const { signer, isInit, ...overrides } = params;
	const address = isInit
		? (overrides.falconSharedSigner ?? ExperimentalSafeFalconVerifier.DEFAULT_FALCON_SHARED_SIGNER)
		: ExperimentalSafeFalconVerifier.createSignerAddress(signer.publicKey, overrides);

	return {
		address: address as `0x${string}`,
		type: "contract",
		signHash: async (hash) =>
			(await ExperimentalSafeFalconVerifier.signHash(signer, hash)) as `0x${string}`,
	};
}
