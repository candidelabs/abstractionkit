// The count of the signing attempts of a leanSPHINCS key. Offline.

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { hexlify, randomBytes } = require('ethers');
const {
    fileSignatureCountStore,
    LeanSphincsSigner,
    memorySignatureCountStore,
    WasmLeanSphincsSigner,
    withSignatureCount,
} = require('../../dist/index.cjs');

const hash = () => hexlify(randomBytes(32));
const keyOf = (signer) => `${signer.publicKey.seed}${signer.publicKey.root.slice(2)}`;

describe('a leanSPHINCS signer counts its signing attempts', () => {
    const seed = new Uint8Array(32).fill(0x21);

    test('a signer is not made without a store', async () => {
        expect(() => LeanSphincsSigner.fromSeed(seed)).toThrow(/needs a signature count store/);
        expect(() => LeanSphincsSigner.fromSeed(seed, {})).toThrow(/needs a signature count store/);
        await expect(WasmLeanSphincsSigner.fromSeed(seed)).rejects.toThrow(/needs a signature count store/);
        await expect(WasmLeanSphincsSigner.fromSeed(seed, 'standard')).rejects.toThrow(/needs a signature count store/);
        for (const startAt of [-1, 1.5, NaN, '3']) {
            await expect(
                WasmLeanSphincsSigner.fromSeed(seed, memorySignatureCountStore(), { startAt }),
            ).rejects.toThrow(/startAt is a whole number/);
        }
    });

    test('every attempt is counted once, in the store, before the key is used', async () => {
        const store = memorySignatureCountStore();
        const signer = await WasmLeanSphincsSigner.fromSeed(seed, store, { startAt: 0 });
        // the store has the key from when its signer is made
        expect(await store.get(keyOf(signer))).toBe(0);
        expect(await signer.signatureCount()).toBe(0);

        const first = hash();
        const signature = await signer.signHash(first);
        expect(await signer.signatureCount()).toBe(1);
        await signer.signMessage(new Uint8Array(40));
        expect(await signer.signatureCount()).toBe(2);
        // the same message again: the same signature, and another attempt
        expect(await signer.signHash(first)).toBe(signature);
        expect(await signer.signatureCount()).toBe(3);
        expect(await store.get(keyOf(signer))).toBe(3);

        // the count is saved when the key is used, not after
        const order = [];
        const watching = {
            ...store,
            increment: async (publicKey) => {
                const count = await store.increment(publicKey);
                order.push(`counted ${count}`);
                return count;
            },
        };
        const watched = await WasmLeanSphincsSigner.fromSeed(seed, watching);
        order.push(`signed ${(await watched.signHash(first)).length}`);
        expect(order).toEqual(['counted 4', 'signed 13546']);
        signer.free();
        watched.free();
    });

    test('the two signers of a key count in the same place', async () => {
        const store = memorySignatureCountStore();
        const wasm = await WasmLeanSphincsSigner.fromSeed(seed, store, { startAt: 0 });
        const typescript = LeanSphincsSigner.fromSeed(seed, store);
        await wasm.signHash(hash());
        await typescript.signHash(hash());
        expect(await wasm.signatureCount()).toBe(2);
        expect(await typescript.signatureCount()).toBe(2);
        // another key has its own count
        const other = await WasmLeanSphincsSigner.fromSeed(new Uint8Array(32).fill(0x22), store, { startAt: 7 });
        await other.signHash(hash());
        expect(await other.signatureCount()).toBe(8);
        expect(await wasm.signatureCount()).toBe(2);
        wasm.free();
        other.free();
    }, 60_000);

    test('a key that the store has not seen does not sign without a start', async () => {
        const store = memorySignatureCountStore();
        const signer = await WasmLeanSphincsSigner.fromSeed(seed, store);
        await expect(signer.signHash(hash())).rejects.toThrow(/has not seen this leanSPHINCS key: give startAt/);
        await expect(signer.signatureCount()).rejects.toThrow(/give startAt/);
        expect(await store.get(keyOf(signer))).toBeUndefined();

        // the number of attempts so far, of a key that signed elsewhere
        const known = await WasmLeanSphincsSigner.fromSeed(seed, store, { startAt: 1000 });
        await known.signHash(hash());
        expect(await known.signatureCount()).toBe(1001);
        // the store has the key now: the first signer signs, and a start is not read
        await signer.signHash(hash());
        const again = await WasmLeanSphincsSigner.fromSeed(seed, store, { startAt: 0 });
        expect(await again.signatureCount()).toBe(1002);
        signer.free();
        known.free();
        again.free();
    });

    test('a key signs no more at its number of signatures', async () => {
        const store = memorySignatureCountStore();
        const signer = await WasmLeanSphincsSigner.fromSeed(seed, store, { startAt: 130686 });
        expect(signer.maxSignatures).toBe(130687);
        await signer.signHash(hash());
        expect(await signer.signatureCount()).toBe(130687);
        await expect(signer.signHash(hash())).rejects.toThrow(/has made all of its 130687 signatures/);
        await expect(signer.signMessage(new Uint8Array(40))).rejects.toThrow(/must not sign again/);
        // and the count does not go on
        expect(await signer.signatureCount()).toBe(130687);

        const automated = { publicKey: signer.publicKey, maxSignatures: 33981680, signHash: async () => '0x00' };
        const more = withSignatureCount(automated, memorySignatureCountStore(), { startAt: 130687 });
        await expect(more.signHash(hash())).resolves.toBe('0x00');
        signer.free();
    });
});

describe('withSignatureCount, for a signer that does not count', () => {
    const publicKey = { seed: `0x${'aa'.repeat(20)}`, root: `0x${'BB'.repeat(20)}` };

    test('counts each call, also one that fails', async () => {
        let fail = false;
        const calls = [];
        const remote = {
            publicKey,
            signHash: async (h) => {
                calls.push(h);
                if (fail) throw new Error('the service is away');
                return '0x01';
            },
            signMessage: (m) => `0x02${m.slice(2, 4)}`,
        };
        const store = memorySignatureCountStore();
        const signer = withSignatureCount(remote, store, { startAt: 0, maxSignatures: 3 });
        expect(signer.publicKey).toBe(publicKey);
        expect(signer.maxSignatures).toBe(3);
        expect(await signer.signHash('0x10')).toBe('0x01');
        expect(await signer.signMessage('0x77')).toBe('0x0277');
        fail = true;
        await expect(signer.signHash('0x11')).rejects.toThrow(/the service is away/);
        // the attempt that failed is counted: the key was asked
        expect(await signer.signatureCount()).toBe(3);
        // a key is named in lower case, whatever the case of its halves
        expect(await store.get(`0x${'aa'.repeat(20)}${'bb'.repeat(20)}`)).toBe(3);

        fail = false;
        await expect(signer.signHash('0x12')).rejects.toThrow(/has made all of its 3 signatures/);
        expect(calls).toEqual(['0x10', '0x11']);
    });

    test('needs the number of signatures of the key, and what it is asked for', async () => {
        const store = memorySignatureCountStore();
        expect(() => withSignatureCount({ publicKey, signHash: async () => '0x' }, store)).toThrow(/give maxSignatures/);
        expect(() => withSignatureCount({ publicKey, maxSignatures: 5 })).toThrow(/needs a signature count store/);
        const onlyHash = withSignatureCount({ publicKey, maxSignatures: 5, signHash: async () => '0x' }, store, { startAt: 0 });
        await expect(onlyHash.signMessage('0x00')).rejects.toThrow(/the signer has no signMessage/);
        // nothing was asked of the key
        expect(await onlyHash.signatureCount()).toBe(0);
    });
});

describe('a store in a file', () => {
    let directory;
    let file;
    beforeEach(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'signature-counts-'));
        file = path.join(directory, 'counts.json');
    });
    afterEach(() => fs.rm(directory, { recursive: true, force: true }));
    const key = `0x${'ab'.repeat(40)}`;

    test('keeps the counts when the program ends', async () => {
        const store = fileSignatureCountStore(file, fs);
        expect(await store.get(key)).toBeUndefined();
        await store.start(key, 5);
        expect(await store.increment(key)).toBe(6);
        expect(await store.increment(key)).toBe(7);
        // a start does not set a count back
        await store.start(key, 0);
        expect(await store.get(key)).toBe(7);

        // another program, later
        const later = fileSignatureCountStore(file, fs);
        expect(await later.get(key)).toBe(7);
        expect(await later.increment(key)).toBe(8);
        expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ [key]: 8 });
        // nothing is left next to the file: no lock, and no file that was being written
        expect(await fs.readdir(directory)).toEqual(['counts.json']);
    });

    test('two programs with one file do not get the same number', async () => {
        const stores = [fileSignatureCountStore(file, fs), fileSignatureCountStore(file, fs), fileSignatureCountStore(file, fs)];
        const counts = await Promise.all(
            Array.from({ length: 60 }, (_, index) => stores[index % 3].increment(key)),
        );
        expect([...counts].sort((a, b) => a - b)).toEqual(Array.from({ length: 60 }, (_, index) => index + 1));
        expect(await stores[0].get(key)).toBe(60);
        expect(await fs.readdir(directory)).toEqual(['counts.json']);
    });

    test('a file that does not read as counts is not taken for no counts', async () => {
        const store = fileSignatureCountStore(file, fs);
        for (const text of ['', '{"0xab": 3', '[1, 2]', '{"0xab": -1}', '{"0xab": "7"}', '{"0xab": 1.5}']) {
            await fs.writeFile(file, text);
            await expect(store.increment(key)).rejects.toThrow();
            await expect(store.get(key)).rejects.toThrow();
            expect(await fs.readFile(file, 'utf8')).toBe(text);
        }
        // the lock is given back each time
        expect(await fs.readdir(directory)).toEqual(['counts.json']);
    });

    test('a lock that a program left behind is told of', async () => {
        await fs.writeFile(`${file}.lock`, '');
        const quick = { ...fs, open: fs.open };
        const realSetTimeout = global.setTimeout;
        // the waits of the store, without the time
        jest.spyOn(global, 'setTimeout').mockImplementation((run) => realSetTimeout(run, 0));
        try {
            await expect(fileSignatureCountStore(file, quick).increment(key)).rejects.toThrow(/\.lock is held/);
        } finally {
            global.setTimeout.mockRestore();
        }
        await fs.unlink(`${file}.lock`);
        expect(await fileSignatureCountStore(file, fs).increment(key)).toBe(1);
    });

    test('needs a path and the file functions of Node.js', () => {
        expect(() => fileSignatureCountStore(file)).toThrow(/require\("node:fs\/promises"\)/);
        expect(() => fileSignatureCountStore('', fs)).toThrow(/a path/);
    });

    test('a signer counts in it', async () => {
        const seed = new Uint8Array(32).fill(0x23);
        const signer = await WasmLeanSphincsSigner.fromSeed(seed, fileSignatureCountStore(file, fs), { startAt: 0 });
        await signer.signHash(hash());
        await signer.signHash(hash());
        signer.free();
        // the key again, in another run: it goes on from its count, with no start
        const again = await WasmLeanSphincsSigner.fromSeed(seed, fileSignatureCountStore(file, fs));
        expect(await again.signatureCount()).toBe(2);
        await again.signHash(hash());
        expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ [keyOf(again)]: 3 });
        again.free();
    });
});
