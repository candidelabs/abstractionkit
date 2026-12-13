import type { Bundler } from "src/Bundler";
import { ENTRYPOINT_V9 } from "src/constants";
import { AbstractionKitError } from "src/errors";
import {
	encodeAbiParameters,
	getAddress,
	keccak256,
	solidityPackedKeccak256,
} from "src/ethereUtils";
import type { JsonRpcNode, Transport } from "src/transport";
import type { StateOverrideSet, UserOperationV9 } from "src/types";
import type { SendUseroperationResponse } from "../../account/SendUseroperationResponse";
import { SmartAccount } from "../../account/SmartAccount";
import {
	BaseSimple7702Account,
	type CreateUserOperationOverrides,
	type SimpleMetaTransaction,
} from "../../account/simple/Simple7702Account";
import { createCallData, createUserOperationHash } from "../../utils";

/**
 * Overrides for `createUserOperation` of the experimental post-quantum
 * simple accounts: those of the simple accounts, without the EIP-7702
 * authorization, which these accounts do not have.
 */
export type ExperimentalSimplePostQuantumCreateUserOperationOverrides = Omit<
	CreateUserOperationOverrides,
	"eip7702Auth"
>;

/** Overrides of the contracts and of the salt of a new experimental post-quantum simple account. */
export interface ExperimentalSimplePostQuantumInitOverrides {
	/** The salt of the account: a public key has an account for each. Zero by default. */
	salt?: bigint;
	/** The factory of the accounts. */
	factoryAddress?: string;
	/** The implementation behind the account proxies, which the factory creates. */
	accountImplementationAddress?: string;
	/** The creation code of an account proxy. */
	proxyCreationCode?: string;
	/** The EntryPoint (v0.9), which the factory and the implementation are deployed for. */
	entrypointAddress?: string;
}

/**
 * The simple accounts' builder of user operations, with its protected
 * methods opened to the classes of this file: the experimental accounts
 * build and send their operations as the simple accounts do, and are not
 * EIP-7702 accounts.
 */
class SimpleUserOperationBuilder extends BaseSimple7702Account {
	public create(
		transactions: SimpleMetaTransaction[],
		providerRpc: string | Transport | JsonRpcNode | undefined,
		overrides: CreateUserOperationOverrides,
	): Promise<UserOperationV9> {
		return this.baseCreateUserOperation(
			transactions,
			providerRpc,
			undefined,
			overrides,
		) as Promise<UserOperationV9>;
	}

	public estimate(
		userOperation: UserOperationV9,
		bundlerRpc: string | Transport | Bundler,
		overrides: { stateOverrideSet?: StateOverrideSet; dummySignature?: string },
	): Promise<[bigint, bigint, bigint]> {
		return this.baseEstimateUserOperationGas(userOperation, bundlerRpc, overrides);
	}

	public send(
		userOperation: UserOperationV9,
		bundlerRpc: string | Transport | Bundler,
	): Promise<SendUseroperationResponse> {
		return this.baseSendUserOperation(userOperation, bundlerRpc);
	}
}

function withPercentage(value: bigint, percentage: number | undefined): bigint {
	return BigInt(Math.floor(Number(value) * (((percentage ?? 0) + 100) / 100)));
}

/**
 * **EXPERIMENTAL — not ready for production.** What the experimental
 * post-quantum simple accounts share: an account of the EntryPoint v0.9 in
 * the shape of the `SimpleAccount` of the ERC-4337 reference (`execute`
 * and `executeBatch`), created by a factory, whose owner is a post-quantum
 * public key in place of an ECDSA address.
 *
 * The owner signs user operations and nothing else: every call of the
 * account, its administration included, is a user operation.
 */
export abstract class ExperimentalSimplePostQuantumAccount extends SmartAccount {
	/** Function selector for `execute(address,uint256,bytes)` */
	static readonly executorFunctionSelector = BaseSimple7702Account.executorFunctionSelector;
	/** ABI parameter types for the single-call `execute` function */
	static readonly executorFunctionInputAbi: string[] =
		BaseSimple7702Account.executorFunctionInputAbi;
	/** Function selector for `executeBatch((address,uint256,bytes)[])` */
	static readonly batchExecutorFunctionSelector =
		BaseSimple7702Account.batchExecutorFunctionSelector;
	/** ABI parameter types for the batch `executeBatch` function */
	static readonly batchExecutorFunctionInputAbi =
		BaseSimple7702Account.batchExecutorFunctionInputAbi;

	/** The EntryPoint contract address this account targets */
	readonly entrypointAddress: string;
	/** The factory that creates this account, for an account that is not created yet. */
	protected factoryAddress: string | null = null;
	/** The call of the factory that creates this account, for an account that is not created yet. */
	protected factoryData: string | null = null;

	/**
	 * @param accountAddress - The address of the account
	 * @param overrides - Optional overrides
	 * @param overrides.entrypointAddress - Custom EntryPoint address (defaults to EntryPoint v0.9)
	 */
	constructor(accountAddress: string, overrides: { entrypointAddress?: string } = {}) {
		super(accountAddress);
		this.entrypointAddress = overrides.entrypointAddress ?? ENTRYPOINT_V9;
	}

	/**
	 * The signature that the gas of a user operation is estimated with: of
	 * the length of a real one, and without zero bytes, as a real one
	 * nearly is, so that its calldata is priced as a real one's.
	 */
	protected abstract dummySignature(): string;

	/**
	 * What is added to an estimated `verificationGasLimit`: the dummy
	 * signature is not valid, and its verification may stop before a valid
	 * one's does.
	 */
	protected abstract verificationGasAllowance(): bigint;

	private builder(): SimpleUserOperationBuilder {
		return new SimpleUserOperationBuilder(
			this.accountAddress,
			this.entrypointAddress,
			this.accountAddress,
		);
	}

	/**
	 * The address of the proxy that a factory of these accounts creates for
	 * an initializer call and a salt (CREATE2).
	 */
	protected static createProxyAddress(
		initializerCallData: string,
		salt: bigint,
		factoryAddress: string,
		accountImplementationAddress: string,
		proxyCreationCode: string,
	): string {
		if (salt < 0n) {
			throw new RangeError("salt can't be negative");
		}
		const constructorArguments = encodeAbiParameters(
			["address", "bytes"],
			[accountImplementationAddress, initializerCallData],
		);
		const codeHash = keccak256(`${proxyCreationCode}${constructorArguments.slice(2)}`);
		const address = solidityPackedKeccak256(
			["bytes1", "address", "uint256", "bytes32"],
			["0xff", factoryAddress, salt, codeHash],
		).slice(-40);
		return getAddress(`0x${address}`);
	}

	/**
	 * Encode calldata for a single `execute(address,uint256,bytes)` call.
	 * @param to - Target contract or EOA address
	 * @param value - Amount of native token (in wei) to transfer
	 * @param data - ABI-encoded calldata for the target
	 * @returns Encoded calldata for the execute function
	 */
	public static createAccountCallData(to: string, value: bigint, data: string): string {
		return BaseSimple7702Account.createAccountCallData(to, value, data);
	}

	/**
	 * Encode calldata for a single {@link SimpleMetaTransaction} using `execute`.
	 * @param metaTransaction - The transaction to encode
	 * @returns Encoded calldata for the execute function
	 */
	public static createAccountCallDataSingleTransaction(
		metaTransaction: SimpleMetaTransaction,
	): string {
		return BaseSimple7702Account.createAccountCallDataSingleTransaction(metaTransaction);
	}

	/**
	 * Encode calldata for a batch of {@link SimpleMetaTransaction}s using `executeBatch`.
	 * @param transactions - Array of transactions to batch
	 * @returns Encoded calldata for the executeBatch function
	 */
	public static createAccountCallDataBatchTransactions(
		transactions: SimpleMetaTransaction[],
	): string {
		return BaseSimple7702Account.createAccountCallDataBatchTransactions(transactions);
	}

	/**
	 * Create a MetaTransaction that withdraws from the deposit of the
	 * account in the EntryPoint (`withdrawDepositTo`): a call of the account
	 * to itself, to send in a user operation.
	 * @param withdrawAddress - the address to send to
	 * @param amount - the amount to withdraw, in wei
	 * @returns a metaTransaction
	 */
	public createWithdrawDepositMetaTransaction(
		withdrawAddress: string,
		amount: bigint,
	): SimpleMetaTransaction {
		return {
			to: this.accountAddress,
			value: 0n,
			data: createCallData(
				"0x4d44560d", // withdrawDepositTo(address,uint256)
				["address", "uint256"],
				[withdrawAddress, amount],
			),
		};
	}

	/**
	 * The hash of a user operation of this account, which its owner signs
	 * (with the domain tag of the account): the hash of the EntryPoint.
	 * @param userOperation - the user operation
	 * @param chainId - target chain id
	 * @returns the hash, a 0x-prefixed hex string of 32 bytes
	 */
	public getUserOperationHash(userOperation: UserOperationV9, chainId: bigint): string {
		return createUserOperationHash(userOperation, this.entrypointAddress, chainId);
	}

	/**
	 * Create a {@link UserOperationV9}: determines the nonce, fetches gas
	 * prices, estimates gas limits, and returns an unsigned UserOperation.
	 * The first UserOperation of an account made with `initializeNewAccount`
	 * carries the factory call that creates the account.
	 *
	 * The gas is estimated with a dummy signature, and an allowance is
	 * added to the estimated `verificationGasLimit` for what the
	 * verification of a real one takes more.
	 *
	 * @param transactions - One or more transactions to encode into callData
	 * @param providerRpc - JSON-RPC endpoint for nonce and gas price queries
	 * @param bundlerRpc - Bundler RPC endpoint for gas estimation
	 * @param overrides - Optional overrides for gas and nonce
	 * @returns A promise resolving to an unsigned {@link UserOperationV9}
	 */
	public async createUserOperation(
		transactions: SimpleMetaTransaction[],
		providerRpc?: string | Transport | JsonRpcNode,
		bundlerRpc?: string | Transport | Bundler,
		overrides: ExperimentalSimplePostQuantumCreateUserOperationOverrides = {},
	): Promise<UserOperationV9> {
		const estimateGas =
			overrides.skipGasEstimation !== true &&
			(overrides.preVerificationGas == null ||
				overrides.verificationGasLimit == null ||
				overrides.callGasLimit == null);
		if (estimateGas && bundlerRpc == null) {
			throw new AbstractionKitError(
				"BAD_DATA",
				"bundlerRpc can't be null if preVerificationGas," +
					"verificationGasLimit and callGasLimit are not overridden",
			);
		}
		const dummySignature = overrides.dummySignature ?? this.dummySignature();

		// The operation without its gas limits: whether it creates the account
		// is known once it has its nonce, and decides what is estimated.
		const userOperation = await this.builder().create(transactions, providerRpc, {
			...overrides,
			dummySignature,
			skipGasEstimation: true,
		});
		if (this.factoryAddress != null && this.factoryData != null && userOperation.nonce === 0n) {
			userOperation.factory = this.factoryAddress;
			userOperation.factoryData = this.factoryData;
		}

		if (estimateGas && bundlerRpc != null) {
			const [preVerificationGas, verificationGasLimit, callGasLimit] =
				await this.estimateUserOperationGas(userOperation, bundlerRpc, {
					stateOverrideSet: overrides.state_override_set,
					dummySignature,
				});
			userOperation.preVerificationGas =
				overrides.preVerificationGas ??
				withPercentage(preVerificationGas, overrides.preVerificationGasPercentageMultiplier);
			userOperation.verificationGasLimit =
				overrides.verificationGasLimit ??
				withPercentage(verificationGasLimit, overrides.verificationGasLimitPercentageMultiplier);
			userOperation.callGasLimit =
				overrides.callGasLimit ??
				withPercentage(callGasLimit, overrides.callGasLimitPercentageMultiplier);
		}
		return userOperation;
	}

	/**
	 * Estimate gas limits for a {@link UserOperationV9}, with the dummy
	 * signature of the account and its allowance added to the
	 * `verificationGasLimit`.
	 * @param userOperation - The UserOperation to estimate gas for
	 * @param bundlerRpc - Bundler RPC endpoint for gas estimation
	 * @param overrides - Optional overrides
	 * @param overrides.stateOverrideSet - State overrides to apply during estimation
	 * @param overrides.dummySignature - Custom dummy signature for estimation: with it, no allowance is added
	 * @returns A promise resolving to `[preVerificationGas, verificationGasLimit, callGasLimit]`
	 */
	public async estimateUserOperationGas(
		userOperation: UserOperationV9,
		bundlerRpc: string | Transport | Bundler,
		overrides: {
			stateOverrideSet?: StateOverrideSet;
			dummySignature?: string;
		} = {},
	): Promise<[bigint, bigint, bigint]> {
		const [preVerificationGas, verificationGasLimit, callGasLimit] = await this.builder().estimate(
			userOperation,
			bundlerRpc,
			{
				stateOverrideSet: overrides.stateOverrideSet,
				dummySignature: overrides.dummySignature ?? this.dummySignature(),
			},
		);
		return [
			preVerificationGas,
			overrides.dummySignature == null || overrides.dummySignature === this.dummySignature()
				? verificationGasLimit + this.verificationGasAllowance()
				: verificationGasLimit,
			callGasLimit,
		];
	}

	/**
	 * Send a signed {@link UserOperationV9} to a bundler for on-chain inclusion.
	 * @param userOperation - The signed UserOperation to submit
	 * @param bundlerRpc - Bundler RPC endpoint
	 * @returns A {@link SendUseroperationResponse} that can be used to wait for inclusion
	 */
	public async sendUserOperation(
		userOperation: UserOperationV9,
		bundlerRpc: string | Transport | Bundler,
	): Promise<SendUseroperationResponse> {
		return this.builder().send(userOperation, bundlerRpc);
	}
}
