import { AbstractionKitError } from "../../errors";
import {
	concat,
	dataLength,
	getBytes,
	type Hex,
	hexlify,
	isHexString,
	privateKeyToAddress,
	signHash,
} from "../../ethereUtils";
import {
	createFrameTransactionSignatureHash,
	createProofFrame,
	encodeFrameTransaction,
	FRAME_FLAG_APPROVE_EXECUTION_AND_PAYMENT,
	FRAME_FLAG_ATOMIC_BATCH,
	type Frame,
	FrameMode,
	type FrameTransaction,
	setFrameProof,
} from "../../frameTransaction";
import type { LeanSphincsPublicKey } from "../../signer/leanSphincs/LeanSphincsSigner";
import type { ExternalSigner } from "../../signer/types";
import type { JsonRpcNode, Transport } from "../../transport";
import { type MetaTransaction, Operation } from "../../types";
import { sendJsonRpcRequest } from "../../utils";
import {
	type AccountInfo,
	EIP8141_KEY_SLOT,
	EIP8141_LEANSPHINCS_VERIFIER,
	EIP8141_SECP256K1_VERIFIER,
	getAccountInfo,
	getDefaultAccountKey,
} from "../../utils8141";

/** What each key signs to migrate an account: see {@link DefaultFrameAccount.createMigrationTransactionHash}. */
export type MigrationTransactionHashes = {
	/** For the ECDSA key of the account: the 32-byte hash of the transaction. */
	ecdsa: Hex;
	/** For the leanSPHINCS key that the account moves to: the 40-byte signature hash, signed as a raw message. */
	leanSphincs: Hex;
};

/** The signatures that migrate an account: see {@link DefaultFrameAccount.signMigrationTransaction}. */
export type MigrationTransactionSignatures = {
	/** The ECDSA signature, of 65 bytes: `r || s || v`, with v as 27 or 28, or as 0 or 1. */
	ecdsa: string;
	/** The leanSPHINCS signature, of 6,772 bytes. */
	leanSphincs: string;
};

/** A holder of a leanSPHINCS key that signs raw 40-byte messages, such as `LeanSphincsSigner`. */
export interface LeanSphincsMessageSigner {
	readonly publicKey: LeanSphincsPublicKey;
	/** Sign a 40-byte message. @returns the 6,772-byte signature */
	signMessage(message: Hex): string | Promise<string>;
}

/** The result of {@link DefaultFrameAccount.sendMigrationTransaction}. */
export type MigrationResult = {
	transactionHash: string;
	/** The account, read from the node once the transaction is included. */
	accountInfo: AccountInfo;
};

/** The limits of the frame of one call: see {@link DefaultFrameAccount.createFrameTransaction}. */
export type CallGasLimits = {
	/** For the execution of the call. What is left is refunded. */
	executionGasLimit: bigint;
	/** For the state that the call adds (EIP-8037): a new account, a new storage word. What is left is refunded. */
	stateGasLimit: bigint;
};

/** What {@link DefaultFrameAccount.createFrameTransaction} reads from the node, or computes, unless it is given. */
export type FrameTransactionOverrides = {
	nonce?: bigint;
	/** The most that the transaction may cost, in wei: a bound on all of its gas, at twice the base fee plus the tip. */
	maxFee?: bigint;
	maxPriorityFeePerGas?: bigint;
	/**
	 * Whether the calls are one batch: if one fails, none of them happens.
	 * True by default. If false, each call is alone, and a call that fails
	 * does not undo the others.
	 */
	atomic?: boolean;
	/**
	 * The limits of the calls, in order. With them the node is not asked to
	 * simulate the transaction, which it does with `eth_simulateV1`.
	 */
	callGasLimits?: CallGasLimits[];
	/** For the default code to approve: 5,000 unless the simulation says more. */
	verifyGasLimit?: bigint;
	/** Percent on top of the gas that the simulation used: 20 by default. */
	gasLimitPercentageMultiplier?: number;
};

/** What became of a call: `"skipped"` is a call of a batch after one that failed. */
export type FrameCallStatus = "success" | "failed" | "skipped";

/** The result of {@link DefaultFrameAccount.sendFrameTransaction}. */
export type FrameTransactionResult = {
	transactionHash: string;
	/** Whether every call succeeded. */
	success: boolean;
	/**
	 * Each call, in order. In a batch (the default), a call that succeeded
	 * before one that failed is undone, and is still `"success"` here: when
	 * `success` is false, nothing of a batch happened.
	 */
	calls: FrameCallStatus[];
};

const ECDSA_PROOF_BYTES = 65;
const LEANSPHINCS_KEY_BYTES = 40;
const LEANSPHINCS_SIGNATURE_BYTES = 6772;

/**
 * An account on the default code of frame transactions (EIP-8141): its code is
 * `0xef0101 || EIP8141_DEFAULT_ACCOUNT`, and it is authenticated by the
 * verifier and key in its storage.
 *
 * **Experimental.** EIP-8141 is a draft. What is here follows hegota-devnet-1
 * and is checked against the reth of that devnet only.
 */
export class DefaultFrameAccount {
	/** The first byte of the data of the set-key operation of the default code. */
	static readonly SET_KEY_SELECTOR = "0x01";

	/** What the secp256k1 verifier costs, with the access to it. A proof frame is charged all of its limit. */
	static readonly SECP256K1_PROOF_GAS = 3_100n;
	/** What the leanSPHINCS verifier costs, with the access to it. */
	static readonly LEANSPHINCS_PROOF_GAS = 23_600n;
	/** For the default code to approve for an account without code. */
	static readonly VERIFY_GAS = 100n;
	/** For the set-key operation: it used 33,300 on hegota-devnet-1. What is left is refunded. */
	static readonly SET_KEY_EXECUTION_GAS = 40_000n;
	/**
	 * For the set-key operation: the delegation (23 bytes) and the two words of
	 * a 40-byte key (64 bytes each), at 1,530 a byte, are 231,030. What is left
	 * is refunded.
	 */
	static readonly SET_KEY_STATE_GAS = 240_000n;
	/** For the default code to approve with the key in the storage of an account: it used 4,300 on hegota-devnet-1. */
	static readonly KEY_VERIFY_GAS = 5_000n;

	/**
	 * Create the frame transaction that moves an account without code to the
	 * default code, with a leanSPHINCS key: an ordinary account, or one that has
	 * cleared its EIP-7702 delegation. The account sends it and pays for it.
	 *
	 * The transaction is not signed: its two proofs are placeholders. Sign it
	 * with {@link signMigrationTransaction}, or elsewhere from
	 * {@link createMigrationTransactionHash}, and send it with
	 * {@link sendMigrationTransaction}.
	 *
	 * The migration cannot be undone: the ECDSA key of the account signs for
	 * nothing afterwards.
	 *
	 * @param accountAddress - the account to migrate
	 * @param leanSphincsPublicKey - the key that the account moves to
	 * @param providerRpc - the JSON-RPC endpoint of a node, or a transport to one
	 * @param overrides - the nonce and the fees, which are read from the node otherwise
	 * @throws if the account has code. An EIP-7702 delegated account first clears
	 * its delegation, with its own account class.
	 */
	static async createMigrationTransaction(
		accountAddress: string,
		leanSphincsPublicKey: LeanSphincsPublicKey,
		providerRpc: string | Transport | JsonRpcNode,
		overrides: { nonce?: bigint; maxFee?: bigint; maxPriorityFeePerGas?: bigint } = {},
	): Promise<FrameTransaction> {
		const key = leanSphincsKey(leanSphincsPublicKey);

		const info = await getAccountInfo(accountAddress, providerRpc);
		if (info.kind === "eip7702Delegated") {
			throw new AbstractionKitError(
				"BAD_DATA",
				`the account is delegated to ${info.delegate} (EIP-7702): clear the delegation first`,
				{ context: { accountAddress, accountInfo: info } },
			);
		}
		if (info.kind !== "empty") {
			throw new AbstractionKitError(
				"BAD_DATA",
				"only an account without code can migrate to the default code",
				{ context: { accountAddress, accountInfo: info } },
			);
		}

		const [chainId, nonce] = await Promise.all([
			sendJsonRpcRequest(providerRpc, "eth_chainId", []),
			overrides.nonce ??
				sendJsonRpcRequest(providerRpc, "eth_getTransactionCount", [accountAddress, "pending"]),
		]);

		const frames: Frame[] = [
			// the ECDSA key of the account signs for it, for the last time
			createProofFrame(
				EIP8141_SECP256K1_VERIFIER,
				`0x${accountAddress.slice(2).toLowerCase().padStart(64, "0")}`,
				32,
				ECDSA_PROOF_BYTES,
				DefaultFrameAccount.SECP256K1_PROOF_GAS,
			),
			// the new key signs too: an account cannot move to a key that does not sign
			createProofFrame(
				EIP8141_LEANSPHINCS_VERIFIER,
				key,
				40,
				LEANSPHINCS_SIGNATURE_BYTES,
				DefaultFrameAccount.LEANSPHINCS_PROOF_GAS,
			),
			// the default code approves on the proof of the ECDSA key: the account sends, and pays
			{
				mode: FrameMode.VERIFY,
				flags: FRAME_FLAG_APPROVE_EXECUTION_AND_PAYMENT,
				target: null,
				executionGasLimit: DefaultFrameAccount.VERIFY_GAS,
				stateGasLimit: 0n,
				value: 0n,
				data: "0x",
			},
			// the set-key operation of the default code
			{
				mode: FrameMode.SENDER,
				flags: 0,
				target: null,
				executionGasLimit: DefaultFrameAccount.SET_KEY_EXECUTION_GAS,
				stateGasLimit: DefaultFrameAccount.SET_KEY_STATE_GAS,
				value: 0n,
				data: concat([DefaultFrameAccount.SET_KEY_SELECTOR, EIP8141_LEANSPHINCS_VERIFIER, key]),
			},
		];

		const transaction: FrameTransaction = {
			chainId: BigInt(chainId as string),
			nonce: BigInt(nonce as string | bigint),
			sender: accountAddress,
			frames,
			maxFee: 0n,
			maxPriorityFeePerGas: overrides.maxPriorityFeePerGas ?? 10n ** 9n,
		};

		if (overrides.maxFee !== undefined) {
			transaction.maxFee = overrides.maxFee;
		} else {
			const block = (await sendJsonRpcRequest(providerRpc, "eth_getBlockByNumber", [
				"latest",
				false,
			])) as unknown as { baseFeePerGas: string };
			// max_fee is a total: a bound on the gas of the transaction, at twice the base fee plus the tip
			transaction.maxFee =
				maxGas(transaction) * (2n * BigInt(block.baseFeePerGas) + transaction.maxPriorityFeePerGas);
		}
		return transaction;
	}

	/**
	 * What each key signs to migrate an account. Makes no request, so a signer
	 * can compute it again from the transaction it is shown.
	 *
	 * @param transaction - from {@link createMigrationTransaction}
	 * @returns `ecdsa`, a 32-byte hash for the ECDSA key of the account, and
	 * `leanSphincs`, a 40-byte message for the key that the account moves to.
	 * The first is the start of the second.
	 */
	static createMigrationTransactionHash(transaction: FrameTransaction): MigrationTransactionHashes {
		assertMigrationTransaction(transaction);
		const leanSphincs = createFrameTransactionSignatureHash(transaction);
		return { ecdsa: hexlify(getBytes(leanSphincs).slice(0, 32)), leanSphincs };
	}

	/**
	 * Sign a migration with both keys. It uses one of the signatures that the
	 * leanSPHINCS key may make.
	 *
	 * @param transaction - from {@link createMigrationTransaction}
	 * @param ecdsaSigner - the ECDSA key of the account: a private key, or a signer with `signHash`
	 * @param leanSphincsSigner - the key that the account moves to
	 * @returns the signatures, for {@link sendMigrationTransaction}
	 * @throws before anything is signed, if a key is not the one of the transaction
	 */
	static async signMigrationTransaction(
		transaction: FrameTransaction,
		ecdsaSigner: string | ExternalSigner<unknown>,
		leanSphincsSigner: LeanSphincsMessageSigner,
	): Promise<MigrationTransactionSignatures> {
		const hashes = DefaultFrameAccount.createMigrationTransactionHash(transaction);

		const ecdsaAddress =
			typeof ecdsaSigner === "string" ? privateKeyToAddress(ecdsaSigner) : ecdsaSigner.address;
		if (ecdsaAddress.toLowerCase() !== transaction.sender.toLowerCase()) {
			throw new AbstractionKitError(
				"BAD_DATA",
				"the ECDSA signer is not the account that migrates",
				{
					context: { signer: ecdsaAddress, account: transaction.sender },
				},
			);
		}
		const key = leanSphincsKey(leanSphincsSigner.publicKey);
		if (key !== migrationKey(transaction)) {
			throw new AbstractionKitError(
				"BAD_DATA",
				"the leanSPHINCS signer does not hold the key that the account moves to",
				{ context: { signer: key, transaction: migrationKey(transaction) } },
			);
		}

		let ecdsa: string;
		if (typeof ecdsaSigner === "string") {
			ecdsa = signHash(ecdsaSigner, hashes.ecdsa).serialized;
		} else if (ecdsaSigner.signHash !== undefined) {
			ecdsa = await ecdsaSigner.signHash(hashes.ecdsa, undefined);
		} else {
			throw new AbstractionKitError(
				"BAD_DATA",
				"the ECDSA signer has to sign a raw hash (signHash): a frame transaction is not typed data",
			);
		}
		const leanSphincs = await leanSphincsSigner.signMessage(hashes.leanSphincs);
		return { ecdsa, leanSphincs };
	}

	/**
	 * Send a signed migration, wait until it is included, and read the account
	 * back from the node.
	 *
	 * @param transaction - from {@link createMigrationTransaction}
	 * @param signatures - from {@link signMigrationTransaction}, or of the
	 * values of {@link createMigrationTransactionHash}
	 * @param providerRpc - the JSON-RPC endpoint of a node, or a transport to one
	 * @param overrides - how long to wait for the transaction, 120 seconds by default
	 * @throws if a signature is of the wrong length, if the node refuses the
	 * transaction or does not include it in time, or if the account is not on
	 * the default code with the new key afterwards
	 */
	static async sendMigrationTransaction(
		transaction: FrameTransaction,
		signatures: MigrationTransactionSignatures,
		providerRpc: string | Transport | JsonRpcNode,
		overrides: { timeoutInSeconds?: number; requestIntervalInSeconds?: number } = {},
	): Promise<MigrationResult> {
		assertMigrationTransaction(transaction);
		const [ecdsaFrame, leanSphincsFrame, ...rest] = transaction.frames as [
			Frame,
			Frame,
			...Frame[],
		];
		const signed: FrameTransaction = {
			...transaction,
			frames: [
				setFrameProof(ecdsaFrame, ecdsaProof(signatures.ecdsa)),
				setFrameProof(leanSphincsFrame, signatures.leanSphincs),
				...rest,
			],
		};

		const transactionHash = (await sendJsonRpcRequest(providerRpc, "eth_sendRawTransaction", [
			encodeFrameTransaction(signed),
		])) as string;

		const receipt = await waitForReceipt(transactionHash, providerRpc, overrides, "migration");

		// a failing frame does not undo the transaction: the status of each frame tells
		const failed = (receipt.frameReceipts ?? [])
			.map((frame, index) => ({ index, status: Number(frame.status) }))
			.filter((frame) => frame.status !== 1);
		const accountInfo = await getAccountInfo(transaction.sender, providerRpc);
		const migrated =
			accountInfo.kind === "eip7851Delegated" &&
			accountInfo.delegate === "default" &&
			accountInfo.verifier === "leanSphincs";
		if (failed.length > 0 || !migrated) {
			throw new AbstractionKitError(
				"NODE_ERROR",
				`the migration ${transactionHash} was included, but the account did not move to the default code`,
				{
					context: {
						transactionHash,
						failedFrames: failed.map((frame) => frame.index),
						accountInfo,
					},
				},
			);
		}
		return { transactionHash, accountInfo };
	}

	/**
	 * Create a frame transaction of an account on the default code with a
	 * leanSPHINCS key, as {@link createMigrationTransaction} leaves it: the
	 * account makes the calls, and pays for them.
	 *
	 * The limits of the calls come from the node, which simulates the
	 * transaction (`eth_simulateV1`) with another key in the place of the key
	 * of the account, so that no signature of the leanSPHINCS key is used. A
	 * node that cannot do that needs `overrides.callGasLimits`.
	 *
	 * The transaction is not signed: its proof is a placeholder. Sign it with
	 * {@link signFrameTransaction}, and send it with {@link DefaultFrameAccount.sendFrameTransaction}.
	 *
	 * @param accountAddress - the account
	 * @param calls - what the account calls, in order: one batch, unless `overrides.atomic` is false
	 * @param providerRpc - the JSON-RPC endpoint of a node, or a transport to one
	 * @throws if the account is not on the default code with a leanSPHINCS key;
	 * if a call is to the account itself, or is a delegate call; and if a call
	 * fails in the simulation
	 */
	static async createFrameTransaction(
		accountAddress: string,
		calls: MetaTransaction[],
		providerRpc: string | Transport | JsonRpcNode,
		overrides: FrameTransactionOverrides = {},
	): Promise<FrameTransaction> {
		if (calls.length === 0) {
			throw new AbstractionKitError("BAD_DATA", "a frame transaction needs a call");
		}
		const account = accountAddress.toLowerCase();
		for (const [index, call] of calls.entries()) {
			if (!isHexString(call.to, 20)) {
				throw new AbstractionKitError("BAD_DATA", `call ${index} is not to an address`);
			}
			if (call.operation !== undefined && call.operation !== Operation.Call) {
				throw new AbstractionKitError(
					"BAD_DATA",
					`call ${index} is a delegate call: the default code only calls`,
				);
			}
			// a frame to the account itself is an operation of the default code, such as a change of its key
			if (call.to.toLowerCase() === account) {
				throw new AbstractionKitError(
					"BAD_DATA",
					`call ${index} is to the account itself, which is an operation of the default code and not a call`,
				);
			}
		}
		const given = overrides.callGasLimits;
		if (given !== undefined && given.length !== calls.length) {
			throw new AbstractionKitError("BAD_DATA", "callGasLimits has a limit for each call", {
				context: { calls: calls.length, callGasLimits: given.length },
			});
		}
		const margin = overrides.gasLimitPercentageMultiplier ?? 20;
		if (!Number.isFinite(margin) || margin < 0) {
			throw new AbstractionKitError(
				"BAD_DATA",
				"gasLimitPercentageMultiplier is a number, 0 or more",
			);
		}

		const info = await getAccountInfo(accountAddress, providerRpc);
		const stored =
			info.kind === "eip7851Delegated" && info.delegate === "default"
				? await getDefaultAccountKey(accountAddress, providerRpc)
				: undefined;
		if (
			stored === undefined ||
			stored.verifier !== EIP8141_LEANSPHINCS_VERIFIER ||
			dataLength(stored.key) !== LEANSPHINCS_KEY_BYTES
		) {
			throw new AbstractionKitError(
				"BAD_DATA",
				"the account is not on the default code with a leanSPHINCS key: migrate it first",
				{ context: { accountAddress, accountInfo: info } },
			);
		}

		const [chainId, nonce, block] = await Promise.all([
			sendJsonRpcRequest(providerRpc, "eth_chainId", []),
			overrides.nonce ??
				sendJsonRpcRequest(providerRpc, "eth_getTransactionCount", [accountAddress, "pending"]),
			sendJsonRpcRequest(providerRpc, "eth_getBlockByNumber", ["latest", false]),
		]);
		const { baseFeePerGas, gasLimit: blockGasLimit } = block as unknown as {
			baseFeePerGas: string;
			gasLimit: string;
		};
		const maxPriorityFeePerGas = overrides.maxPriorityFeePerGas ?? 10n ** 9n;
		// max_fee is a total: a bound on the gas of the transaction, at twice the base fee plus the tip
		const gasPrice = 2n * BigInt(baseFeePerGas) + maxPriorityFeePerGas;

		const transaction: FrameTransaction = {
			chainId: BigInt(chainId as string),
			nonce: BigInt(nonce as string | bigint),
			sender: accountAddress,
			frames: [
				createProofFrame(
					EIP8141_LEANSPHINCS_VERIFIER,
					stored.key,
					40,
					LEANSPHINCS_SIGNATURE_BYTES,
					DefaultFrameAccount.LEANSPHINCS_PROOF_GAS,
				),
				// the default code approves on the proof of the key in its storage: the account sends, and pays
				{
					mode: FrameMode.VERIFY,
					flags: FRAME_FLAG_APPROVE_EXECUTION_AND_PAYMENT,
					target: null,
					executionGasLimit: overrides.verifyGasLimit ?? DefaultFrameAccount.KEY_VERIFY_GAS,
					stateGasLimit: 0n,
					value: 0n,
					data: "0x",
				},
				...calls.map(
					(call, index): Frame => ({
						mode: FrameMode.SENDER,
						// every frame of a batch but its last one carries the flag
						flags:
							(overrides.atomic ?? true) && index < calls.length - 1 ? FRAME_FLAG_ATOMIC_BATCH : 0,
						target: call.to,
						executionGasLimit: given?.[index]?.executionGasLimit ?? 0n,
						stateGasLimit: given?.[index]?.stateGasLimit ?? 0n,
						value: call.value,
						data: call.data,
					}),
				),
			],
			maxFee: 0n,
			maxPriorityFeePerGas,
		};

		if (given === undefined) {
			await setSimulatedGasLimits(
				transaction,
				providerRpc,
				gasPrice,
				BigInt(blockGasLimit),
				margin,
				overrides.verifyGasLimit,
			);
		}
		if (overrides.maxFee !== undefined) {
			transaction.maxFee = overrides.maxFee;
		} else {
			// twice: the bytes of the transaction are a part of its gas, and max_fee is among them
			transaction.maxFee = maxGas(transaction) * gasPrice;
			transaction.maxFee = maxGas(transaction) * gasPrice;
		}
		return transaction;
	}

	/**
	 * Sign a frame transaction of {@link DefaultFrameAccount.createFrameTransaction} with the key
	 * of the account. It uses one of the signatures that the key may make.
	 *
	 * Makes no request. What is signed is
	 * `createFrameTransactionSignatureHash(transaction)`, a 40-byte message.
	 *
	 * @returns the signature, of 6,772 bytes, for {@link DefaultFrameAccount.sendFrameTransaction}
	 * @throws before anything is signed, if the transaction is not one of
	 * createFrameTransaction, or if the signer does not hold its key
	 */
	static async signFrameTransaction(
		transaction: FrameTransaction,
		leanSphincsSigner: LeanSphincsMessageSigner,
	): Promise<string> {
		assertCallTransaction(transaction);
		const key = leanSphincsKey(leanSphincsSigner.publicKey);
		const proven = hexlify(
			getBytes((transaction.frames[0] as Frame).data).slice(2, 2 + LEANSPHINCS_KEY_BYTES),
		);
		if (key !== proven) {
			throw new AbstractionKitError(
				"BAD_DATA",
				"the leanSPHINCS signer does not hold the key of the transaction",
				{ context: { signer: key, transaction: proven } },
			);
		}
		return leanSphincsSigner.signMessage(createFrameTransactionSignatureHash(transaction));
	}

	/**
	 * Send a signed frame transaction, and wait until it is included.
	 *
	 * A transaction whose calls fail is included too, and paid for: read
	 * `success` and `calls` of the result.
	 *
	 * @param transaction - from {@link DefaultFrameAccount.createFrameTransaction}
	 * @param signature - from {@link signFrameTransaction}
	 * @param providerRpc - the JSON-RPC endpoint of a node, or a transport to one
	 * @param overrides - how long to wait for the transaction, 120 seconds by default
	 * @throws if the signature is of the wrong length, and if the node refuses
	 * the transaction or does not include it in time
	 */
	static async sendFrameTransaction(
		transaction: FrameTransaction,
		signature: string,
		providerRpc: string | Transport | JsonRpcNode,
		overrides: { timeoutInSeconds?: number; requestIntervalInSeconds?: number } = {},
	): Promise<FrameTransactionResult> {
		assertCallTransaction(transaction);
		const [proofFrame, ...rest] = transaction.frames as [Frame, ...Frame[]];
		const signed: FrameTransaction = {
			...transaction,
			frames: [setFrameProof(proofFrame, signature), ...rest],
		};
		const transactionHash = (await sendJsonRpcRequest(providerRpc, "eth_sendRawTransaction", [
			encodeFrameTransaction(signed),
		])) as string;
		const receipt = await waitForReceipt(
			transactionHash,
			providerRpc,
			overrides,
			"frame transaction",
		);
		// the proof frame and the frame of the default code come first
		const statuses = (receipt.frameReceipts ?? []).slice(2).map((frame) => Number(frame.status));
		if (statuses.length !== transaction.frames.length - 2) {
			throw new AbstractionKitError(
				"BAD_DATA",
				`the receipt of ${transactionHash} does not tell of each of its frames`,
				{ context: { transactionHash, receipt } },
			);
		}
		const calls = statuses.map(
			(status): FrameCallStatus => (status === 1 ? "success" : status === 2 ? "skipped" : "failed"),
		);
		return { transactionHash, success: calls.every((call) => call === "success"), calls };
	}
}

/** A leanSPHINCS public key as the protocol takes it: `PK.seed || PK.root`, 40 bytes, in lower case. */
function leanSphincsKey(publicKey: LeanSphincsPublicKey): Hex {
	if (
		!isHexString(publicKey?.seed, LEANSPHINCS_KEY_BYTES / 2) ||
		!isHexString(publicKey?.root, LEANSPHINCS_KEY_BYTES / 2)
	) {
		throw new AbstractionKitError(
			"BAD_DATA",
			"not a leanSPHINCS public key: its seed and its root are 20 bytes each",
		);
	}
	return concat([publicKey.seed, publicKey.root]).toLowerCase() as Hex;
}

/** The key that a migration transaction sets: the end of the data of its set-key frame. */
function migrationKey(transaction: FrameTransaction): Hex {
	const data = getBytes((transaction.frames[3] as Frame).data);
	return hexlify(data.slice(21));
}

/** Throws unless a transaction has the frames of {@link DefaultFrameAccount.createMigrationTransaction}. */
function assertMigrationTransaction(transaction: FrameTransaction): void {
	const [ecdsa, leanSphincs, verify, setKey] = transaction.frames;
	const sender = transaction.sender.toLowerCase();
	const targetsSender = (frame: Frame) =>
		frame.target === null || frame.target.toLowerCase() === sender;
	const isMigration =
		transaction.frames.length === 4 &&
		ecdsa !== undefined &&
		leanSphincs !== undefined &&
		verify !== undefined &&
		setKey !== undefined &&
		ecdsa.mode === FrameMode.PROOF &&
		ecdsa.target?.toLowerCase() === EIP8141_SECP256K1_VERIFIER &&
		dataLength(ecdsa.data) === 2 + 32 + 32 + ECDSA_PROOF_BYTES &&
		ecdsa.data.toLowerCase().startsWith(`0x2020${sender.slice(2).padStart(64, "0")}`) &&
		leanSphincs.mode === FrameMode.PROOF &&
		leanSphincs.target?.toLowerCase() === EIP8141_LEANSPHINCS_VERIFIER &&
		dataLength(leanSphincs.data) === 2 + LEANSPHINCS_KEY_BYTES + 40 + LEANSPHINCS_SIGNATURE_BYTES &&
		verify.mode === FrameMode.VERIFY &&
		targetsSender(verify) &&
		setKey.mode === FrameMode.SENDER &&
		targetsSender(setKey) &&
		dataLength(setKey.data) === 1 + 20 + LEANSPHINCS_KEY_BYTES &&
		setKey.data
			.toLowerCase()
			.startsWith(
				`${DefaultFrameAccount.SET_KEY_SELECTOR}${EIP8141_LEANSPHINCS_VERIFIER.slice(2)}`,
			) &&
		// the key that is proven is the key that is set
		hexlify(getBytes(leanSphincs.data).slice(2, 2 + LEANSPHINCS_KEY_BYTES)) ===
			migrationKey(transaction);
	if (!isMigration) {
		throw new AbstractionKitError(
			"BAD_DATA",
			"not a migration transaction: create it with DefaultFrameAccount.createMigrationTransaction",
		);
	}
}

/** The receipt of a frame transaction, as far as it is read here. */
type FrameReceipt = { frameReceipts?: { status: string }[] };

/** Asks for the receipt of a transaction until there is one. */
async function waitForReceipt(
	transactionHash: string,
	providerRpc: string | Transport | JsonRpcNode,
	overrides: { timeoutInSeconds?: number; requestIntervalInSeconds?: number },
	what: string,
): Promise<FrameReceipt> {
	const timeoutMs = (overrides.timeoutInSeconds ?? 120) * 1000;
	const intervalMs = (overrides.requestIntervalInSeconds ?? 1) * 1000;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const found = (await sendJsonRpcRequest(providerRpc, "eth_getTransactionReceipt", [
			transactionHash,
		])) as unknown as FrameReceipt | null;
		if (found !== null) {
			return found;
		}
		if (Date.now() > deadline) {
			throw new AbstractionKitError(
				"TIMEOUT",
				`the ${what} ${transactionHash} was not included in ${timeoutMs / 1000} seconds`,
				{ context: { transactionHash } },
			);
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}

/** Throws unless a transaction has the frames of {@link DefaultFrameAccount.createFrameTransaction}. */
function assertCallTransaction(transaction: FrameTransaction): void {
	const [proof, verify, ...calls] = transaction.frames;
	const sender = transaction.sender.toLowerCase();
	const isCalls =
		proof !== undefined &&
		verify !== undefined &&
		calls.length > 0 &&
		proof.mode === FrameMode.PROOF &&
		proof.target?.toLowerCase() === EIP8141_LEANSPHINCS_VERIFIER &&
		dataLength(proof.data) === 2 + LEANSPHINCS_KEY_BYTES + 40 + LEANSPHINCS_SIGNATURE_BYTES &&
		verify.mode === FrameMode.VERIFY &&
		verify.flags === FRAME_FLAG_APPROVE_EXECUTION_AND_PAYMENT &&
		(verify.target === null || verify.target.toLowerCase() === sender) &&
		calls.every(
			(frame, index) =>
				frame.mode === FrameMode.SENDER &&
				// not the account itself: that is an operation of the default code, such as a change of its key
				frame.target !== null &&
				frame.target.toLowerCase() !== sender &&
				(frame.flags === 0 ||
					(frame.flags === FRAME_FLAG_ATOMIC_BATCH && index < calls.length - 1)),
		);
	if (!isCalls) {
		throw new AbstractionKitError(
			"BAD_DATA",
			"not a transaction of calls: create it with DefaultFrameAccount.createFrameTransaction",
		);
	}
}

/**
 * A key that anybody knows, for simulations only: it stands in the storage of
 * the account, in the simulation, for the key that must not sign for nothing.
 */
const SIMULATION_KEY = `0x${"8141".repeat(16)}`;

/** A frame, as `eth_simulateV1` tells of it. */
type FrameResult = {
	status: string;
	executionGasUsed: string;
	stateGasUsed: string;
	returnData?: string;
};

/**
 * Sets the limits of the frame of the default code and of the calls of a
 * transaction to what a simulation by the node uses, and `margin` percent.
 */
async function setSimulatedGasLimits(
	transaction: FrameTransaction,
	providerRpc: string | Transport | JsonRpcNode,
	gasPrice: bigint,
	blockGasLimit: bigint,
	margin: number,
	verifyGasLimit: bigint | undefined,
): Promise<void> {
	const [, verify, ...calls] = transaction.frames as [Frame, Frame, ...Frame[]];
	const signer = privateKeyToAddress(SIMULATION_KEY);
	const signerWord: Hex = `0x${signer.slice(2).toLowerCase().padStart(64, "0")}`;
	// verifier (20 bytes) || k (1 byte) || key (k bytes), from the key slot on
	const stored = `${EIP8141_SECP256K1_VERIFIER.slice(2)}20${signerWord.slice(2)}`.padEnd(128, "0");
	const stateDiff = {
		[EIP8141_KEY_SLOT]: `0x${stored.slice(0, 64)}`,
		[`0x${(BigInt(EIP8141_KEY_SLOT) + 1n).toString(16)}`]: `0x${stored.slice(64)}`,
	};
	const balance = BigInt(
		(await sendJsonRpcRequest(providerRpc, "eth_getBalance", [
			transaction.sender,
			"latest",
		])) as string,
	);

	const simulate = async (limits: CallGasLimits[], verifyLimit: bigint): Promise<FrameResult[]> => {
		const unsigned: FrameTransaction = {
			...transaction,
			frames: [
				createProofFrame(
					EIP8141_SECP256K1_VERIFIER,
					signerWord,
					32,
					ECDSA_PROOF_BYTES,
					DefaultFrameAccount.SECP256K1_PROOF_GAS,
				),
				{ ...verify, executionGasLimit: verifyLimit },
				...calls.map((frame, index) => ({ ...frame, ...(limits[index] as CallGasLimits) })),
			],
		};
		unsigned.maxFee = maxGas(unsigned) * gasPrice;
		const hash = getBytes(createFrameTransactionSignatureHash(unsigned)).slice(0, 32);
		const [proofFrame, ...rest] = unsigned.frames as [Frame, ...Frame[]];
		const frames = [
			setFrameProof(proofFrame, ecdsaProof(signHash(SIMULATION_KEY, hash).serialized)),
			...rest,
		];
		let result: unknown;
		try {
			result = await sendJsonRpcRequest(providerRpc, "eth_simulateV1", [
				{
					blockStateCalls: [
						{
							// the balance: what the account has, and the bound on the fee of the simulation
							stateOverrides: {
								[transaction.sender]: { balance: balance + unsigned.maxFee, stateDiff },
							},
							calls: [
								{
									type: "0x6",
									from: transaction.sender,
									chainId: unsigned.chainId,
									nonce: unsigned.nonce,
									maxFee: unsigned.maxFee,
									maxPriorityFeePerGas: unsigned.maxPriorityFeePerGas,
									frames: frames.map((frame) => ({
										mode: `0x${frame.mode.toString(16)}`,
										flags: `0x${frame.flags.toString(16)}`,
										target: frame.target,
										executionGas: frame.executionGasLimit,
										stateGas: frame.stateGasLimit,
										value: frame.value,
										data: frame.data,
									})),
								},
							],
						},
					],
				},
				"latest",
			]);
		} catch (cause) {
			throw new AbstractionKitError(
				"NODE_ERROR",
				"the node did not simulate the transaction (eth_simulateV1): give overrides.callGasLimits, or see the cause",
				{ cause: cause as Error },
			);
		}
		const frameResults = (
			result as { calls?: { frameResults?: FrameResult[] }[] }[] | undefined
		)?.[0]?.calls?.[0]?.frameResults;
		if (!Array.isArray(frameResults) || frameResults.length !== frames.length) {
			throw new AbstractionKitError(
				"BAD_DATA",
				"the simulation of the node does not tell of each frame: give overrides.callGasLimits",
				{ context: { result: JSON.stringify(result) ?? null } },
			);
		}
		return frameResults;
	};
	const failedCalls = (results: FrameResult[]) =>
		results
			.slice(2)
			.map((frame, index) => ({
				index,
				status: Number(frame.status),
				returnData: frame.returnData,
			}))
			.filter((frame) => frame.status === 0);

	// with room: a part of what a block holds, for each limit of each call
	const room = blockGasLimit / 4n / BigInt(calls.length);
	const first = await simulate(
		calls.map(() => ({ executionGasLimit: room, stateGasLimit: room })),
		100_000n,
	);
	if (failedCalls(first).length > 0) {
		throw new AbstractionKitError(
			"EXECUTION_REVERTED",
			`call ${(failedCalls(first)[0] as { index: number }).index} fails in the simulation of the transaction`,
			{ context: { failedCalls: failedCalls(first) } },
		);
	}
	const withMargin = (used: string) => {
		const scaled = BigInt(used) * BigInt(Math.round((100 + margin) * 100));
		return (scaled + 9_999n) / 10_000n;
	};
	const limits = first.slice(2).map((frame) => ({
		executionGasLimit: withMargin(frame.executionGasUsed),
		stateGasLimit: withMargin(frame.stateGasUsed),
	}));
	const verifyUsed = withMargin((first[1] as FrameResult).executionGasUsed);
	const verifyLimit =
		verifyGasLimit ??
		(verifyUsed > DefaultFrameAccount.KEY_VERIFY_GAS
			? verifyUsed
			: DefaultFrameAccount.KEY_VERIFY_GAS);

	// again with these limits: a call can need more than it uses, since a call inside it gets a part of what is left
	for (let round = 0; ; round++) {
		const failed = failedCalls(await simulate(limits, verifyLimit));
		if (failed.length === 0) {
			break;
		}
		if (round === 4) {
			throw new AbstractionKitError(
				"EXECUTION_REVERTED",
				`call ${(failed[0] as { index: number }).index} fails with the limits of the simulation: give overrides.callGasLimits`,
				{
					context: {
						failedCalls: failed,
						callGasLimits: limits.map((limit) => ({
							executionGasLimit: limit.executionGasLimit.toString(),
							stateGasLimit: limit.stateGasLimit.toString(),
						})),
					},
				},
			);
		}
		for (const { index } of failed) {
			const limit = limits[index] as CallGasLimits;
			limit.executionGasLimit *= 2n;
		}
	}
	verify.executionGasLimit = verifyLimit;
	for (const [index, frame] of calls.entries()) {
		Object.assign(frame, limits[index]);
	}
}

/** An ECDSA signature `r || s || v` as the secp256k1 verifier takes it: `v || r || s`, with v as 0 or 1. */
function ecdsaProof(signature: string): Uint8Array {
	const bytes = getBytes(signature);
	if (bytes.length !== ECDSA_PROOF_BYTES) {
		throw new AbstractionKitError("BAD_DATA", "the ECDSA signature must be 65 bytes: r || s || v");
	}
	const v = bytes[64] as number;
	const recovery = v >= 27 ? v - 27 : v;
	if (recovery !== 0 && recovery !== 1) {
		throw new AbstractionKitError(
			"BAD_DATA",
			"the v of the ECDSA signature must be 27 or 28, or 0 or 1",
		);
	}
	return getBytes(concat([new Uint8Array([recovery]), bytes.slice(0, 64)]));
}

/**
 * A bound on the gas of a frame transaction: the limits of its frames, and the
 * floor price of its bytes, with the base of hegota-devnet-1.
 */
function maxGas(transaction: FrameTransaction): bigint {
	const FRAME_TX_BASE_GAS = 12_000n;
	const FRAME_GAS = 475n;
	const FLOOR_GAS_PER_BYTE = 64n;
	const limits = transaction.frames.reduce(
		(total, frame) => total + frame.executionGasLimit + frame.stateGasLimit,
		0n,
	);
	return (
		FRAME_TX_BASE_GAS +
		FRAME_GAS * BigInt(transaction.frames.length) +
		FLOOR_GAS_PER_BYTE * BigInt(dataLength(encodeFrameTransaction(transaction))) +
		limits
	);
}
