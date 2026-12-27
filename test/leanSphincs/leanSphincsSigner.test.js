// The leanSPHINCS signer against the test vectors of Safe's verifier
// (test/json/leanSphincsVectors.json in safe-fndn/safe-smart-account, from
// PR #1191, at d72e190). Offline.

const { inspect } = require('node:util');
const { LeanSphincsSigner, memorySignatureCountStore } = require('../../dist/index.cjs');
const { hexlify, randomBytes, dataLength, dataSlice, concat } = require('ethers');

const vectors = require('./fixtures/safeVectors.json');
// Bytes of a half of a key, of a message and of a signature.
const HALF = 20;
const MESSAGE = 40;
const SIGNATURE = 6772;
// The seeds of python_key0_* and python_key1_*, as in Safe's LeanSphincs.spec.ts
const SEEDS = [new Uint8Array(32).fill(9), new Uint8Array(32).fill(7)];

const flipBit = (data, offset) => {
    const bytes = Buffer.from(data.slice(2), 'hex');
    bytes[offset] ^= 1;
    return hexlify(bytes);
};

describe('leanSPHINCS', () => {
    const read = (v) => ({
        publicKey: { seed: dataSlice(v.P, 0, HALF), root: dataSlice(v.root, 0, HALF) },
        message: concat([v.m0, dataSlice(v.m1, 0, MESSAGE - 32)]),
        signature: v.signature,
    });
    const signers = SEEDS.map((seed) => LeanSphincsSigner.fromSeed(seed, memorySignatureCountStore(), { startAt: 0 }));

    test.each(vectors.map((v) => [v.label, v]))('verifies %s, and nothing near it', (_label, v) => {
        const { publicKey, message: m, signature: sig } = read(v);
        const verify = (pk, msg, s) => LeanSphincsSigner.verifyMessage(pk, msg, s);
        expect(dataLength(sig)).toBe(SIGNATURE);
        expect(verify(publicKey, m, sig)).toBe(true);
        expect(verify(publicKey, flipBit(m, 0), sig)).toBe(false);
        expect(verify(publicKey, flipBit(m, MESSAGE - 1), sig)).toBe(false);
        expect(verify({ ...publicKey, seed: flipBit(publicKey.seed, 0) }, m, sig)).toBe(false);
        expect(verify({ ...publicKey, root: flipBit(publicKey.root, 0) }, m, sig)).toBe(false);
        for (const offset of [0, SIGNATURE >> 1, SIGNATURE - 1]) {
            expect(verify(publicKey, m, flipBit(sig, offset))).toBe(false);
        }
        expect(verify(publicKey, m, dataSlice(sig, 1))).toBe(false);
        expect(verify(publicKey, m, concat([sig, '0x00']))).toBe(false);
    });

    const reproducible = vectors.filter(({ label }) => /^python_key\d_\d$/.test(label));
    test('the vectors include signatures of known seeds', () => expect(reproducible.length).toBe(2));
    test.each(reproducible.map((v) => [v.label, v]))('reproduces %s from its seed', async (label, v) => {
        const signer = signers[Number(label[10])];
        const expected = read(v);
        expect(signer.publicKey).toEqual(expected.publicKey);
        expect(await signer.signMessage(expected.message)).toBe(expected.signature);
    });

    test('signs a hash as the hash followed by zeros', async () => {
        const hash = hexlify(randomBytes(32));
        const sig = await signers[0].signHash(hash);
        const padded = concat([hash, new Uint8Array(MESSAGE - 32)]);
        expect(dataLength(sig)).toBe(SIGNATURE);
        expect(LeanSphincsSigner.verifyHash(signers[0].publicKey, hash, sig)).toBe(true);
        expect(LeanSphincsSigner.verifyMessage(signers[0].publicKey, padded, sig)).toBe(true);
        expect(LeanSphincsSigner.verifyHash(signers[1].publicKey, hash, sig)).toBe(false);
    });

    test('rejects inputs of the wrong length', async () => {
        const before = await signers[0].signatureCount();
        await expect(signers[0].signHash('0x1234')).rejects.toThrow('the hash must be 32 bytes');
        await expect(signers[0].signMessage(new Uint8Array(32))).rejects.toThrow(`must be ${MESSAGE} bytes`);
        // a message of the previous parameters
        await expect(signers[0].signMessage(new Uint8Array(36))).rejects.toThrow(`must be ${MESSAGE} bytes`);
        // nothing was asked of the key, so nothing was counted
        expect(await signers[0].signatureCount()).toBe(before);
        expect(() => LeanSphincsSigner.fromSeed(new Uint8Array(31), memorySignatureCountStore())).toThrow('must be 32 bytes');
    });

    test('a key of the previous parameters does not verify', () => {
        const [v] = vectors;
        const { publicKey, message, signature } = read(v);
        const shorter = { seed: dataSlice(publicKey.seed, 0, 18), root: dataSlice(publicKey.root, 0, 18) };
        expect(LeanSphincsSigner.verifyMessage(shorter, message, signature)).toBe(false);
    });
});

test('keeps the seed private', async () => {
    const seed = new Uint8Array(32).fill(0xab);
    const signer = LeanSphincsSigner.fromSeed(seed, memorySignatureCountStore(), { startAt: 0 });
    expect(signer.maxSignatures).toBe(130687);
    expect(dataLength(signer.publicKey.seed)).toBe(HALF);
    expect(dataLength(signer.publicKey.root)).toBe(HALF);

    const shown = JSON.stringify(signer) + inspect(signer, { depth: 10, showHidden: true });
    expect(shown).not.toContain('abababab');
    expect(shown).not.toContain('secretKey');

    // the signer holds its own copy
    const hash = hexlify(randomBytes(32));
    const before = await signer.signHash(hash);
    seed.fill(0);
    expect(await signer.signHash(hash)).toBe(before);
});
