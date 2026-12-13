import type { Bundler } from "src/Bundler";
import { Safe_L2_V1_5_0 } from "src/constants";
import { privateKeyToAddress, signHash } from "src/ethereUtils";
import { SafeAccountFactory } from "src/factory/SafeAccountFactory";
import type { ExternalSigner, MultiOpSignContext } from "src/signer/types";
import type { JsonRpcNode, Transport } from "src/transport";
import type {
	MetaTransaction,
	OnChainIdentifierParamsType,
	StateOverrideSet,
	UserOperationV9,
} from "src/types";
import { generateMerkleProofs } from "../../account/Safe/MerkleTree";
import { SafeAccount } from "../../account/Safe/SafeAccount";
import { SafeMultiChainSigAccountV1 } from "../../account/Safe/SafeMultiChainSigAccount";
import { SafeMultiChainSigAccountV2 } from "../../account/Safe/SafeMultiChainSigAccountV2";
import type {
	CreateUserOperationV9Overrides,
	InitCodeOverrides,
	SafeAccountSingleton,
	SafeSignatureOptions,
	Signer,
	SignerSignaturePair,
	UserOperationToSignWithOverrides,
	WebAuthnSignatureOverrides,
} from "../../account/Safe/types";
import { fetchAccountNonce } from "../../utils";
import {
	type ExperimentalPostQuantumKeySigner,
	type ExperimentalPostQuantumPublicKey,
	ExperimentalPostQuantumSigners,
	type ExperimentalPostQuantumVerifierOverrides,
	isExperimentalPostQuantumKeySigner,
	isExperimentalPostQuantumPublicKey,
} from "../postQuantum";
import { ExperimentalSafeLeanSphincsVerifier } from "./ExperimentalSafeLeanSphincsVerifier";

/**
 * A signer of an {@link ExperimentalSafeLeanSphincsAccount}: an ECDSA
 * address, a WebAuthn public key, or a leanSPHINCS public key.
 */
export type ExperimentalLeanSphincsSafeSigner = Signer | ExperimentalPostQuantumPublicKey;

/**
 * A pair of a signer of an {@link ExperimentalSafeLeanSphincsAccount} and
 * its signature. For a leanSPHINCS public key, the signature is the 5646
 * bytes of the leanSPHINCS signature.
 */
export interface ExperimentalLeanSphincsSignerSignaturePair {
	/** The signer (ECDSA address, WebAuthn key or leanSPHINCS key) */
	signer: ExperimentalLeanSphincsSafeSigner;
	/** The signature hex string */
	signature: string;
	/** Whether this is a contract signature (EIP-1271) */
	isContractSignature?: boolean;
}

/** Where the overrides of the Safe leanSPHINCS signer contracts go, in the options of a call. */
export interface ExperimentalLeanSphincsOverridesOption {
	/** Overrides of the Safe leanSPHINCS signer contracts, for this call. */
	experimentalLeanSphincsOverrides?: ExperimentalPostQuantumVerifierOverrides;
}

/** Overrides for `initializeNewAccount` of an {@link ExperimentalSafeLeanSphincsAccount}. */
export type ExperimentalLeanSphincsInitCodeOverrides = InitCodeOverrides &
	ExperimentalLeanSphincsOverridesOption;

/** Overrides for `createUserOperation` of an {@link ExperimentalSafeLeanSphincsAccount}. */
export type ExperimentalLeanSphincsCreateUserOperationOverrides = Omit<
	CreateUserOperationV9Overrides,
	"expectedSigners" | "dummySignerSignaturePairs"
> &
	ExperimentalLeanSphincsOverridesOption & {
		expectedSigners?: ExperimentalLeanSphincsSafeSigner[];
		dummySignerSignaturePairs?: ExperimentalLeanSphincsSignerSignaturePair[];
	};

/** Options for the signature formatting of an {@link ExperimentalSafeLeanSphincsAccount}. */
export type ExperimentalLeanSphincsSignatureOptions = SafeSignatureOptions &
	WebAuthnSignatureOverrides &
	ExperimentalLeanSphincsOverridesOption;

/**
 * What signs a user operation of an {@link ExperimentalSafeLeanSphincsAccount}:
 * a leanSPHINCS signer (an `ExperimentalLeanSphincsSigner`, or anything with
 * its `publicKey` and `signHash`), or the private key of an ECDSA owner.
 */
export type ExperimentalLeanSphincsOperationSigner = ExperimentalPostQuantumKeySigner | string;

/** Options for the signing methods of an {@link ExperimentalSafeLeanSphincsAccount}. */
export type ExperimentalLeanSphincsSigningOptions = SafeSignatureOptions &
	ExperimentalLeanSphincsOverridesOption & {
		/**
		 * Whether the operation is the one that deploys the Safe, in which a
		 * leanSPHINCS key signs for the shared signer. By default: whether
		 * the operation has a factory.
		 */
		isInit?: boolean;
	};

/**
 * A UserOperation to sign in a multi-operation (Merkle) signature of an
 * {@link ExperimentalSafeLeanSphincsAccount}, with its options.
 */
export type ExperimentalLeanSphincsUserOperationToSign = UserOperationToSignWithOverrides &
	ExperimentalLeanSphincsOverridesOption;

function isEmptyFactory(factory: string | null | undefined): boolean {
	return factory == null || factory === "" || factory === "0x";
}

/**
 * **EXPERIMENTAL — not ready for production.** A Safe account that can be
 * owned with leanSPHINCS (post-quantum, hash-based) keys: a
 * {@link SafeMultiChainSigAccountV2} (Safe v1.5.0 on EntryPoint v0.9, with
 * the multi-chain signature module) whose methods also take a leanSPHINCS
 * public key wherever they take an owner or a signer.
 *
 * A leanSPHINCS key owns a Safe through the Safe leanSPHINCS signer
 * contracts (https://github.com/candidelabs/safe-leansphincs-signer), as a
 * passkey does through the Safe passkey module, and this class treats it as
 * the Safe account classes treat a WebAuthn key:
 * - a Safe created with a leanSPHINCS owner has the **shared signer** as its
 *   owner, configured with the key in the setup of the Safe, so that the
 *   first user operation, which deploys the Safe, can be signed with the key;
 * - that first user operation also replaces the shared signer by the
 *   **signer proxy** of the key, which is the owner from then on.
 *
 * So, as for WebAuthn, a signature is for the shared signer in the first
 * operation (`isInit: true`) and for the signer proxy afterwards
 * (`isInit: false`).
 *
 * Everything else is the Safe account it extends, and a Safe owned with a
 * leanSPHINCS key is an ordinary Safe on chain: this class is how the SDK
 * handles its keys, not another kind of account.
 *
 * **Falcon and WebAuthn ML-DSA keys.** Wherever this class takes a
 * leanSPHINCS public key or signer, it also takes a Falcon-512 public key
 * (`{ falconPublicKey }`, through the Safe Falcon signer contracts, see
 * `ExperimentalSafeFalconVerifier`) and the public key of a WebAuthn
 * credential of the ML-DSA-44 algorithm (`{ expandedPublicKey }`, through
 * the Safe WebAuthn ML-DSA signer contracts, see
 * `ExperimentalSafeWebAuthnMlDsaVerifier`), each handled as a leanSPHINCS
 * key is: the shared signer of its scheme in the first operation, its
 * signer proxy afterwards. What differs:
 * - a Falcon signer is an `ExperimentalFalconSigner`; the signer of a
 *   WebAuthn credential is an object that asks its authenticator
 *   (`ExperimentalWebAuthnMlDsaKeySigner`), which the SDK does not stand in for;
 * - their verification is not part of a gas estimation, whose dummy
 *   signatures stop before the verifier: a fixed allowance is added to the
 *   estimated `verificationGasLimit` for each (1.5 million gas for Falcon,
 *   9.4 million for ML-DSA), when the account knows that such a key signs:
 *   an account made with `initializeNewAccount` knows its key, an account
 *   attached by its address is told with `expectedSigners`;
 * - the public key contract of an ML-DSA key has to exist before the first
 *   user operation signed with it
 *   (`ExperimentalSafeWebAuthnMlDsaVerifier.createDeployPublicKeyMetaTransaction`);
 * - the overrides of their signer contracts go with those of leanSPHINCS,
 *   in `experimentalLeanSphincsOverrides`.
 *
 * What makes this unfit for production:
 * - leanSPHINCS (https://github.com/ethereum/lean-sphincs) is under audit
 *   and may change, and the signer contracts are not audited;
 * - the contracts are deployed only where somebody ran their deployment
 *   script: check that there is code at the `DEFAULT_LEAN_SPHINCS_*`
 *   addresses on your chain;
 * - a signature is 5646 bytes of calldata on every operation, and a key must
 *   not sign more than 340,000 messages.
 *
 * @example
 * const key = ExperimentalLeanSphincsSigner.fromSeed(seed);
 *
 * // a new account, or an existing one
 * const account = ExperimentalSafeLeanSphincsAccount.initializeNewAccount([key.publicKey]);
 * const existing = new ExperimentalSafeLeanSphincsAccount(address);
 *
 * const userOperation = await account.createUserOperation([tx], nodeRpc, bundlerRpc);
 * userOperation.signature = account.signUserOperation(userOperation, [key], chainId);
 * await account.sendUserOperation(userOperation, bundlerRpc);
 */
export class ExperimentalSafeLeanSphincsAccount extends SafeMultiChainSigAccountV2 {
	static readonly DEFAULT_LEAN_SPHINCS_CONTRACT_VERIFIER: string =
		ExperimentalSafeLeanSphincsVerifier.DEFAULT_LEAN_SPHINCS_CONTRACT_VERIFIER;
	static readonly DEFAULT_LEAN_SPHINCS_PRECOMPILE: string =
		ExperimentalSafeLeanSphincsVerifier.DEFAULT_LEAN_SPHINCS_PRECOMPILE;
	static readonly DEFAULT_LEAN_SPHINCS_SIGNER_FACTORY: string =
		ExperimentalSafeLeanSphincsVerifier.DEFAULT_LEAN_SPHINCS_SIGNER_FACTORY;
	static readonly DEFAULT_LEAN_SPHINCS_SIGNER_SINGLETON: string =
		ExperimentalSafeLeanSphincsVerifier.DEFAULT_LEAN_SPHINCS_SIGNER_SINGLETON;
	static readonly DEFAULT_LEAN_SPHINCS_SHARED_SIGNER: string =
		ExperimentalSafeLeanSphincsVerifier.DEFAULT_LEAN_SPHINCS_SHARED_SIGNER;
	static readonly DEFAULT_LEAN_SPHINCS_SIGNER_PROXY_CREATION_CODE: string =
		ExperimentalSafeLeanSphincsVerifier.DEFAULT_LEAN_SPHINCS_SIGNER_PROXY_CREATION_CODE;

	/**
	 * The leanSPHINCS key that this account was initialized with, when it
	 * was: its first user operation replaces the shared signer by the signer
	 * proxy of this key.
	 */
	protected leanSphincsInitPublicKey: ExperimentalPostQuantumPublicKey | null = null;
	/** The overrides of the signer contracts that the methods of this instance default to. */
	protected leanSphincsOverrides: ExperimentalPostQuantumVerifierOverrides;
	/**
	 * The dummy signer/signature pair that the gas of a user operation is
	 * estimated with by default: one leanSPHINCS signature, as the Safe
	 * account classes assume one ECDSA signature. Its signer is no owner of
	 * any Safe, as theirs is not.
	 */
	static readonly DUMMY_SIGNER_SIGNATURE_PAIR: SignerSignaturePair =
		ExperimentalSafeLeanSphincsVerifier.createDummySignerSignaturePair(
			"0xfD90FAd33ee8b58f32c00aceEad1358e4AFC23f9",
		);
	/**
	 * What is added to an estimated `verificationGasLimit` when the gas was
	 * estimated with {@link DUMMY_SIGNER_SIGNATURE_PAIR}. That signature is
	 * not of an owner, so its verification is not part of the estimation:
	 * the verification of a leanSPHINCS signature by a Safe takes about
	 * 160,000 gas, of which the margin that `SafeAccount` adds for a dummy
	 * signer leaves some 15,000 uncovered (measured against the Voltaire
	 * bundler). This covers them, with room.
	 */
	static readonly DUMMY_SIGNATURE_VERIFICATION_GAS_ALLOWANCE = 60_000n;

	/**
	 * Create an ExperimentalSafeLeanSphincsAccount instance for an existing deployed account.
	 * For new (undeployed) accounts, use the static `initializeNewAccount` method instead.
	 *
	 * @param accountAddress - The on-chain address of the Safe account
	 * @param overrides - Override default module, EntryPoint, singleton and leanSPHINCS signer contract addresses
	 */
	constructor(
		accountAddress: string,
		overrides: {
			safe4337ModuleAddress?: string;
			entrypointAddress?: string;
			onChainIdentifierParams?: OnChainIdentifierParamsType;
			onChainIdentifier?: string;
			safeAccountSingleton?: SafeAccountSingleton;
			experimentalLeanSphincsOverrides?: ExperimentalPostQuantumVerifierOverrides;
		} = {},
	) {
		super(accountAddress, overrides);
		this.leanSphincsOverrides = overrides.experimentalLeanSphincsOverrides ?? {};
	}

	// ------------------------------------------------------------------
	// leanSPHINCS keys as the addresses that the Safe knows
	// ------------------------------------------------------------------

	/**
	 * The owner of the Safe that stands for a leanSPHINCS key: the shared
	 * signer in the first user operation of a Safe created with the key,
	 * the signer proxy of the key otherwise.
	 */
	private static leanSphincsOwnerAddress(
		publicKey: ExperimentalPostQuantumPublicKey,
		isInit: boolean | undefined,
		overrides: ExperimentalPostQuantumVerifierOverrides = {},
	): string {
		if (isInit == null) {
			throw new RangeError("Must define isInit parameter when using a post-quantum key");
		}
		return isInit
			? ExperimentalPostQuantumSigners.sharedSigner(publicKey, overrides)
			: ExperimentalPostQuantumSigners.createSignerAddress(publicKey, overrides);
	}

	/**
	 * Signer/signature pairs as the Safe account classes take them: the
	 * pairs of leanSPHINCS keys become contract signatures of their owner
	 * addresses.
	 */
	private static toSafeSignerSignaturePairs(
		signerSignaturePairs: ExperimentalLeanSphincsSignerSignaturePair[],
		isInit: boolean | undefined,
		overrides: ExperimentalPostQuantumVerifierOverrides = {},
	): SignerSignaturePair[] {
		return signerSignaturePairs.map((pair) => {
			if (!isExperimentalPostQuantumPublicKey(pair.signer)) {
				return pair as SignerSignaturePair;
			}
			const owner = ExperimentalSafeLeanSphincsAccount.leanSphincsOwnerAddress(
				pair.signer,
				isInit,
				overrides,
			);
			return ExperimentalPostQuantumSigners.createSignerSignaturePair(
				pair.signer,
				owner,
				pair.signature,
			);
		});
	}

	private resolveLeanSphincsOverrides(
		overrides?: ExperimentalPostQuantumVerifierOverrides,
	): ExperimentalPostQuantumVerifierOverrides {
		return { ...this.leanSphincsOverrides, ...overrides };
	}

	// ------------------------------------------------------------------
	// initialization
	// ------------------------------------------------------------------

	/**
	 * The leanSPHINCS owner of a new account, and its other owners. As for
	 * WebAuthn, a new account takes one leanSPHINCS owner, first; its other
	 * owners are addresses.
	 */
	private static splitInitOwners(
		owners: ExperimentalLeanSphincsSafeSigner[],
	): [ExperimentalPostQuantumPublicKey | null, string[]] {
		const leanSphincsOwners = owners.filter(isExperimentalPostQuantumPublicKey);
		if (leanSphincsOwners.length === 0) {
			return [null, []];
		}
		if (leanSphincsOwners.length > 1) {
			throw new RangeError(
				"Only one post-quantum signer (leanSPHINCS, Falcon or WebAuthn ML-DSA) is allowed during initialization",
			);
		}
		if (!isExperimentalPostQuantumPublicKey(owners[0])) {
			throw new RangeError(
				"A post-quantum owner has to be the first owner for an init transaction.",
			);
		}
		const additionalOwners = owners.slice(1);
		if (!additionalOwners.every((owner): owner is string => typeof owner === "string")) {
			throw new RangeError(
				"A WebAuthn owner can't be set with a post-quantum owner during initialization: " +
					"add it afterwards",
			);
		}
		return [leanSphincsOwners[0], additionalOwners];
	}

	private static createLeanSphincsInitializerCallData(
		publicKey: ExperimentalPostQuantumPublicKey,
		additionalOwners: string[],
		overrides: ExperimentalLeanSphincsInitCodeOverrides,
	): string {
		return ExperimentalPostQuantumSigners.createSafeInitializerCallData(publicKey, {
			...overrides.experimentalLeanSphincsOverrides,
			additionalOwners,
			threshold: overrides.threshold,
			safe4337ModuleAddress:
				overrides.safe4337ModuleAddress ??
				SafeMultiChainSigAccountV1.DEFAULT_SAFE_4337_MODULE_ADDRESS,
			safeModuleSetupAddress:
				overrides.safeModuleSetupAddress ??
				SafeMultiChainSigAccountV1.DEFAULT_SAFE_MODULE_SETUP_ADDRESS,
			multisendContractAddress: overrides.multisendContractAddress,
		});
	}

	private static createLeanSphincsAccountAddressAndFactoryAddressAndData(
		publicKey: ExperimentalPostQuantumPublicKey,
		additionalOwners: string[],
		overrides: ExperimentalLeanSphincsInitCodeOverrides,
	): [string, string, string] {
		const initializerCallData =
			ExperimentalSafeLeanSphincsAccount.createLeanSphincsInitializerCallData(
				publicKey,
				additionalOwners,
				overrides,
			);
		const safeAccountFactory = new SafeAccountFactory(
			overrides.safeAccountFactoryAddress ?? SafeAccountFactory.DEFAULT_FACTORY_ADDRESS,
		);
		const safeSingleton = overrides.safeAccountSingleton ?? Safe_L2_V1_5_0;
		const c2Nonce = overrides.c2Nonce ?? 0n;
		const accountAddress = SafeAccount.createProxyAddress(initializerCallData, {
			c2Nonce,
			safeFactoryAddress: safeAccountFactory.address,
			singletonInitHash: safeSingleton.singletonInitHash,
		});
		const factoryData = safeAccountFactory.getFactoryGeneratorFunctionCallData([
			safeSingleton.singletonAddress,
			initializerCallData,
			c2Nonce,
		]);
		return [accountAddress, safeAccountFactory.address, factoryData];
	}

	/**
	 * Create and initialize a new ExperimentalSafeLeanSphincsAccount from its initial owners.
	 * The account address is deterministically computed but not yet deployed on-chain.
	 * The first UserOperation sent will deploy it automatically via factory data.
	 *
	 * With a leanSPHINCS public key as the first owner, the Safe is set up
	 * with the shared signer as that owner, configured with the key, and its
	 * first UserOperation replaces the shared signer by the signer proxy of
	 * the key. Without one, this is `SafeMultiChainSigAccountV2.initializeNewAccount`.
	 *
	 * @param owners - Array of owner signers (at least one required); at
	 * most one leanSPHINCS public key, which has to be the first
	 * @param overrides - Override default initialization values
	 * @returns An instance of the calling class with factory data set for deployment
	 *
	 * @example
	 * const key = ExperimentalLeanSphincsSigner.fromSeed(seed);
	 * const account = ExperimentalSafeLeanSphincsAccount.initializeNewAccount([key.publicKey]);
	 */
	public static initializeNewAccount<T extends typeof SafeMultiChainSigAccountV1>(
		this: T,
		owners: ExperimentalLeanSphincsSafeSigner[],
		overrides: ExperimentalLeanSphincsInitCodeOverrides = {},
	): InstanceType<T> {
		const [publicKey, additionalOwners] =
			ExperimentalSafeLeanSphincsAccount.splitInitOwners(owners);
		if (publicKey == null) {
			// biome-ignore lint/complexity/noThisInStatic: polymorphic factory dispatch through super
			return super.initializeNewAccount(owners as Signer[], overrides) as InstanceType<T>;
		}

		const [accountAddress, factoryAddress, factoryData] =
			ExperimentalSafeLeanSphincsAccount.createLeanSphincsAccountAddressAndFactoryAddressAndData(
				publicKey,
				additionalOwners,
				overrides,
			);
		// A detached call leaves `this` undefined: fall back to this class.
		// biome-ignore lint/complexity/noThisInStatic: polymorphic factory; subclasses must get their own type back
		const ctor = ((this as T | undefined) ??
			ExperimentalSafeLeanSphincsAccount) as unknown as typeof ExperimentalSafeLeanSphincsAccount;
		const safe = new ctor(accountAddress, {
			safe4337ModuleAddress: overrides.safe4337ModuleAddress,
			entrypointAddress: overrides.entrypointAddress,
			onChainIdentifierParams: overrides.onChainIdentifierParams,
			onChainIdentifier: overrides.onChainIdentifier,
			safeAccountSingleton: overrides.safeAccountSingleton,
			experimentalLeanSphincsOverrides: overrides.experimentalLeanSphincsOverrides,
		});
		safe.factoryAddress = factoryAddress;
		safe.factoryData = factoryData;
		safe.leanSphincsInitPublicKey = publicKey;
		return safe as InstanceType<T>;
	}

	/**
	 * Calculate the counterfactual account address from the initial owner signers.
	 * Does not deploy the account.
	 *
	 * @param owners - Array of owner signers (ECDSA addresses, WebAuthn public keys, or a leanSPHINCS public key first)
	 * @param overrides - Override default initialization values
	 * @returns The deterministic account address
	 */
	public static createAccountAddress(
		owners: ExperimentalLeanSphincsSafeSigner[],
		overrides: ExperimentalLeanSphincsInitCodeOverrides = {},
	): string {
		const [publicKey, additionalOwners] =
			ExperimentalSafeLeanSphincsAccount.splitInitOwners(owners);
		if (publicKey == null) {
			// biome-ignore lint/complexity/noThisInStatic: keep the calling class as the receiver so a subclass's defaults apply
			return super.createAccountAddress(owners as Signer[], overrides);
		}
		return ExperimentalSafeLeanSphincsAccount.createLeanSphincsAccountAddressAndFactoryAddressAndData(
			publicKey,
			additionalOwners,
			overrides,
		)[0];
	}

	/**
	 * Create the factory address and encoded factory data for deploying a new Safe account.
	 *
	 * @param owners - Array of owner signers (ECDSA addresses, WebAuthn public keys, or a leanSPHINCS public key first)
	 * @param overrides - Override default initialization values
	 * @returns A tuple of [factoryAddress, factoryData]
	 */
	public static createFactoryAddressAndData(
		owners: ExperimentalLeanSphincsSafeSigner[],
		overrides: ExperimentalLeanSphincsInitCodeOverrides = {},
	): [string, string] {
		const [publicKey, additionalOwners] =
			ExperimentalSafeLeanSphincsAccount.splitInitOwners(owners);
		if (publicKey == null) {
			// biome-ignore lint/complexity/noThisInStatic: keep the calling class as the receiver so a subclass's defaults apply
			return super.createFactoryAddressAndData(owners as Signer[], overrides);
		}
		const [, factoryAddress, factoryData] =
			ExperimentalSafeLeanSphincsAccount.createLeanSphincsAccountAddressAndFactoryAddressAndData(
				publicKey,
				additionalOwners,
				overrides,
			);
		return [factoryAddress, factoryData];
	}

	// ------------------------------------------------------------------
	// user operations
	// ------------------------------------------------------------------

	/**
	 * The dummy signer/signature pairs that the gas of a user operation is
	 * estimated with by default, and what to add to the estimated
	 * `verificationGasLimit` for them: one signature of the scheme of the
	 * key that this account was initialized with, of leanSPHINCS otherwise.
	 * Their signer is no owner of any Safe.
	 */
	private defaultDummySignerSignaturePairs(): [
		ExperimentalLeanSphincsSignerSignaturePair[],
		bigint,
	] {
		const cls = this.constructor as typeof ExperimentalSafeLeanSphincsAccount;
		const publicKey = this.leanSphincsInitPublicKey;
		if (
			publicKey == null ||
			ExperimentalPostQuantumSigners.schemeName(publicKey) === "leanSPHINCS"
		) {
			return [
				[{ ...cls.DUMMY_SIGNER_SIGNATURE_PAIR }],
				cls.DUMMY_SIGNATURE_VERIFICATION_GAS_ALLOWANCE,
			];
		}
		return [
			[
				ExperimentalPostQuantumSigners.createDummySignerSignaturePair(
					publicKey,
					cls.DUMMY_SIGNER_SIGNATURE_PAIR.signer as string,
				),
			],
			ExperimentalPostQuantumSigners.verificationGasAllowance(publicKey, false),
		];
	}

	/**
	 * What to add to a `verificationGasLimit` that was estimated with the
	 * dummy signatures of expected signers: the verification of the
	 * signatures of Falcon and WebAuthn ML-DSA keys, whose dummy signatures
	 * stop before their verifier is called.
	 */
	private static expectedSignersVerificationGasAllowance(
		expectedSigners: ExperimentalLeanSphincsSafeSigner[] | undefined,
	): bigint {
		return (expectedSigners ?? [])
			.filter(isExperimentalPostQuantumPublicKey)
			.reduce(
				(sum, publicKey) =>
					sum + ExperimentalPostQuantumSigners.verificationGasAllowance(publicKey, true),
				0n,
			);
	}

	/**
	 * Whether a user operation of this account, at `nonce`, is its first:
	 * the one that deploys the Safe. Follows `SafeAccount`.
	 */
	private async isFirstOperation(
		nonce: bigint,
		factoryOverride: string | null | undefined,
		providerRpc?: string | Transport | JsonRpcNode,
	): Promise<boolean> {
		if (factoryOverride !== undefined) {
			return !isEmptyFactory(factoryOverride);
		}
		// The nonce is `key << 64 | sequence`: sequence 0 under a non-zero key
		// proves nothing about deployment, so ask the node when there is one.
		if (
			nonce > 0n &&
			(nonce & 0xffffffffffffffffn) === 0n &&
			this.factoryAddress != null &&
			providerRpc != null
		) {
			return !(await SafeAccount.isDeployed(this.accountAddress, providerRpc));
		}
		return nonce === 0n;
	}

	/**
	 * Create a UserOperation for this account: determines the nonce, fetches
	 * gas prices, estimates gas limits, and returns an unsigned UserOperation
	 * ready for signing. As `SafeMultiChainSigAccountV2.createUserOperation`,
	 * and for leanSPHINCS:
	 * - by default the gas is estimated for one leanSPHINCS signature
	 *   ({@link DUMMY_SIGNER_SIGNATURE_PAIR}), with
	 *   {@link DUMMY_SIGNATURE_VERIFICATION_GAS_ALLOWANCE} added to the
	 *   `verificationGasLimit`; for other signers (several, or an ECDSA
	 *   co-owner), `expectedSigners` and `dummySignerSignaturePairs` take
	 *   leanSPHINCS public keys;
	 * - the first UserOperation of an account initialized with a leanSPHINCS
	 *   key starts with the two transactions that replace the shared signer
	 *   by the signer proxy of the key.
	 *
	 * @param transactions - Array of MetaTransactions to encode in the UserOperation
	 * @param providerRpc - Ethereum JSON-RPC node URL for nonce and gas price queries
	 * @param bundlerRpc - Bundler RPC URL for gas estimation
	 * @param overrides - Override default values
	 * @returns A promise resolving to an unsigned UserOperationV9
	 */
	public async createUserOperation(
		transactions: MetaTransaction[],
		providerRpc?: string | Transport | JsonRpcNode,
		bundlerRpc?: string | Transport | Bundler,
		overrides: ExperimentalLeanSphincsCreateUserOperationOverrides = {},
	): Promise<UserOperationV9> {
		const {
			experimentalLeanSphincsOverrides,
			expectedSigners: expectedSignersOverride,
			dummySignerSignaturePairs: dummySignerSignaturePairsOverride,
			...baseOverrides
		} = overrides;
		let expectedSigners = expectedSignersOverride;
		let dummySignerSignaturePairs = dummySignerSignaturePairsOverride;
		const cls = this.constructor as typeof ExperimentalSafeLeanSphincsAccount;
		// The default of this account: one signature of the scheme of its key.
		const usesDefaultDummy = expectedSigners == null && dummySignerSignaturePairs == null;
		let allowance = cls.expectedSignersVerificationGasAllowance(expectedSigners);
		if (usesDefaultDummy) {
			[dummySignerSignaturePairs, allowance] = this.defaultDummySignerSignaturePairs();
		}
		// The verification that the estimation leaves out: make room for it,
		// in a verificationGasLimit that was estimated.
		const withAllowance = (userOperation: UserOperationV9): UserOperationV9 =>
			allowance > 0n &&
			baseOverrides.verificationGasLimit == null &&
			baseOverrides.skipGasEstimation !== true
				? {
						...userOperation,
						verificationGasLimit: userOperation.verificationGasLimit + allowance,
					}
				: userOperation;

		const usesLeanSphincs =
			this.leanSphincsInitPublicKey != null ||
			(expectedSigners ?? []).some(isExperimentalPostQuantumPublicKey) ||
			(dummySignerSignaturePairs ?? []).some((pair) =>
				isExperimentalPostQuantumPublicKey(pair.signer),
			);
		if (!usesLeanSphincs) {
			return withAllowance(
				await super.createUserOperation(transactions, providerRpc, bundlerRpc, {
					...baseOverrides,
					expectedSigners: expectedSigners as Signer[] | undefined,
					dummySignerSignaturePairs: dummySignerSignaturePairs as SignerSignaturePair[] | undefined,
				}),
			);
		}

		// Whether this operation is the first decides the owner that stands
		// for a leanSPHINCS key, and whether the shared signer is replaced:
		// the nonce is needed here, and handed to the base class.
		let nonce = baseOverrides.nonce;
		if (nonce == null) {
			if (providerRpc == null) {
				throw new RangeError("providerRpc can't be null if nonce is not overridden");
			}
			nonce = await fetchAccountNonce(providerRpc, this.entrypointAddress, this.accountAddress);
		}
		const isInit = await this.isFirstOperation(nonce, baseOverrides.factory, providerRpc);
		const leanSphincsOverrides = this.resolveLeanSphincsOverrides(experimentalLeanSphincsOverrides);

		if (isInit && this.leanSphincsInitPublicKey != null) {
			transactions = [
				...ExperimentalPostQuantumSigners.createReplaceSharedSignerMetaTransactions(
					this.accountAddress,
					this.leanSphincsInitPublicKey,
					leanSphincsOverrides,
				),
				...transactions,
			];
		}

		if (expectedSigners != null && dummySignerSignaturePairs == null) {
			dummySignerSignaturePairs = cls.createDummySignerSignaturePairForExpectedSigners(
				expectedSigners,
				{
					isInit,
					webAuthnSharedSigner: baseOverrides.webAuthnSharedSigner,
					eip7212WebAuthnPrecompileVerifier: baseOverrides.eip7212WebAuthnPrecompileVerifier,
					eip7212WebAuthnContractVerifier: baseOverrides.eip7212WebAuthnContractVerifier,
					webAuthnSignerFactory: baseOverrides.webAuthnSignerFactory,
					webAuthnSignerSingleton: baseOverrides.webAuthnSignerSingleton,
					webAuthnSignerProxyCreationCode: baseOverrides.webAuthnSignerProxyCreationCode,
					experimentalLeanSphincsOverrides: leanSphincsOverrides,
				},
			);
			expectedSigners = undefined;
		}

		return withAllowance(
			await super.createUserOperation(transactions, providerRpc, bundlerRpc, {
				...baseOverrides,
				nonce,
				// both set is an error that the base class reports
				expectedSigners: expectedSigners as Signer[] | undefined,
				dummySignerSignaturePairs:
					dummySignerSignaturePairs == null
						? undefined
						: ExperimentalSafeLeanSphincsAccount.toSafeSignerSignaturePairs(
								dummySignerSignaturePairs,
								isInit,
								leanSphincsOverrides,
							),
			}),
		);
	}

	/**
	 * Estimate gas limits for a UserOperation. As
	 * `SafeMultiChainSigAccountV2.estimateUserOperationGas`, with
	 * `expectedSigners` and `dummySignerSignaturePairs` that take
	 * leanSPHINCS public keys, and, for an operation without a signature
	 * and without them, for one leanSPHINCS signature, as
	 * {@link createUserOperation}.
	 *
	 * @param userOperation - The UserOperation to estimate gas for
	 * @param bundlerRpc - Bundler RPC URL for gas estimation
	 * @param overrides - Override default values
	 * @returns A promise resolving to [preVerificationGas, verificationGasLimit, callGasLimit]
	 */
	public async estimateUserOperationGas(
		userOperation: UserOperationV9,
		bundlerRpc: string | Transport | Bundler,
		overrides: {
			stateOverrideSet?: StateOverrideSet;
			dummySignerSignaturePairs?: ExperimentalLeanSphincsSignerSignaturePair[];
			expectedSigners?: ExperimentalLeanSphincsSafeSigner[];
			webAuthnSharedSigner?: string;
			webAuthnSignerFactory?: string;
			webAuthnSignerSingleton?: string;
			webAuthnSignerProxyCreationCode?: string;
			eip7212WebAuthnPrecompileVerifier?: string;
			eip7212WebAuthnContractVerifier?: string;
			experimentalLeanSphincsOverrides?: ExperimentalPostQuantumVerifierOverrides;
		} = {},
	): Promise<[bigint, bigint, bigint]> {
		const { experimentalLeanSphincsOverrides, ...baseOverrides } = overrides;
		let { expectedSigners, dummySignerSignaturePairs } = overrides;
		const isInit = !isEmptyFactory(userOperation.factory);
		const leanSphincsOverrides = this.resolveLeanSphincsOverrides(experimentalLeanSphincsOverrides);
		const cls = this.constructor as typeof ExperimentalSafeLeanSphincsAccount;

		const usesDefaultDummy =
			expectedSigners == null &&
			dummySignerSignaturePairs == null &&
			userOperation.signature.length < 3;
		let allowance = cls.expectedSignersVerificationGasAllowance(expectedSigners);
		if (usesDefaultDummy) {
			[dummySignerSignaturePairs, allowance] = this.defaultDummySignerSignaturePairs();
		}
		if (
			expectedSigners != null &&
			dummySignerSignaturePairs == null &&
			expectedSigners.some(isExperimentalPostQuantumPublicKey)
		) {
			dummySignerSignaturePairs = cls.createDummySignerSignaturePairForExpectedSigners(
				expectedSigners,
				{ ...baseOverrides, isInit, experimentalLeanSphincsOverrides: leanSphincsOverrides },
			);
			expectedSigners = undefined;
		}
		const [preVerificationGas, verificationGasLimit, callGasLimit] =
			await super.estimateUserOperationGas(userOperation, bundlerRpc, {
				...baseOverrides,
				expectedSigners: expectedSigners as Signer[] | undefined,
				dummySignerSignaturePairs:
					dummySignerSignaturePairs == null
						? undefined
						: ExperimentalSafeLeanSphincsAccount.toSafeSignerSignaturePairs(
								dummySignerSignaturePairs,
								isInit,
								leanSphincsOverrides,
							),
			});
		return [preVerificationGas, verificationGasLimit + allowance, callGasLimit];
	}

	// ------------------------------------------------------------------
	// signatures
	// ------------------------------------------------------------------

	/**
	 * Resolve a signer to the lowercase address the Safe contract sees as
	 * the owner. For a leanSPHINCS public key: the shared signer with
	 * `overrides.isInit` set, the signer proxy of the key otherwise.
	 * @param signer - a signer to compute the owner address for
	 * @param overrides - verifier configuration and the init flag
	 * @returns the owner address, lowercased
	 */
	public static getSignerLowerCaseAddress(
		signer: ExperimentalLeanSphincsSafeSigner,
		overrides: WebAuthnSignatureOverrides & ExperimentalLeanSphincsOverridesOption = {},
	): string {
		if (isExperimentalPostQuantumPublicKey(signer)) {
			return ExperimentalSafeLeanSphincsAccount.leanSphincsOwnerAddress(
				signer,
				overrides.isInit ?? false,
				overrides.experimentalLeanSphincsOverrides,
			).toLowerCase();
		}
		// biome-ignore lint/complexity/noThisInStatic: keep the calling class as the receiver so a subclass's defaults apply
		return super.getSignerLowerCaseAddress(signer, overrides);
	}

	/**
	 * Create dummy signer/signature pairs for gas estimation from the
	 * signers that are expected to sign. For a leanSPHINCS public key: a
	 * signature of the size of a real one, for the owner that stands for the
	 * key (which `overrides.isInit` decides, and must be set).
	 * @param expectedSigners - the signers expected to sign
	 * @param overrides - verifier configuration and the init flag
	 * @returns the dummy pairs, in the order of the signers
	 */
	public static createDummySignerSignaturePairForExpectedSigners(
		expectedSigners: ExperimentalLeanSphincsSafeSigner[],
		overrides: WebAuthnSignatureOverrides & ExperimentalLeanSphincsOverridesOption = {},
	): SignerSignaturePair[] {
		return expectedSigners.map((signer) => {
			if (isExperimentalPostQuantumPublicKey(signer)) {
				return ExperimentalPostQuantumSigners.createDummySignerSignaturePair(
					signer,
					ExperimentalSafeLeanSphincsAccount.leanSphincsOwnerAddress(
						signer,
						overrides.isInit,
						overrides.experimentalLeanSphincsOverrides,
					),
				);
			}
			// biome-ignore lint/complexity/noThisInStatic: keep the calling class as the receiver so a subclass's defaults apply
			return super.createDummySignerSignaturePairForExpectedSigners([signer], overrides)[0];
		});
	}

	/**
	 * Format a list of signatures to a useroperation signature. As the
	 * static method of the Safe account classes, with pairs whose signer can
	 * be a leanSPHINCS public key: `options.isInit` then decides the owner
	 * that the signature is for, and must be set.
	 * @param signerSignaturePairs - a list of a pair of a signer and its signature
	 * @param options - signature options (timing, multi-chain encoding, module address), WebAuthn overrides and leanSPHINCS overrides
	 * @returns signature
	 */
	public static formatSignaturesToUseroperationSignature(
		signerSignaturePairs: ExperimentalLeanSphincsSignerSignaturePair[],
		options: ExperimentalLeanSphincsSignatureOptions = {},
	): string {
		// biome-ignore lint/complexity/noThisInStatic: keep the calling class as the receiver so a subclass's defaults apply
		return super.formatSignaturesToUseroperationSignature(
			ExperimentalSafeLeanSphincsAccount.toSafeSignerSignaturePairs(
				signerSignaturePairs,
				options.isInit,
				options.experimentalLeanSphincsOverrides,
			),
			options,
		);
	}

	/**
	 * Format signer/signature pairs for this account's signature encoding.
	 * As `SafeMultiChainSigAccountV2.formatUserOperationSignature`, with
	 * pairs whose signer can be a leanSPHINCS public key: `options.isInit`
	 * then decides the owner that the signature is for, and must be set.
	 *
	 * @param signerSignaturePairs - signer/signature pairs to encode
	 * @param options - optional validity window, multi-chain, module, WebAuthn and leanSPHINCS overrides
	 * @returns formatted UserOperation signature
	 */
	public formatUserOperationSignature(
		signerSignaturePairs: ExperimentalLeanSphincsSignerSignaturePair[],
		options: ExperimentalLeanSphincsSignatureOptions = {},
	): string {
		return super.formatUserOperationSignature(
			ExperimentalSafeLeanSphincsAccount.toSafeSignerSignaturePairs(
				signerSignaturePairs,
				options.isInit,
				this.resolveLeanSphincsOverrides(options.experimentalLeanSphincsOverrides),
			),
			options,
		);
	}

	/**
	 * Format a list of signatures to the signatures of the UserOperations of
	 * a multi-operation (Merkle) signature. As the static method of
	 * `SafeMultiChainSigAccountV1`, with pairs whose signer can be a
	 * leanSPHINCS public key.
	 *
	 * The signature of a key is the same for every operation (it signs the
	 * Merkle root), but not the owner it is for: the shared signer in an
	 * operation that deploys its Safe, the signer proxy of the key in the
	 * others. Each operation decides for itself, from
	 * `webAuthnSignatureOverrides.isInit` when it is set, and otherwise from
	 * whether the operation has a factory.
	 * @param userOperationsToSign - the UserOperations, with their options
	 * @param signerSignaturePairs - a list of a pair of a signer and its signature
	 * @returns the signatures of the UserOperations, in their order
	 */
	public static formatSignaturesToUseroperationsSignatures(
		userOperationsToSign: ExperimentalLeanSphincsUserOperationToSign[],
		signerSignaturePairs: ExperimentalLeanSphincsSignerSignaturePair[],
	): string[] {
		if (
			userOperationsToSign.length < 1 ||
			!signerSignaturePairs.some((pair) => isExperimentalPostQuantumPublicKey(pair.signer))
		) {
			// biome-ignore lint/complexity/noThisInStatic: keep the calling class as the receiver so a subclass's defaults apply
			return super.formatSignaturesToUseroperationsSignatures(
				userOperationsToSign,
				signerSignaturePairs as SignerSignaturePair[],
			);
		}
		// The base class formats every operation with the same pairs: format
		// once for each set of owners that the keys stand for, and take from
		// each pass the signatures of its operations.
		const passes = new Map<string, string[]>();
		return userOperationsToSign.map((userOperationToSign, index) => {
			const isInit =
				userOperationToSign.webAuthnSignatureOverrides?.isInit ??
				!isEmptyFactory(userOperationToSign.userOperation.factory);
			const pairs = ExperimentalSafeLeanSphincsAccount.toSafeSignerSignaturePairs(
				signerSignaturePairs,
				isInit,
				userOperationToSign.experimentalLeanSphincsOverrides,
			);
			const owners = pairs
				.map((pair, at) =>
					isExperimentalPostQuantumPublicKey(signerSignaturePairs[at].signer) ? pair.signer : "",
				)
				.join(",");
			let signatures = passes.get(owners);
			if (signatures == null) {
				// biome-ignore lint/complexity/noThisInStatic: keep the calling class as the receiver so a subclass's defaults apply
				signatures = super.formatSignaturesToUseroperationsSignatures(userOperationsToSign, pairs);
				passes.set(owners, signatures);
			}
			return signatures[index];
		});
	}

	// ------------------------------------------------------------------
	// signing
	// ------------------------------------------------------------------

	/** Each signer's signature of a hash, as a pair: a leanSPHINCS key signs it, an ECDSA private key too. */
	private static signHashWithSigners(
		hash: string,
		signers: ExperimentalLeanSphincsOperationSigner[],
		method: string,
	): ExperimentalLeanSphincsSignerSignaturePair[] {
		if (signers.length < 1) {
			throw new RangeError("There should be at least one signer");
		}
		return signers.map((signer) => {
			if (typeof signer === "string") {
				return {
					signer: privateKeyToAddress(signer),
					signature: signHash(signer, hash).serialized,
				};
			}
			if (!isExperimentalPostQuantumKeySigner(signer)) {
				throw new TypeError(
					`${method}: a signer is a post-quantum signer (leanSPHINCS, Falcon or WebAuthn ML-DSA, ` +
						"with its publicKey) or the private key of an ECDSA owner",
				);
			}
			const signature = ExperimentalPostQuantumSigners.signHash(signer, hash);
			if (typeof signature !== "string") {
				throw new TypeError(
					`${method}: this signer signs asynchronously, ` + `use ${method}WithSigners for it`,
				);
			}
			return { signer: signer.publicKey, signature };
		});
	}

	/**
	 * Sign a UserOperation with leanSPHINCS signers: the signing method of
	 * this account. Each signer signs the hash that the Safe verifies, and
	 * the signatures are formatted for the owners that stand for the keys:
	 * the shared signer in the operation that deploys the Safe, the signer
	 * proxy of each key afterwards, which the operation itself tells.
	 *
	 * The private key of an ECDSA owner can be given in place of a signer,
	 * for a Safe that such an owner co-signs for.
	 *
	 * @param userOperation - UserOperation to sign
	 * @param signers - the leanSPHINCS signers (and ECDSA private keys), one per owner that signs, in any order
	 * @param chainId - target chain id
	 * @param options - timing and module address, and overrides of what the operation tells
	 * @returns signature
	 *
	 * @example
	 * const key = ExperimentalLeanSphincsSigner.fromSeed(seed);
	 * userOperation.signature = account.signUserOperation(userOperation, [key], chainId);
	 */
	public signUserOperation(
		userOperation: UserOperationV9,
		signers: ExperimentalLeanSphincsOperationSigner[],
		chainId: bigint,
		options: ExperimentalLeanSphincsSigningOptions = {},
	): string {
		if (signers.every((signer): signer is string => typeof signer === "string")) {
			return super.signUserOperation(userOperation, signers, chainId, options);
		}
		if (options.multiChainMerkleProof != null && options.multiChainMerkleProof.length > 0) {
			throw new RangeError(
				"signUserOperation does not accept multiChainMerkleProof; use signUserOperations for multi-op Merkle signatures",
			);
		}
		const hash = this.getUserOperationEip712Hash(userOperation, chainId, {
			validAfter: options.validAfter,
			validUntil: options.validUntil,
			safe4337ModuleAddress: options.safe4337ModuleAddress,
		});
		return this.formatUserOperationSignature(
			ExperimentalSafeLeanSphincsAccount.signHashWithSigners(hash, signers, "signUserOperation"),
			{ ...options, isInit: options.isInit ?? !isEmptyFactory(userOperation.factory) },
		);
	}

	/**
	 * Sign a list of UserOperations with leanSPHINCS signers, under one
	 * signature: each signer signs the Merkle root of the operations once.
	 * As `signUserOperation`, each operation tells the owner that a key
	 * signs for in it, so operations that deploy their Safe and operations
	 * that do not can be signed together.
	 *
	 * @param userOperationsToSign - the UserOperations to sign, each with its chain id and, optionally, its validity window
	 * @param signers - the leanSPHINCS signers (and ECDSA private keys), one per owner that signs, in any order
	 * @returns one signature per UserOperation, in the same order
	 */
	public signUserOperations(
		userOperationsToSign: ExperimentalLeanSphincsUserOperationToSign[],
		signers: ExperimentalLeanSphincsOperationSigner[],
	): string[] {
		if (signers.every((signer): signer is string => typeof signer === "string")) {
			return super.signUserOperations(userOperationsToSign, signers);
		}
		if (userOperationsToSign.length < 1) {
			throw new RangeError("There should be at least one userOperationsToSign");
		}
		const isInitOf = (userOperationToSign: ExperimentalLeanSphincsUserOperationToSign) =>
			userOperationToSign.webAuthnSignatureOverrides?.isInit ??
			!isEmptyFactory(userOperationToSign.userOperation.factory);
		if (userOperationsToSign.length === 1) {
			const [only] = userOperationsToSign;
			return [
				this.signUserOperation(only.userOperation, signers, only.chainId, {
					validAfter: only.validAfter,
					validUntil: only.validUntil,
					isInit: isInitOf(only),
					experimentalLeanSphincsOverrides: only.experimentalLeanSphincsOverrides,
				}),
			];
		}

		const context = {
			safe4337ModuleAddress: this.safe4337ModuleAddress,
			entrypointAddress: this.entrypointAddress,
		};
		const [, proofs] = generateMerkleProofs(
			userOperationsToSign.map((userOperationToSign) =>
				SafeAccount.getUserOperationEip712Hash_V9(
					userOperationToSign.userOperation,
					userOperationToSign.chainId,
					{
						validAfter: userOperationToSign.validAfter,
						validUntil: userOperationToSign.validUntil,
						...context,
					},
				),
			),
		);
		const signerSignaturePairs = ExperimentalSafeLeanSphincsAccount.signHashWithSigners(
			SafeMultiChainSigAccountV1.getMultiChainSingleSignatureUserOperationsEip712Hash(
				userOperationsToSign,
				context,
			),
			signers,
			"signUserOperations",
		);
		return userOperationsToSign.map((userOperationToSign, index) =>
			SafeMultiChainSigAccountV2.formatSignaturesToUseroperationSignature(
				ExperimentalSafeLeanSphincsAccount.toSafeSignerSignaturePairs(
					signerSignaturePairs,
					isInitOf(userOperationToSign),
					this.resolveLeanSphincsOverrides(userOperationToSign.experimentalLeanSphincsOverrides),
				),
				{
					validAfter: userOperationToSign.validAfter,
					validUntil: userOperationToSign.validUntil,
					isMultiChainSignature: true,
					multiChainMerkleProof: proofs[index],
				},
			),
		);
	}

	/**
	 * Sign a UserOperation with {@link ExternalSigner}s, as
	 * `SafeMultiChainSigAccountV2.signUserOperationWithSigners`, and with
	 * leanSPHINCS signers given as they are (anything with the `publicKey`
	 * and a `signHash`, which can be asynchronous: a signer that lives
	 * elsewhere). The operation tells the owner that a key signs for.
	 *
	 * @param userOperation - UserOperation to sign
	 * @param signers - one ExternalSigner or leanSPHINCS signer per owner that signs (any order)
	 * @param chainId - target chain id
	 * @param options - timing and module address, and overrides of what the operation tells
	 * @returns Promise resolving to the formatted signature string
	 */
	public signUserOperationWithSigners(
		userOperation: UserOperationV9,
		signers: ReadonlyArray<ExternalSigner | ExperimentalPostQuantumKeySigner>,
		chainId: bigint,
		options: ExperimentalLeanSphincsSigningOptions = {},
	): Promise<string> {
		const isInit = options.isInit ?? !isEmptyFactory(userOperation.factory);
		const overrides = this.resolveLeanSphincsOverrides(options.experimentalLeanSphincsOverrides);
		return super.signUserOperationWithSigners(
			userOperation,
			signers.map((signer) =>
				isExperimentalPostQuantumKeySigner(signer)
					? (ExperimentalPostQuantumSigners.toExternalSigner({
							signer,
							isInit,
							...overrides,
						}) as ExternalSigner)
					: signer,
			),
			chainId,
			options,
		);
	}

	/**
	 * Sign a list of UserOperations under one signature with
	 * {@link ExternalSigner}s, as
	 * `SafeMultiChainSigAccountV2.signUserOperationsWithSigners`, and with
	 * leanSPHINCS signers given as they are.
	 *
	 * An ExternalSigner signs for one owner address, so with a leanSPHINCS
	 * signer the operations have to be all operations that deploy their
	 * Safe, or all operations that do not: for a mix, use
	 * {@link signUserOperations}.
	 *
	 * @param userOperationsToSign - UserOperations + chain IDs + validity windows
	 * @param signers - one ExternalSigner or leanSPHINCS signer per owner that signs (any order)
	 * @returns one signature per input UserOperation, in the same order
	 */
	public async signUserOperationsWithSigners(
		userOperationsToSign: ExperimentalLeanSphincsUserOperationToSign[],
		signers: ReadonlyArray<
			ExternalSigner<MultiOpSignContext<UserOperationV9>> | ExperimentalPostQuantumKeySigner
		>,
	): Promise<string[]> {
		if (!signers.some(isExperimentalPostQuantumKeySigner)) {
			return super.signUserOperationsWithSigners(
				userOperationsToSign,
				signers as ExternalSigner<MultiOpSignContext<UserOperationV9>>[],
			);
		}
		const inits = new Set(
			userOperationsToSign.map(
				(userOperationToSign) =>
					userOperationToSign.webAuthnSignatureOverrides?.isInit ??
					!isEmptyFactory(userOperationToSign.userOperation.factory),
			),
		);
		if (inits.size > 1) {
			throw new RangeError(
				"signUserOperationsWithSigners: these operations mix operations that deploy their Safe, " +
					"in which a leanSPHINCS key signs for the shared signer, and operations that do not. " +
					"Use signUserOperations for them.",
			);
		}
		const isInit = inits.has(true);
		const overrides = this.resolveLeanSphincsOverrides();
		return super.signUserOperationsWithSigners(
			userOperationsToSign,
			signers.map((signer) =>
				isExperimentalPostQuantumKeySigner(signer)
					? (ExperimentalPostQuantumSigners.toExternalSigner({
							signer,
							isInit,
							...overrides,
						}) as ExternalSigner<MultiOpSignContext<UserOperationV9>>)
					: signer,
			),
		);
	}

	// ------------------------------------------------------------------
	// owners
	// ------------------------------------------------------------------

	/**
	 * Create the MetaTransactions that swap an owner of the Safe for
	 * another. As `SafeAccount.createSwapOwnerMetaTransactions`, with owners
	 * that can be leanSPHINCS public keys, which stand for their signer
	 * proxies: for a new one, the transaction that creates its signer proxy
	 * comes first.
	 *
	 * To rotate the leanSPHINCS key of a Safe, pass the new key and the old.
	 * @param nodeRpcUrl - The JSON-RPC API url for the target chain (to find the previous owner)
	 * @param newOwner - the owner to add
	 * @param oldOwner - the owner to replace
	 * @param overrides - overrides for the default values
	 * @returns a promise of a list of metaTransactions
	 */
	public async createSwapOwnerMetaTransactions(
		nodeRpcUrl: string | Transport | JsonRpcNode,
		newOwner: ExperimentalLeanSphincsSafeSigner,
		oldOwner: ExperimentalLeanSphincsSafeSigner,
		overrides: Parameters<SafeAccount["createSwapOwnerMetaTransactions"]>[3] &
			ExperimentalLeanSphincsOverridesOption = {},
	): Promise<MetaTransaction[]> {
		const leanSphincsOverrides = this.resolveLeanSphincsOverrides(
			overrides.experimentalLeanSphincsOverrides,
		);
		const proxyOf = (owner: ExperimentalLeanSphincsSafeSigner): Signer =>
			isExperimentalPostQuantumPublicKey(owner)
				? ExperimentalPostQuantumSigners.createSignerAddress(owner, leanSphincsOverrides)
				: owner;
		const metaTransactions = await super.createSwapOwnerMetaTransactions(
			nodeRpcUrl,
			proxyOf(newOwner),
			proxyOf(oldOwner),
			overrides,
		);
		return isExperimentalPostQuantumPublicKey(newOwner)
			? [
					ExperimentalPostQuantumSigners.createDeploySignerMetaTransaction(
						newOwner,
						leanSphincsOverrides,
					),
					...metaTransactions,
				]
			: metaTransactions;
	}

	/**
	 * Create the MetaTransaction that removes an owner of the Safe. As
	 * `SafeAccount.createRemoveOwnerMetaTransaction`, with an owner that can
	 * be a leanSPHINCS public key, which stands for its signer proxy.
	 * @param nodeRpcUrl - The JSON-RPC API url for the target chain (to find the previous owner)
	 * @param ownerToDelete - the owner to remove
	 * @param threshold - new threshold
	 * @param overrides - overrides for the default values
	 * @returns a promise of a metaTransaction
	 */
	public async createRemoveOwnerMetaTransaction(
		nodeRpcUrl: string | Transport | JsonRpcNode,
		ownerToDelete: ExperimentalLeanSphincsSafeSigner,
		threshold: number,
		overrides: Parameters<SafeAccount["createRemoveOwnerMetaTransaction"]>[3] &
			ExperimentalLeanSphincsOverridesOption = {},
	): Promise<MetaTransaction> {
		return super.createRemoveOwnerMetaTransaction(
			nodeRpcUrl,
			isExperimentalPostQuantumPublicKey(ownerToDelete)
				? ExperimentalPostQuantumSigners.createSignerAddress(
						ownerToDelete,
						this.resolveLeanSphincsOverrides(overrides.experimentalLeanSphincsOverrides),
					)
				: ownerToDelete,
			threshold,
			overrides,
		);
	}

	/**
	 * Create the MetaTransactions that add an owner to the Safe and set its
	 * threshold. As `SafeAccount.createAddOwnerWithThresholdMetaTransactions`,
	 * with an owner that can be a leanSPHINCS public key, which stands for
	 * its signer proxy: the transaction that creates the proxy comes first.
	 * @param newOwner - the owner to add
	 * @param threshold - new threshold
	 * @param overrides - overrides for the default values
	 * @returns a promise of a list of metaTransactions
	 */
	public async createAddOwnerWithThresholdMetaTransactions(
		newOwner: ExperimentalLeanSphincsSafeSigner,
		threshold: number,
		overrides: Parameters<SafeAccount["createAddOwnerWithThresholdMetaTransactions"]>[2] &
			ExperimentalLeanSphincsOverridesOption = {},
	): Promise<MetaTransaction[]> {
		if (!isExperimentalPostQuantumPublicKey(newOwner)) {
			return super.createAddOwnerWithThresholdMetaTransactions(newOwner, threshold, overrides);
		}
		const leanSphincsOverrides = this.resolveLeanSphincsOverrides(
			overrides.experimentalLeanSphincsOverrides,
		);
		return [
			ExperimentalPostQuantumSigners.createDeploySignerMetaTransaction(
				newOwner,
				leanSphincsOverrides,
			),
			...(await super.createAddOwnerWithThresholdMetaTransactions(
				ExperimentalPostQuantumSigners.createSignerAddress(newOwner, leanSphincsOverrides),
				threshold,
				overrides,
			)),
		];
	}
}
