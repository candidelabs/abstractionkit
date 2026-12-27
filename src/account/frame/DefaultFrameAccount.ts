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
	type Frame,
	FrameMode,
	type FrameTransaction,
	setFrameProof,
} from "../../frameTransaction";
import type { LeanSphincsPublicKey } from "../../signer/leanSphincs/LeanSphincsSigner";
import type { ExternalSigner } from "../../signer/types";
import type { JsonRpcNode, Transport } from "../../transport";
import { sendJsonRpcRequest } from "../../utils";
import {
	type AccountInfo,
	EIP8141_LEANSPHINCS_VERIFIER,
	EIP8141_SECP256K1_VERIFIER,
	getAccountInfo,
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

		const timeoutMs = (overrides.timeoutInSeconds ?? 120) * 1000;
		const intervalMs = (overrides.requestIntervalInSeconds ?? 1) * 1000;
		const deadline = Date.now() + timeoutMs;
		type Receipt = { frameReceipts?: { status: string }[] };
		let receipt: Receipt;
		for (;;) {
			const found = (await sendJsonRpcRequest(providerRpc, "eth_getTransactionReceipt", [
				transactionHash,
			])) as unknown as Receipt | null;
			if (found !== null) {
				receipt = found;
				break;
			}
			if (Date.now() > deadline) {
				throw new AbstractionKitError(
					"TIMEOUT",
					`the migration ${transactionHash} was not included in ${timeoutMs / 1000} seconds`,
					{ context: { transactionHash } },
				);
			}
			await new Promise((resolve) => setTimeout(resolve, intervalMs));
		}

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
