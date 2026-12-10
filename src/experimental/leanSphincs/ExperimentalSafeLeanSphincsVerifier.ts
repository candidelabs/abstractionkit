import {
	encodeAbiParameters,
	getAddress,
	getBytes,
	hexlify,
	keccak256,
	solidityPacked,
	solidityPackedKeccak256,
} from "src/ethereUtils";
import type { ExternalSigner } from "src/signer/types";
import { type MetaTransaction, Operation } from "src/types";
import { encodeMultiSendCallData, MULTISEND_SELECTOR } from "../../account/Safe/multisend";
import { SafeAccount } from "../../account/Safe/SafeAccount";
import type { SignerSignaturePair } from "../../account/Safe/types";
import { ZeroAddress } from "../../constants";
import { createCallData } from "../../utils";
import {
	EXPERIMENTAL_LEAN_SPHINCS_SHARED_SIGNER,
	EXPERIMENTAL_LEAN_SPHINCS_SIGNER_FACTORY,
	EXPERIMENTAL_LEAN_SPHINCS_SIGNER_PROXY_CREATION_CODE,
	EXPERIMENTAL_LEAN_SPHINCS_SIGNER_SINGLETON,
	EXPERIMENTAL_LEAN_SPHINCS_VERIFIER,
} from "./constants";
import {
	type ExperimentalLeanSphincsPublicKey,
	ExperimentalLeanSphincsSigner,
} from "./ExperimentalLeanSphincsSigner";

/**
 * Overrides of the Safe leanSPHINCS signer contracts that the
 * {@link ExperimentalSafeLeanSphincsVerifier} helpers use. Every field
 * defaults to the matching `DEFAULT_*` constant of the class.
 */
export interface ExperimentalLeanSphincsVerifierOverrides {
	/**
	 * The leanSPHINCS precompile, an address of the form
	 * `0x000000000000000000000000000000000000____`. Zero (the default) for
	 * none: no leanSPHINCS precompile exists, and a signer that names an
	 * address without code is refused by ERC-4337 bundlers.
	 */
	leanSphincsPrecompileVerifier?: string;
	/** The leanSPHINCS verifier contract. */
	leanSphincsContractVerifier?: string;
	/** The factory of the signer proxies. */
	leanSphincsSignerFactory?: string;
	/** The singleton behind the signer proxies. */
	leanSphincsSignerSingleton?: string;
	/** The creation code of a signer proxy. */
	leanSphincsSignerProxyCreationCode?: string;
	/** The shared signer. */
	leanSphincsSharedSigner?: string;
}

/**
 * The parameters of the `setup` of a new Safe owned with a leanSPHINCS key
 * through the shared signer
 * ({@link ExperimentalSafeLeanSphincsVerifier.createSafeInitializerCallData}).
 */
export interface ExperimentalLeanSphincsSafeInitializerParams
	extends ExperimentalLeanSphincsVerifierOverrides {
	/** The Safe 4337 module, enabled and set as the fallback handler. */
	safe4337ModuleAddress: string;
	/** The contract whose `enableModules` the setup delegate-calls. */
	safeModuleSetupAddress: string;
	/**
	 * Owners of the Safe besides the leanSPHINCS key: addresses (ECDSA
	 * owners, or contracts). The shared signer is the first owner.
	 */
	additionalOwners?: string[];
	/** signature threshold
	 * @defaultValue 1
	 */
	threshold?: number;
	multisendContractAddress?: string;
}

function leanSphincsKeyHalf(value: string, name: string): string {
	let bytes: Uint8Array;
	try {
		bytes = getBytes(value);
	} catch {
		throw new TypeError(
			`ExperimentalSafeLeanSphincsVerifier: publicKey.${name} must be a 0x-prefixed hex string of 18 bytes`,
		);
	}
	if (bytes.length !== 18) {
		throw new RangeError(
			`ExperimentalSafeLeanSphincsVerifier: publicKey.${name} must be 18 bytes, got ${bytes.length}`,
		);
	}
	return hexlify(bytes);
}

/**
 * **EXPERIMENTAL — not ready for production.** Helpers for Safe accounts
 * owned with a leanSPHINCS (post-quantum, hash-based) key, through the Safe
 * leanSPHINCS signer contracts
 * (https://github.com/candidelabs/safe-leansphincs-signer), the counterpart
 * for leanSPHINCS of the Safe passkey module.
 *
 * A leanSPHINCS key owns a Safe through a contract, which the Safe asks
 * (ERC-1271) whether a signature is valid:
 * - a **signer proxy**, one per public key, at an address that follows from
 *   the key ({@link createSignerAddress}); anyone can create it
 *   ({@link createDeploySignerMetaTransaction});
 * - or the **shared signer**, one contract for every Safe, which reads the
 *   key from the storage of the Safe that calls it. It is what lets a Safe
 *   be created by its first user operation, signed with the key
 *   (`ExperimentalSafeLeanSphincsAccount.initializeNewAccount`).
 *
 * `ExperimentalSafeLeanSphincsAccount` is the Safe account class that takes
 * leanSPHINCS public keys as owners and signers, and uses these helpers.
 * The other Safe account classes do not know leanSPHINCS keys: there, an
 * owner is the address of its signer contract, and its signature a pair
 * with `isContractSignature: true` ({@link createSignerSignaturePair}).
 *
 * What makes this unfit for production:
 * - leanSPHINCS is under audit and may change, and the signer contracts are
 *   not audited;
 * - the contracts are deployed only where somebody ran their deployment
 *   script: the default addresses are where they *would* be;
 * - a signature is 5646 bytes of calldata on every operation, and a key must
 *   not sign more than 340,000 messages.
 */
export class ExperimentalSafeLeanSphincsVerifier {
	static readonly DEFAULT_LEAN_SPHINCS_CONTRACT_VERIFIER: string =
		EXPERIMENTAL_LEAN_SPHINCS_VERIFIER;
	/** No precompile: see {@link ExperimentalLeanSphincsVerifierOverrides.leanSphincsPrecompileVerifier}. */
	static readonly DEFAULT_LEAN_SPHINCS_PRECOMPILE: string = ZeroAddress;
	static readonly DEFAULT_LEAN_SPHINCS_SIGNER_FACTORY: string =
		EXPERIMENTAL_LEAN_SPHINCS_SIGNER_FACTORY;
	static readonly DEFAULT_LEAN_SPHINCS_SIGNER_SINGLETON: string =
		EXPERIMENTAL_LEAN_SPHINCS_SIGNER_SINGLETON;
	static readonly DEFAULT_LEAN_SPHINCS_SHARED_SIGNER: string =
		EXPERIMENTAL_LEAN_SPHINCS_SHARED_SIGNER;
	static readonly DEFAULT_LEAN_SPHINCS_SIGNER_PROXY_CREATION_CODE: string =
		EXPERIMENTAL_LEAN_SPHINCS_SIGNER_PROXY_CREATION_CODE;

	/** The length of a leanSPHINCS signature, in bytes. */
	static readonly SIGNATURE_LENGTH = ExperimentalLeanSphincsSigner.SIGNATURE_LENGTH;
	/** The sentinel of the list of owners of a Safe: the "previous owner" of its first owner. */
	static readonly SENTINEL_OWNERS = "0x0000000000000000000000000000000000000001";

	/**
	 * The verifiers of a signer, packed as the contracts take them:
	 * `uint16(precompile) | uint160(contract verifier)`, a `uint176`.
	 * @param overrides - overrides for the default values
	 * @returns the packed verifiers, a 0x-prefixed hex string of 22 bytes
	 */
	public static encodeVerifiers(overrides: ExperimentalLeanSphincsVerifierOverrides = {}): string {
		const precompile =
			overrides.leanSphincsPrecompileVerifier ??
			ExperimentalSafeLeanSphincsVerifier.DEFAULT_LEAN_SPHINCS_PRECOMPILE;
		const contractVerifier =
			overrides.leanSphincsContractVerifier ??
			ExperimentalSafeLeanSphincsVerifier.DEFAULT_LEAN_SPHINCS_CONTRACT_VERIFIER;
		if (precompile.length !== 42 || precompile.slice(0, 38) !== ZeroAddress.slice(0, 38)) {
			throw new RangeError(
				"Invalid precompile address. " +
					"It should have the format 0x000000000000000000000000000000000000____",
			);
		}
		return `0x${precompile.slice(-4)}${getAddress(contractVerifier).slice(2)}`.toLowerCase();
	}

	/**
	 * Compute the deterministic address of the signer proxy of a leanSPHINCS
	 * public key: the owner of a Safe owned with that key (other than
	 * through the shared signer). The signer may not be created yet.
	 * @param publicKey - the leanSPHINCS public key
	 * @param overrides - overrides for the default values
	 * @returns the signer address
	 */
	public static createSignerAddress(
		publicKey: ExperimentalLeanSphincsPublicKey,
		overrides: ExperimentalLeanSphincsVerifierOverrides = {},
	): string {
		const cls = ExperimentalSafeLeanSphincsVerifier;
		const constructorArguments = encodeAbiParameters(
			["address", "bytes18", "bytes18", "uint176"],
			[
				overrides.leanSphincsSignerSingleton ?? cls.DEFAULT_LEAN_SPHINCS_SIGNER_SINGLETON,
				leanSphincsKeyHalf(publicKey.publicSeed, "publicSeed"),
				leanSphincsKeyHalf(publicKey.root, "root"),
				BigInt(cls.encodeVerifiers(overrides)),
			],
		);
		const codeHash = keccak256(
			solidityPacked(
				["bytes", "bytes"],
				[
					overrides.leanSphincsSignerProxyCreationCode ??
						cls.DEFAULT_LEAN_SPHINCS_SIGNER_PROXY_CREATION_CODE,
					constructorArguments,
				],
			),
		);
		const proxyAddress = solidityPackedKeccak256(
			["bytes1", "address", "bytes32", "bytes32"],
			[
				"0xff",
				overrides.leanSphincsSignerFactory ?? cls.DEFAULT_LEAN_SPHINCS_SIGNER_FACTORY,
				"0x0000000000000000000000000000000000000000000000000000000000000000",
				codeHash,
			],
		).slice(-40);
		return getAddress(`0x${proxyAddress}`);
	}

	/**
	 * Create a MetaTransaction that creates the signer proxy of a leanSPHINCS
	 * public key (`createSigner` of the factory). Anyone can send it, and it
	 * does nothing if the signer exists.
	 * @param publicKey - the leanSPHINCS public key
	 * @param overrides - overrides for the default values
	 * @returns a metaTransaction
	 */
	public static createDeploySignerMetaTransaction(
		publicKey: ExperimentalLeanSphincsPublicKey,
		overrides: ExperimentalLeanSphincsVerifierOverrides = {},
	): MetaTransaction {
		const cls = ExperimentalSafeLeanSphincsVerifier;
		return {
			to: overrides.leanSphincsSignerFactory ?? cls.DEFAULT_LEAN_SPHINCS_SIGNER_FACTORY,
			value: 0n,
			data: createCallData(
				"0xc0d96105", // createSigner(bytes18,bytes18,uint176)
				["bytes18", "bytes18", "uint176"],
				[
					leanSphincsKeyHalf(publicKey.publicSeed, "publicSeed"),
					leanSphincsKeyHalf(publicKey.root, "root"),
					BigInt(cls.encodeVerifiers(overrides)),
				],
			),
		};
	}

	/**
	 * Create a MetaTransaction that configures the shared signer of a Safe
	 * with a leanSPHINCS public key (`configure`): a **delegate call**, as
	 * the key is written to the storage of the Safe. It is part of the
	 * `setup` of a new Safe ({@link createSafeInitializerCallData}), and it replaces
	 * the key of a Safe that the shared signer owns (to rotate it).
	 * @param publicKey - the leanSPHINCS public key
	 * @param overrides - overrides for the default values
	 * @returns a metaTransaction, to execute as a delegate call
	 */
	public static createConfigureSharedSignerMetaTransaction(
		publicKey: ExperimentalLeanSphincsPublicKey,
		overrides: ExperimentalLeanSphincsVerifierOverrides = {},
	): MetaTransaction {
		const cls = ExperimentalSafeLeanSphincsVerifier;
		return {
			to: overrides.leanSphincsSharedSigner ?? cls.DEFAULT_LEAN_SPHINCS_SHARED_SIGNER,
			value: 0n,
			data: createCallData(
				"0x364f6e7e", // configure((bytes18,bytes18,uint176))
				["bytes18", "bytes18", "uint176"],
				[
					leanSphincsKeyHalf(publicKey.publicSeed, "publicSeed"),
					leanSphincsKeyHalf(publicKey.root, "root"),
					BigInt(cls.encodeVerifiers(overrides)),
				],
			),
			operation: Operation.Delegate,
		};
	}

	/**
	 * Create the MetaTransactions that replace the shared signer, as an
	 * owner of a Safe, with the signer proxy of the key: the first creates
	 * the proxy, the second swaps the owners. This is what `SafeAccount`
	 * does in the first user operation of a Safe created with a WebAuthn
	 * owner; for leanSPHINCS it is optional, the shared signer can stay.
	 * @param accountAddress - the Safe
	 * @param publicKey - the leanSPHINCS public key
	 * @param overrides - overrides for the default values; `prevOwner` is
	 * the owner before the shared signer in the Safe's list of owners, the
	 * sentinel when the shared signer is the first owner (the default)
	 * @returns the two metaTransactions
	 */
	public static createReplaceSharedSignerMetaTransactions(
		accountAddress: string,
		publicKey: ExperimentalLeanSphincsPublicKey,
		overrides: ExperimentalLeanSphincsVerifierOverrides & { prevOwner?: string } = {},
	): [MetaTransaction, MetaTransaction] {
		const cls = ExperimentalSafeLeanSphincsVerifier;
		const swapOwner: MetaTransaction = {
			to: accountAddress,
			value: 0n,
			data: createCallData(
				"0xe318b52b", // swapOwner(address,address,address)
				["address", "address", "address"],
				[
					overrides.prevOwner ?? cls.SENTINEL_OWNERS,
					overrides.leanSphincsSharedSigner ?? cls.DEFAULT_LEAN_SPHINCS_SHARED_SIGNER,
					cls.createSignerAddress(publicKey, overrides),
				],
			),
		};
		return [cls.createDeploySignerMetaTransaction(publicKey, overrides), swapOwner];
	}

	/**
	 * The `setup` call data of a Safe owned with a leanSPHINCS key through
	 * the shared signer: it enables the ERC-4337 module and configures the
	 * shared signer with the key, both in the delegate call of the setup,
	 * and makes the shared signer the first owner.
	 *
	 * This is what `ExperimentalSafeLeanSphincsAccount.initializeNewAccount`
	 * builds a Safe from.
	 * @param publicKey - the leanSPHINCS public key
	 * @param params - the module of the Safe, its other owners and threshold,
	 * and overrides for the default values
	 * @returns the call data of `setup`
	 */
	public static createSafeInitializerCallData(
		publicKey: ExperimentalLeanSphincsPublicKey,
		params: ExperimentalLeanSphincsSafeInitializerParams,
	): string {
		const cls = ExperimentalSafeLeanSphincsVerifier;
		const sharedSigner = params.leanSphincsSharedSigner ?? cls.DEFAULT_LEAN_SPHINCS_SHARED_SIGNER;
		const owners = [sharedSigner, ...(params.additionalOwners ?? [])];
		const threshold = params.threshold ?? 1;
		if (threshold < 1) {
			throw new RangeError("threshold should be at least one");
		}
		if (threshold > owners.length) {
			throw new RangeError("threshold can't be larger than number of owners");
		}

		const enableModule: MetaTransaction = {
			to: params.safeModuleSetupAddress,
			value: 0n,
			data: createCallData(
				"0x8d0dc49f", // enableModules(address[])
				["address[]"],
				[[params.safe4337ModuleAddress]],
			),
			operation: Operation.Delegate,
		};
		const multiSendCallData = createCallData(
			MULTISEND_SELECTOR,
			["bytes"],
			[
				encodeMultiSendCallData([
					enableModule,
					cls.createConfigureSharedSignerMetaTransaction(publicKey, params),
				]),
			],
		);

		return createCallData(
			SafeAccount.initializerFunctionSelector,
			SafeAccount.initializerFunctionInputAbi,
			[
				owners,
				threshold,
				// to and data: the delegate call of the setup
				params.multisendContractAddress ?? SafeAccount.DEFAULT_MULTISEND_CONTRACT_ADDRESS,
				multiSendCallData,
				params.safe4337ModuleAddress, // the fallback handler
				ZeroAddress, // paymentToken
				0, // payment
				ZeroAddress, // paymentReceiver
			],
		);
	}

	/**
	 * A signer/signature pair of a leanSPHINCS signature, for
	 * `formatSignaturesToUseroperationSignature` and the other signature
	 * helpers of `SafeAccount`: a contract signature of the owner
	 * `signerAddress`.
	 * @param signerAddress - the owner that the Safe asks: the signer proxy
	 * of the key ({@link createSignerAddress}) or the shared signer
	 * @param signature - the leanSPHINCS signature, 5646 bytes
	 * @returns the pair
	 */
	public static createSignerSignaturePair(
		signerAddress: string,
		signature: string,
	): SignerSignaturePair {
		const length = getBytes(signature).length;
		if (length !== ExperimentalSafeLeanSphincsVerifier.SIGNATURE_LENGTH) {
			throw new RangeError(
				`a leanSPHINCS signature is ${ExperimentalSafeLeanSphincsVerifier.SIGNATURE_LENGTH} bytes, got ${length}`,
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
	 * The dummy signature is not valid, and its verification stops before a
	 * valid one's does, so the estimated `verificationGasLimit` leans on the
	 * margin that `SafeAccount` adds for each dummy signer. That was enough
	 * in tests against the Voltaire bundler; raise `verificationGasLimit` if
	 * a bundler reports that the verification ran out of gas.
	 * @param signerAddress - the owner that the Safe asks: the signer proxy
	 * of the key or the shared signer
	 * @returns the pair
	 */
	public static createDummySignerSignaturePair(signerAddress: string): SignerSignaturePair {
		return {
			signer: signerAddress,
			signature: `0x${"ee".repeat(ExperimentalSafeLeanSphincsVerifier.SIGNATURE_LENGTH)}`,
			isContractSignature: true,
		};
	}
}

/**
 * What signs with a leanSPHINCS key: an {@link ExperimentalLeanSphincsSigner},
 * or anything with the public key and a `signHash` that returns the
 * leanSPHINCS signature of `hash || MESSAGE_DOMAIN` (a signer that lives
 * elsewhere, whose `signHash` can then return a promise).
 */
export interface ExperimentalLeanSphincsKeySigner {
	publicKey: ExperimentalLeanSphincsPublicKey;
	signHash: (hash: string) => string | Promise<string>;
}

/** Params for {@link fromExperimentalSafeLeanSphincs}. */
export interface FromExperimentalSafeLeanSphincsParams
	extends ExperimentalLeanSphincsVerifierOverrides {
	/** What signs. */
	signer: ExperimentalLeanSphincsKeySigner;
	/**
	 * Whether the Safe asks the shared signer (true: the first user
	 * operation of a Safe created with
	 * `ExperimentalSafeLeanSphincsAccount.initializeNewAccount`, which
	 * replaces the shared signer) or the signer proxy of the key (false).
	 * As for `fromSafeWebauthn`: `userOperation.nonce === 0n`.
	 */
	isInit: boolean;
}

/**
 * **EXPERIMENTAL — not ready for production.** Wrap a leanSPHINCS signer
 * as an {@link ExternalSigner} for the `signUserOperationWithSigners`
 * methods of the Safe accounts: a contract signer, whose address is the
 * shared signer or the signer proxy of the key.
 *
 * @example
 * const key = ExperimentalLeanSphincsSigner.fromSeed(seed);
 * const safe = ExperimentalSafeLeanSphincsAccount.initializeNewAccount([key.publicKey]);
 * const userOperation = await safe.createUserOperation([tx], nodeRpc, bundlerRpc);
 * const signer = fromExperimentalSafeLeanSphincs({
 *   signer: key,
 *   isInit: userOperation.nonce === 0n,
 * });
 * userOperation.signature = await safe.signUserOperationWithSigners(
 *   userOperation, [signer], chainId,
 * );
 */
export function fromExperimentalSafeLeanSphincs(
	params: FromExperimentalSafeLeanSphincsParams,
): ExternalSigner<unknown> {
	const { signer, isInit, ...overrides } = params;
	const address = isInit
		? (overrides.leanSphincsSharedSigner ??
			ExperimentalSafeLeanSphincsVerifier.DEFAULT_LEAN_SPHINCS_SHARED_SIGNER)
		: ExperimentalSafeLeanSphincsVerifier.createSignerAddress(signer.publicKey, overrides);

	return {
		address: address as `0x${string}`,
		type: "contract",
		signHash: async (hash) => {
			const signature = await signer.signHash(hash);
			// fail here, and not in a bundler, on a signature of another length
			return ExperimentalSafeLeanSphincsVerifier.createSignerSignaturePair(address, signature)
				.signature as `0x${string}`;
		},
	};
}
