// Frame transactions: https://eips.ethereum.org/EIPS/eip-8141
// 0x06 || rlp([chain_id, nonce_keys, nonce, sender, frames, [max_fee, max_priority_fee_per_gas], blob_versioned_hashes])
// frames = [[mode, flags, target, [execution, state], value, data], ...]
//
// The EIP is a draft. What is here follows the revision of hegota-devnet-1
// (ethereum/EIPs at 19ca3abf), is checked against the test vectors of the EIP,
// and against the reth of that devnet.
import { shake256 } from "@noble/hashes/sha3";
import {
	concat,
	dataLength,
	encodeRlp,
	getBytes,
	type Hex,
	hexlify,
	type RlpStructuredDataish,
	toBeArray,
} from "./ethereUtils";

/** The type byte of a frame transaction. */
export const FRAME_TX_TYPE = "0x06";

/** Who calls a frame, and what it is for. */
export enum FrameMode {
	/** Called by the entry point: deployments and post-operations. */
	DEFAULT = 0,
	/** Called by the entry point, statically: validation. Its code approves with `APPROVE`. */
	VERIFY = 1,
	/** Called by the sender, once the sender has approved: the calls of the transaction. */
	SENDER = 2,
	/** Called by nobody: the verifier at the target checks the proof of a claim. */
	PROOF = 3,
}

/** A `VERIFY` frame may approve the payment: its account pays. */
export const FRAME_FLAG_APPROVE_PAYMENT = 0x01;
/** A `VERIFY` frame may approve the execution: the `SENDER` frames of the transaction may run. Only at the sender. */
export const FRAME_FLAG_APPROVE_EXECUTION = 0x02;
/** A `VERIFY` frame may approve both. */
export const FRAME_FLAG_APPROVE_EXECUTION_AND_PAYMENT = 0x03;
/** The frame succeeds or is rolled back together with the next one. */
export const FRAME_FLAG_ATOMIC_BATCH = 0x04;
/** Marks a `PROOF` frame whose proof is left out, as in the signature hash. Not valid in a transaction. */
export const FRAME_FLAG_ELIDED = 0x40;

/** One frame of a frame transaction. */
export type Frame = {
	mode: FrameMode;
	/** The approval scope of a `VERIFY` frame, and {@link FRAME_FLAG_ATOMIC_BATCH}. */
	flags: number;
	/** The account called, or null for the sender of the transaction. */
	target: string | null;
	executionGasLimit: bigint;
	stateGasLimit: bigint;
	value: bigint;
	/** The calldata of the frame. For a `PROOF` frame: `claim || proof`. */
	data: string;
};

/** A frame transaction (EIP-8141). It has no signature field: its `PROOF` frames carry the signatures. */
export type FrameTransaction = {
	chainId: bigint;
	nonce: bigint;
	sender: string;
	frames: Frame[];
	/** The most the payer pays for the whole transaction, in wei. A total, not a price of gas. */
	maxFee: bigint;
	maxPriorityFeePerGas: bigint;
	blobVersionedHashes?: string[];
};

/** An unsigned integer as RLP takes it: big-endian, with no leading zero, and nothing for zero. */
function rlpInteger(value: bigint | number): Uint8Array {
	if (BigInt(value) < 0n) {
		throw new RangeError("a negative number in a frame transaction");
	}
	return BigInt(value) === 0n ? new Uint8Array() : toBeArray(value);
}

function rlpFrame(frame: Frame): RlpStructuredDataish {
	if (frame.target !== null && dataLength(frame.target) !== 20) {
		throw new RangeError("the target of a frame must be an address or null");
	}
	return [
		rlpInteger(frame.mode),
		rlpInteger(frame.flags),
		frame.target === null ? new Uint8Array() : getBytes(frame.target),
		[rlpInteger(frame.executionGasLimit), rlpInteger(frame.stateGasLimit)],
		rlpInteger(frame.value),
		getBytes(frame.data),
	];
}

/**
 * The bytes of a frame transaction, as `eth_sendRawTransaction` takes them:
 * the type byte, then the RLP of its fields.
 */
export function encodeFrameTransaction(transaction: FrameTransaction): Hex {
	if (dataLength(transaction.sender) !== 20) {
		throw new RangeError("the sender of a frame transaction must be an address");
	}
	return concat([
		FRAME_TX_TYPE,
		encodeRlp([
			rlpInteger(transaction.chainId),
			// nonce_keys: always empty
			[],
			rlpInteger(transaction.nonce),
			getBytes(transaction.sender),
			transaction.frames.map(rlpFrame),
			[rlpInteger(transaction.maxFee), rlpInteger(transaction.maxPriorityFeePerGas)],
			(transaction.blobVersionedHashes ?? []).map((hash) => getBytes(hash)),
		]),
	]);
}

/**
 * The length of the claim at the start of the data of a `PROOF` frame:
 * `k (1 byte) || m (1 byte) || key (k bytes) || msg (m bytes)`.
 */
function claimLength(data: Uint8Array): number {
	const [k, m] = data;
	if (k === undefined || m === undefined || k < 32 || k > 64 || m < 32 || m > 64) {
		throw new RangeError(
			"a proof frame must start with a claim: its key and message are 32 to 64 bytes",
		);
	}
	if (data.length < 2 + k + m) {
		throw new RangeError("the claim of a proof frame is cut short");
	}
	return 2 + k + m;
}

/**
 * A `PROOF` frame as the signature hash takes it: the proof is replaced by its
 * length, in 4 bytes, and the frame is flagged as elided. A signature can
 * then be part of a proof without signing itself.
 */
function elide(frame: Frame): Frame {
	if (frame.mode !== FrameMode.PROOF || (frame.flags & FRAME_FLAG_ELIDED) !== 0) {
		return frame;
	}
	const data = getBytes(frame.data);
	const end = claimLength(data);
	const proofLength = new Uint8Array(4);
	new DataView(proofLength.buffer).setUint32(0, data.length - end);
	return {
		...frame,
		flags: frame.flags | FRAME_FLAG_ELIDED,
		data: concat([data.slice(0, end), proofLength]),
	};
}

/**
 * The 40-byte signature hash of a frame transaction: SHAKE256 of the
 * transaction with the proofs of its `PROOF` frames left out, their lengths
 * kept. A proof therefore has to have its final length before anything is
 * signed, whatever bytes it holds.
 *
 * A claim whose message is 40 zero bytes stands for this hash, and one whose
 * message is 32 zero bytes for its first 32 bytes:
 * {@link createFrameTransactionHash}.
 */
export function createFrameTransactionSignatureHash(transaction: FrameTransaction): Hex {
	const elided = { ...transaction, frames: transaction.frames.map(elide) };
	return hexlify(shake256(getBytes(encodeFrameTransaction(elided)), { dkLen: 40 }));
}

/**
 * The hash of a frame transaction, which is also its 32-byte signature hash:
 * the first 32 bytes of {@link createFrameTransactionSignatureHash}. It does
 * not depend on the proofs, only on their lengths.
 */
export function createFrameTransactionHash(transaction: FrameTransaction): Hex {
	return hexlify(getBytes(createFrameTransactionSignatureHash(transaction)).slice(0, 32));
}

/**
 * A `PROOF` frame that claims "the key signed this transaction", with a
 * placeholder of zero bytes where its proof goes: {@link setFrameProof} puts
 * the proof in, once the transaction is signed.
 *
 * @param verifier - the verifier of the signature scheme
 * @param key - the key of the claim, of 32 to 64 bytes
 * @param messageLength - 32 or 40: which form of the signature hash the key signs
 * @param proofLength - the length of the proof, in bytes
 * @param executionGasLimit - what the verifier costs. A proof frame is charged all of it.
 */
export function createProofFrame(
	verifier: string,
	key: string,
	messageLength: 32 | 40,
	proofLength: number,
	executionGasLimit: bigint,
): Frame {
	const keyLength = dataLength(key);
	if (keyLength < 32 || keyLength > 64) {
		throw new RangeError("the key of a claim must be 32 to 64 bytes");
	}
	return {
		mode: FrameMode.PROOF,
		flags: 0,
		target: verifier,
		executionGasLimit,
		stateGasLimit: 0n,
		value: 0n,
		data: concat([
			new Uint8Array([keyLength, messageLength]),
			key,
			// zero bytes: the signature hash, of this length
			new Uint8Array(messageLength),
			new Uint8Array(proofLength),
		]),
	};
}

/** A `PROOF` frame with `proof` in the place of its placeholder, which has to be of the same length. */
export function setFrameProof(frame: Frame, proof: string | Uint8Array): Frame {
	if (frame.mode !== FrameMode.PROOF) {
		throw new RangeError("not a proof frame");
	}
	const data = getBytes(frame.data);
	const end = claimLength(data);
	const bytes = getBytes(proof);
	if (bytes.length !== data.length - end) {
		throw new RangeError(
			`the proof must be ${data.length - end} bytes, the length that was signed, not ${bytes.length}`,
		);
	}
	return { ...frame, data: concat([data.slice(0, end), bytes]) };
}
