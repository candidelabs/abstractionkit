import type { UserOperationV9 } from "src/types";
import type { SimpleMetaTransaction } from "../../account/simple/Simple7702Account";
import { createCallData } from "../../utils";
import {
	EXPERIMENTAL_FALCON_SIGNATURE_LENGTH,
	type ExperimentalFalconKeySigner,
	type ExperimentalFalconPublicKey,
	experimentalFalconPublicKeyHash,
	experimentalFalconSignatureWithPublicKey,
} from "../falcon/types";
import {
	EXPERIMENTAL_SIMPLE_FALCON_ACCOUNT_FACTORY,
	EXPERIMENTAL_SIMPLE_FALCON_ACCOUNT_IMPLEMENTATION,
	EXPERIMENTAL_SIMPLE_FALCON_ACCOUNT_PROXY_CREATION_CODE,
} from "./constants";
import {
	ExperimentalSimplePostQuantumAccount,
	type ExperimentalSimplePostQuantumInitOverrides,
} from "./ExperimentalSimplePostQuantumAccount";

/**
 * **EXPERIMENTAL — not ready for production.** A simple account owned with
 * a Falcon-512 (post-quantum, lattice-based) key: the `SimpleAccount` of
 * the ERC-4337 reference, for the EntryPoint v0.9, with a Falcon public key
 * in place of its ECDSA owner
 * (https://github.com/candidelabs/simple-falcon-account). Signatures are
 * verified by ZKNOX's ETHFALCON verifier.
 *
 * The account keeps the Keccak-256 hash of its key, and every signature
 * carries the key. The key signs user operations and nothing else: every
 * call of the account goes through the EntryPoint, the replacement of its
 * key included ({@link createSetPublicKeyMetaTransaction}).
 *
 * A signer is an `ExperimentalFalconSigner`, or an
 * {@link ExperimentalFalconKeySigner} of your own.
 *
 * What makes this unfit for production:
 * - ETHFALCON is not the Falcon of NIST, and neither its verifier nor the
 *   account contracts are audited;
 * - the contracts are deployed only where somebody ran their deployment
 *   script: check that there is code at {@link DEFAULT_FACTORY_ADDRESS} on
 *   your chain;
 * - the verification of a signature takes about 1.35 million gas;
 * - there is no recovery: losing the key loses the account.
 *
 * @example
 * // a new account, or an existing one
 * const signer = ExperimentalFalconSigner.fromSeed(seed);
 * const account = ExperimentalSimpleFalconAccount.initializeNewAccount(signer.publicKey);
 * const existing = new ExperimentalSimpleFalconAccount(address);
 *
 * const userOperation = await account.createUserOperation([tx], nodeRpc, bundlerRpc);
 * userOperation.signature = account.signUserOperation(userOperation, signer, chainId);
 * await account.sendUserOperation(userOperation, bundlerRpc);
 */
export class ExperimentalSimpleFalconAccount extends ExperimentalSimplePostQuantumAccount {
	static readonly DEFAULT_FACTORY_ADDRESS: string = EXPERIMENTAL_SIMPLE_FALCON_ACCOUNT_FACTORY;
	static readonly DEFAULT_ACCOUNT_IMPLEMENTATION_ADDRESS: string =
		EXPERIMENTAL_SIMPLE_FALCON_ACCOUNT_IMPLEMENTATION;
	static readonly DEFAULT_PROXY_CREATION_CODE: string =
		EXPERIMENTAL_SIMPLE_FALCON_ACCOUNT_PROXY_CREATION_CODE;

	/**
	 * The domain tag of the messages that a key signs for these accounts:
	 * the message is `MESSAGE_DOMAIN || userOpHash`, 64 bytes
	 * (`keccak256("FalconSimpleAccount")`). It is not the tag of the Safe
	 * Falcon signers: a signature for one is not a signature for the other.
	 */
	static readonly MESSAGE_DOMAIN =
		"0x5187965e0f282349d0c7a20281181bd381d19939a2ae277d430ce402d0c26a56";
	/** The length of the signature of a user operation, in bytes: an ETHFALCON signature and the public key. */
	static readonly SIGNATURE_LENGTH = EXPERIMENTAL_FALCON_SIGNATURE_LENGTH;
	/**
	 * The signature that the gas of a user operation is estimated with. Its
	 * public key is not the account's, so the verifier is not called.
	 */
	static readonly DUMMY_SIGNATURE = `0x${"ee".repeat(EXPERIMENTAL_FALCON_SIGNATURE_LENGTH)}`;
	/**
	 * What is added to an estimated `verificationGasLimit`: the
	 * verification of a signature, which the estimation with
	 * {@link DUMMY_SIGNATURE} leaves out, takes about 1.35 million gas.
	 */
	static readonly DUMMY_SIGNATURE_VERIFICATION_GAS_ALLOWANCE = 1_500_000n;

	protected dummySignature(): string {
		return (this.constructor as typeof ExperimentalSimpleFalconAccount).DUMMY_SIGNATURE;
	}

	protected verificationGasAllowance(): bigint {
		return (this.constructor as typeof ExperimentalSimpleFalconAccount)
			.DUMMY_SIGNATURE_VERIFICATION_GAS_ALLOWANCE;
	}

	private static initializerCallData(publicKey: ExperimentalFalconPublicKey): string {
		return createCallData(
			"0x9498bd71", // initialize(bytes32)
			["bytes32"],
			[experimentalFalconPublicKeyHash(publicKey)],
		);
	}

	/**
	 * Calculate the address of the account of a Falcon public key, created
	 * or not.
	 * @param publicKey - the Falcon public key
	 * @param overrides - the salt, and overrides for the default contracts
	 * @returns the account address
	 */
	public static createAccountAddress(
		publicKey: ExperimentalFalconPublicKey,
		overrides: ExperimentalSimplePostQuantumInitOverrides = {},
	): string {
		const cls = ExperimentalSimpleFalconAccount;
		return ExperimentalSimplePostQuantumAccount.createProxyAddress(
			cls.initializerCallData(publicKey),
			overrides.salt ?? 0n,
			overrides.factoryAddress ?? cls.DEFAULT_FACTORY_ADDRESS,
			overrides.accountImplementationAddress ?? cls.DEFAULT_ACCOUNT_IMPLEMENTATION_ADDRESS,
			overrides.proxyCreationCode ?? cls.DEFAULT_PROXY_CREATION_CODE,
		);
	}

	/**
	 * Create the factory address and the factory call that create the
	 * account of a Falcon public key.
	 * @param publicKey - the Falcon public key
	 * @param overrides - the salt, and overrides for the default contracts
	 * @returns A tuple of [factoryAddress, factoryData]
	 */
	public static createFactoryAddressAndData(
		publicKey: ExperimentalFalconPublicKey,
		overrides: ExperimentalSimplePostQuantumInitOverrides = {},
	): [string, string] {
		const salt = overrides.salt ?? 0n;
		if (salt < 0n) {
			throw new RangeError("salt can't be negative");
		}
		return [
			overrides.factoryAddress ?? ExperimentalSimpleFalconAccount.DEFAULT_FACTORY_ADDRESS,
			createCallData(
				"0xd7eb8e81", // createAccount(bytes32,uint256)
				["bytes32", "uint256"],
				[experimentalFalconPublicKeyHash(publicKey), salt],
			),
		];
	}

	/**
	 * Create and initialize a new account from its Falcon public key. The
	 * account address is deterministically computed but not yet deployed
	 * on-chain: the first UserOperation sent deploys it.
	 * @param publicKey - the Falcon public key that owns the account
	 * @param overrides - the salt, and overrides for the default contracts
	 * @returns the account, with its factory data set for deployment
	 */
	public static initializeNewAccount(
		publicKey: ExperimentalFalconPublicKey,
		overrides: ExperimentalSimplePostQuantumInitOverrides = {},
	): ExperimentalSimpleFalconAccount {
		const account = new ExperimentalSimpleFalconAccount(
			ExperimentalSimpleFalconAccount.createAccountAddress(publicKey, overrides),
			{ entrypointAddress: overrides.entrypointAddress },
		);
		[account.factoryAddress, account.factoryData] =
			ExperimentalSimpleFalconAccount.createFactoryAddressAndData(publicKey, overrides);
		return account;
	}

	/**
	 * Create a MetaTransaction that replaces the key that owns the account
	 * (`setPublicKey`): a call of the account to itself, to send in a user
	 * operation signed with the key that it replaces.
	 * @param newPublicKey - the new Falcon public key
	 * @returns a metaTransaction
	 */
	public createSetPublicKeyMetaTransaction(
		newPublicKey: ExperimentalFalconPublicKey,
	): SimpleMetaTransaction {
		return {
			to: this.accountAddress,
			value: 0n,
			data: createCallData(
				"0x1371cd1d", // setPublicKey(bytes32)
				["bytes32"],
				[experimentalFalconPublicKeyHash(newPublicKey)],
			),
		};
	}

	/**
	 * The message that the key signs for a user operation: the domain tag
	 * of these accounts, then the user operation hash.
	 * @param userOperation - the user operation
	 * @param chainId - target chain id
	 * @returns the message, a 0x-prefixed hex string of 64 bytes
	 */
	public getUserOperationMessageToSign(userOperation: UserOperationV9, chainId: bigint): string {
		return `${ExperimentalSimpleFalconAccount.MESSAGE_DOMAIN}${this.getUserOperationHash(userOperation, chainId).slice(2)}`;
	}

	/**
	 * Sign a {@link UserOperationV9} with a Falcon signer: its ETHFALCON
	 * signature of the tagged user operation hash, followed by its public
	 * key.
	 * @param userOperation - The UserOperation to sign
	 * @param signer - the Falcon signer of the key that owns the account
	 * @param chainId - Target chain ID
	 * @returns the signature, 2088 bytes
	 */
	public signUserOperation(
		userOperation: UserOperationV9,
		signer: ExperimentalFalconKeySigner,
		chainId: bigint,
	): string {
		const signature = signer.signMessage(
			this.getUserOperationMessageToSign(userOperation, chainId),
		);
		if (typeof signature !== "string") {
			throw new TypeError(
				"signUserOperation: this Falcon signer signs asynchronously, " +
					"use signUserOperationWithSigner for it",
			);
		}
		return experimentalFalconSignatureWithPublicKey(signature, signer.publicKey);
	}

	/**
	 * Sign a {@link UserOperationV9} with a Falcon signer that may sign
	 * asynchronously (a signer that lives elsewhere).
	 * @param userOperation - The UserOperation to sign
	 * @param signer - the Falcon signer of the key that owns the account
	 * @param chainId - Target chain ID
	 * @returns the signature, 2088 bytes
	 */
	public async signUserOperationWithSigner(
		userOperation: UserOperationV9,
		signer: ExperimentalFalconKeySigner,
		chainId: bigint,
	): Promise<string> {
		return experimentalFalconSignatureWithPublicKey(
			await signer.signMessage(this.getUserOperationMessageToSign(userOperation, chainId)),
			signer.publicKey,
		);
	}
}
