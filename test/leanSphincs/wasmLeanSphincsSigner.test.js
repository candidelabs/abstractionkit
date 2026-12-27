// The leanSPHINCS signer in WebAssembly against the one in TypeScript, and
// against the test vectors of Safe's verifier. Offline.

const { inspect } = require('node:util');
const { LeanSphincsSigner, WasmLeanSphincsSigner } = require('../../dist/index.cjs');
const { hexlify, randomBytes, dataSlice, concat, getBytes } = require('ethers');

const vectors = require('./fixtures/safeVectors.json');
const HALF = 20;
const MESSAGE = 40;

describe('leanSPHINCS in WebAssembly', () => {
    const read = (v) => ({
        publicKey: { seed: dataSlice(v.P, 0, HALF), root: dataSlice(v.root, 0, HALF) },
        message: concat([v.m0, dataSlice(v.m1, 0, MESSAGE - 32)]),
        signature: v.signature,
    });

    test.each(vectors.map((v) => [v.label, v]))('verifies %s, and nothing near it', async (_label, v) => {
        const { publicKey, message, signature } = read(v);
        const flip = (data, offset) => {
            const bytes = getBytes(data);
            bytes[offset] ^= 1;
            return hexlify(bytes);
        };
        expect(await WasmLeanSphincsSigner.verifyMessage(publicKey, message, signature)).toBe(true);
        expect(await WasmLeanSphincsSigner.verifyMessage(publicKey, flip(message, 0), signature)).toBe(false);
        expect(await WasmLeanSphincsSigner.verifyMessage(publicKey, message, flip(signature, 3000))).toBe(false);
        expect(await WasmLeanSphincsSigner.verifyMessage(publicKey, message, dataSlice(signature, 1))).toBe(false);
        expect(
            await WasmLeanSphincsSigner.verifyMessage({ ...publicKey, root: flip(publicKey.root, 0) }, message, signature),
        ).toBe(false);
    });

    test('makes the keys and the signatures of the signer in TypeScript', async () => {
        for (let i = 0; i < 2; i++) {
            const seed = randomBytes(32);
            const reference = LeanSphincsSigner.fromSeed(seed);
            const signer = await WasmLeanSphincsSigner.fromSeed(seed);
            expect(signer.publicKey).toEqual(reference.publicKey);
            expect(signer.profile).toBe('standard');
            expect(signer.maxSignatures).toBe(reference.maxSignatures);

            const hash = hexlify(randomBytes(32));
            const signature = signer.signHash(hash);
            expect(signature).toBe(reference.signHash(hash));
            expect(LeanSphincsSigner.verifyHash(reference.publicKey, hash, signature)).toBe(true);
            expect(await WasmLeanSphincsSigner.verifyHash(signer.publicKey, hash, signature)).toBe(true);

            const message = hexlify(randomBytes(MESSAGE));
            expect(signer.signMessage(message)).toBe(reference.signMessage(message));
            signer.free();
        }
    }, 60_000);

    test('takes the seed as hex, and leaves the seed of the caller as it was', async () => {
        const seed = new Uint8Array(32).fill(9);
        const fromBytes = await WasmLeanSphincsSigner.fromSeed(seed);
        const fromHex = await WasmLeanSphincsSigner.fromSeed(hexlify(seed));
        expect(fromHex.publicKey).toEqual(fromBytes.publicKey);
        expect(seed.every((byte) => byte === 9)).toBe(true);
        await expect(WasmLeanSphincsSigner.fromSeed(new Uint8Array(31))).rejects.toThrow(/32 bytes/);
        await expect(WasmLeanSphincsSigner.fromSeed(seed, 'other')).rejects.toThrow(/unknown leanSPHINCS profile/);
        expect(() => fromBytes.signHash('0x1234')).toThrow(/32 bytes/);
        expect(() => fromBytes.signMessage(new Uint8Array(39))).toThrow(/40 bytes/);
    });

    test('a key is the same from its leaves, and only with the key that is expected', async () => {
        const seed = new Uint8Array(32).fill(7);
        const whole = await WasmLeanSphincsSigner.fromSeed(seed);
        const count = WasmLeanSphincsSigner.leafCount('standard');
        expect(count).toBe(1024);
        const parts = new Uint8Array(count * 20);
        for (let start = 0; start < count; start += 256) {
            parts.set(await WasmLeanSphincsSigner.topLeaves(seed, 'standard', start, start + 256), start * 20);
        }
        expect(hexlify(parts)).toBe(hexlify(whole.leaves()));

        const again = await WasmLeanSphincsSigner.fromLeaves(seed, 'standard', parts, whole.publicKey);
        const hash = hexlify(randomBytes(32));
        expect(again.signHash(hash)).toBe(whole.signHash(hash));

        const changed = parts.slice();
        changed[100] ^= 1;
        await expect(WasmLeanSphincsSigner.fromLeaves(seed, 'standard', changed, whole.publicKey)).rejects.toThrow(
            /not the leaves/,
        );
        await expect(WasmLeanSphincsSigner.fromLeaves(seed, 'standard', parts)).rejects.toThrow();
    });

    test('an automated key is another key, with its own limit', async () => {
        const seed = new Uint8Array(32).fill(5);
        const standard = await WasmLeanSphincsSigner.topLeaves(seed, 'standard', 0, 2);
        const automated = await WasmLeanSphincsSigner.topLeaves(seed, 'automated', 0, 2);
        expect(hexlify(automated)).not.toBe(hexlify(standard));
        expect(WasmLeanSphincsSigner.leafCount('automated')).toBe(1 << 20);
    });

    test('a freed key signs no more, and does not show its secrets', async () => {
        const signer = await WasmLeanSphincsSigner.fromSeed(new Uint8Array(32).fill(3));
        expect(inspect(signer, { depth: 5, showHidden: true })).not.toMatch(/#key|Function|0303/);
        expect(JSON.stringify(signer)).not.toMatch(/030303/);
        signer.free();
        signer.free();
        expect(() => signer.signHash(hexlify(randomBytes(32)))).toThrow(/freed/);
    });
});
