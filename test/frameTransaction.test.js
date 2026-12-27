// The encoding and the hashes of a frame transaction (EIP-8141), against the
// test vectors of the EIP (assets/eip-8141 in ethereum/EIPs, fetched on
// 2026-12-27). Offline.

const {
    createFrameTransactionHash,
    createFrameTransactionSignatureHash,
    createProofFrame,
    encodeFrameTransaction,
    FRAME_FLAG_APPROVE_EXECUTION,
    FRAME_FLAG_APPROVE_EXECUTION_AND_PAYMENT,
    FRAME_FLAG_APPROVE_PAYMENT,
    FRAME_FLAG_ATOMIC_BATCH,
    FrameMode,
    setFrameProof,
} = require('../dist/index.cjs');

const vectors = [
    ...require('./fixtures/eip8141/transaction-hash-vectors.json'),
    require('./fixtures/eip8141/mixed-signatures.json'),
];

// A minimal RLP decoder: a byte string becomes a Buffer, and a list an array.
function rlpDecode(bytes) {
    const read = (at) => {
        const first = bytes[at];
        const lengthOf = (base) => {
            if (first < base + 56) return [first - base, at + 1];
            const size = first - base - 55;
            return [Number(BigInt(`0x${bytes.subarray(at + 1, at + 1 + size).toString('hex')}`)), at + 1 + size];
        };
        if (first < 0x80) return [bytes.subarray(at, at + 1), at + 1];
        if (first < 0xc0) {
            const [length, start] = lengthOf(0x80);
            return [bytes.subarray(start, start + length), start + length];
        }
        const [length, start] = lengthOf(0xc0);
        const items = [];
        let next = start;
        while (next < start + length) {
            const [item, end] = read(next);
            items.push(item);
            next = end;
        }
        return [items, start + length];
    };
    return read(0)[0];
}

const int = (buffer) => (buffer.length === 0 ? 0n : BigInt(`0x${buffer.toString('hex')}`));
const hex = (buffer) => `0x${buffer.toString('hex')}`;

// A raw frame transaction as the SDK holds one.
function decode(raw) {
    const bytes = Buffer.from(raw.slice(2), 'hex');
    expect(bytes[0]).toBe(0x06);
    const [chainId, nonceKeys, nonce, sender, frames, [maxFee, maxPriorityFeePerGas], blobs] = rlpDecode(
        bytes.subarray(1),
    );
    expect(nonceKeys).toEqual([]);
    return {
        chainId: int(chainId),
        nonce: int(nonce),
        sender: hex(sender),
        frames: frames.map(([mode, flags, target, [execution, state], value, data]) => ({
            mode: Number(int(mode)),
            flags: Number(int(flags)),
            target: target.length === 0 ? null : hex(target),
            executionGasLimit: int(execution),
            stateGasLimit: int(state),
            value: int(value),
            data: hex(data),
        })),
        maxFee: int(maxFee),
        maxPriorityFeePerGas: int(maxPriorityFeePerGas),
        blobVersionedHashes: blobs.map(hex),
    };
}

describe('frame transactions, against the vectors of EIP-8141', () => {
    test.each(vectors.map((v) => [v.name, v]))('%s: encoding', (_name, vector) => {
        expect(encodeFrameTransaction(decode(vector.rawTransaction))).toBe(vector.rawTransaction);
    });

    test.each(vectors.filter((v) => v.sigHash).map((v) => [v.name, v]))('%s: hashes', (_name, vector) => {
        const transaction = decode(vector.rawTransaction);
        expect(createFrameTransactionSignatureHash(transaction)).toBe(vector.wideSigHash);
        expect(createFrameTransactionHash(transaction)).toBe(vector.sigHash);
        expect(createFrameTransactionHash(transaction)).toBe(vector.txHash);
    });

    test('the vectors cover proofs, and both forms of the signature hash', () => {
        expect(vectors.length).toBe(14);
        const mixed = decode(vectors.find((v) => v.name === 'mixed-signatures').rawTransaction);
        expect(mixed.frames.filter((f) => f.mode === FrameMode.PROOF).length).toBe(2);
    });
});

describe('the flags of a frame', () => {
    // the scope operand of APPROVE, in the EIP: payment is 0x1, and execution 0x2
    test('the scopes of an approval are those of the EIP', () => {
        expect(FRAME_FLAG_APPROVE_PAYMENT).toBe(0x1);
        expect(FRAME_FLAG_APPROVE_EXECUTION).toBe(0x2);
        expect(FRAME_FLAG_APPROVE_EXECUTION_AND_PAYMENT).toBe(FRAME_FLAG_APPROVE_PAYMENT | FRAME_FLAG_APPROVE_EXECUTION);
        expect(FRAME_FLAG_ATOMIC_BATCH).toBe(0x4);
    });
});

describe('proof frames', () => {
    const verifier = `0x${'00'.repeat(18)}81a1`;
    const key = `0x${'11'.repeat(32)}`;
    const transaction = (frame) => ({
        chainId: 1337n,
        nonce: 0n,
        sender: `0x${'22'.repeat(20)}`,
        frames: [frame],
        maxFee: 1n,
        maxPriorityFeePerGas: 1n,
    });

    test('a proof frame is a claim of the signature hash, and a placeholder', () => {
        const frame = createProofFrame(verifier, key, 32, 65, 3100n);
        expect(frame).toEqual({
            mode: FrameMode.PROOF,
            flags: 0,
            target: verifier,
            executionGasLimit: 3100n,
            stateGasLimit: 0n,
            value: 0n,
            data: `0x2020${'11'.repeat(32)}${'00'.repeat(32)}${'00'.repeat(65)}`,
        });
    });

    test('the hash depends on the length of a proof, not on its bytes', () => {
        const frame = createProofFrame(verifier, key, 32, 65, 3100n);
        const unsigned = createFrameTransactionSignatureHash(transaction(frame));
        const signed = setFrameProof(frame, `0x${'ab'.repeat(65)}`);
        expect(signed.data.endsWith('ab'.repeat(65))).toBe(true);
        expect(createFrameTransactionSignatureHash(transaction(signed))).toBe(unsigned);
        const longer = createProofFrame(verifier, key, 32, 66, 3100n);
        expect(createFrameTransactionSignatureHash(transaction(longer))).not.toBe(unsigned);
    });

    test('a proof of another length than the placeholder is refused', () => {
        const frame = createProofFrame(verifier, key, 32, 65, 3100n);
        expect(() => setFrameProof(frame, `0x${'ab'.repeat(64)}`)).toThrow(/65 bytes/);
        expect(() => setFrameProof({ ...frame, mode: FrameMode.SENDER }, '0x')).toThrow(/not a proof frame/);
    });

    test('a key of the wrong length is refused', () => {
        expect(() => createProofFrame(verifier, `0x${'11'.repeat(31)}`, 32, 65, 3100n)).toThrow(/32 to 64/);
    });
});
