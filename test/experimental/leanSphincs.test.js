// Unit tests for the experimental leanSPHINCS support: the TypeScript signer
// against the reference signer, and the Safe leanSPHINCS verifier helpers
// against values taken from the contracts. Offline; no network.

const ak = require('../../dist/index.cjs');
const reference = require('./fixtures/leanSphincsReference.json');

const {
    ExperimentalLeanSphincsSigner: Signer,
    ExperimentalSafeLeanSphincsAccount: Account,
    ExperimentalSafeLeanSphincsVerifier: Verifier,
    fromExperimentalSafeLeanSphincs,
    SafeAccountV0_3_0,
    SafeMultiChainSigAccountV2,
} = ak;

const SIGNATURE_BYTES = 5646;
const byteLength = (hex) => (hex.length - 2) / 2;

// The key of the reference fixture. Making a key takes a couple of seconds:
// one signer for the whole file.
let signer;
beforeAll(() => {
    signer = Signer.fromSeed(reference.seed);
}, 60000);

describe('ExperimentalLeanSphincsSigner', () => {
    test('gives the public key of the reference signer for the same seed', () => {
        expect(signer.publicKey).toEqual({ publicSeed: reference.publicSeed, root: reference.root });
    });

    test('gives the signature of the reference signer, byte for byte', () => {
        const signature = signer.signHash(reference.message);
        expect(byteLength(signature)).toBe(SIGNATURE_BYTES);
        expect(signature).toBe(reference.signature);
    });

    test('accepts a seed as bytes', () => {
        const seed = Uint8Array.from(Buffer.from(reference.seed.slice(2), 'hex'));
        expect(Signer.fromSeed(seed).publicKey).toEqual(signer.publicKey);
    }, 60000);

    test('verifies its signatures, and the reference signature', () => {
        const hash = `0x${'ab'.repeat(32)}`;
        const signature = signer.signHash(hash);
        expect(Signer.verifyHash(signer.publicKey, hash, signature)).toBe(true);
        expect(Signer.verifyHash(signer.publicKey, reference.message, reference.signature)).toBe(true);
    });

    test('rejects another hash, another key, another domain and a tampered signature', () => {
        const { message, signature } = reference;
        const publicKey = signer.publicKey;
        expect(Signer.verifyHash(publicKey, `0x${'11'.repeat(32)}`, signature)).toBe(false);
        expect(Signer.verifyHash({ publicSeed: publicKey.root, root: publicKey.publicSeed }, message, signature)).toBe(false);
        expect(Signer.verifyHash(publicKey, message, signature, '0x00000000')).toBe(false);

        const flipped = signature.slice(0, -1) + (signature.endsWith('0') ? '1' : '0');
        expect(Signer.verifyHash(publicKey, message, flipped)).toBe(false);
        expect(Signer.verifyHash(publicKey, message, signature.slice(0, -2))).toBe(false);
        expect(Signer.verifyHash(publicKey, message, `${signature}00`)).toBe(false);
    });

    test('signs the hash completed by the domain of the Safe signer contracts', () => {
        const message = Uint8Array.from(Buffer.from(reference.message.slice(2) + '2ee407d5', 'hex'));
        const signature = signer.signMessage(message);
        expect(`0x${Buffer.from(signature).toString('hex')}`).toBe(reference.signature);
        expect(Signer.verifyMessage(signer.publicKey, message, signature)).toBe(true);
        expect(Signer.SAFE_MESSAGE_DOMAIN).toBe('0x2ee407d5');
    });

    test('signing is deterministic', () => {
        const hash = `0x${'cd'.repeat(32)}`;
        expect(signer.signHash(hash)).toBe(signer.signHash(hash));
    });

    test('rejects seeds, messages and hashes of other lengths', () => {
        expect(() => Signer.fromSeed(`0x${'5a'.repeat(31)}`)).toThrow(RangeError);
        expect(() => Signer.fromSeed(new Uint8Array(33))).toThrow(RangeError);
        expect(() => signer.signMessage(new Uint8Array(32))).toThrow(RangeError);
        expect(() => signer.signHash(`0x${'ab'.repeat(31)}`)).toThrow(RangeError);
        expect(() => signer.signHash(reference.message, '0x00')).toThrow(RangeError);
    });

    test('exposes the sizes and the limit of the scheme', () => {
        expect(Signer.SIGNATURE_LENGTH).toBe(SIGNATURE_BYTES);
        expect(Signer.MESSAGE_LENGTH).toBe(36);
        expect(Signer.MAX_SIGNATURES).toBe(340000);
    });
});

describe('ExperimentalSafeLeanSphincsVerifier', () => {
    // `getSigner` of the deployed factory, for the key of the fixture and the
    // default verifiers.
    const SIGNER_ADDRESS = '0xa83A19e19fBc59a9fE82e5dc86F214a7FC577F6a';
    const publicKey = { publicSeed: reference.publicSeed, root: reference.root };
    // the two halves of the key, each at the start of an ABI word
    const KEY_WORDS =
        '74330f47969f2579382425e9e6655b63ecd60000000000000000000000000000' +
        'f1ca2bebf01e2359147f9d14d05e9541dd260000000000000000000000000000';
    const VERIFIERS_WORD = '000000000000000000000000315d9f3663cd6780e12e0bb9e833a389bf3a29ec';

    describe('encodeVerifiers', () => {
        test('packs no precompile and the verifier contract by default', () => {
            expect(Verifier.encodeVerifiers()).toBe('0x0000315d9f3663cd6780e12e0bb9e833a389bf3a29ec');
            expect(Verifier.DEFAULT_LEAN_SPHINCS_PRECOMPILE).toBe('0x0000000000000000000000000000000000000000');
        });

        test('packs a precompile in the 2 high bytes', () => {
            const verifiers = Verifier.encodeVerifiers({
                leanSphincsPrecompileVerifier: '0x0000000000000000000000000000000000000b0b',
                leanSphincsContractVerifier: '0x1111111111111111111111111111111111111111',
            });
            expect(verifiers).toBe('0x0b0b1111111111111111111111111111111111111111');
        });

        test('rejects a precompile that is not a precompile address', () => {
            expect(() =>
                Verifier.encodeVerifiers({ leanSphincsPrecompileVerifier: '0x1111111111111111111111111111111111111111' }),
            ).toThrow(RangeError);
        });
    });

    describe('createSignerAddress', () => {
        test('gives the address that the factory creates the signer at', () => {
            expect(Verifier.createSignerAddress(publicKey)).toBe(SIGNER_ADDRESS);
        });

        test('depends on every field', () => {
            const addresses = new Set([
                Verifier.createSignerAddress(publicKey),
                Verifier.createSignerAddress({ publicSeed: publicKey.root, root: publicKey.publicSeed }),
                Verifier.createSignerAddress(publicKey, {
                    leanSphincsPrecompileVerifier: '0x0000000000000000000000000000000000000b0b',
                }),
                Verifier.createSignerAddress(publicKey, {
                    leanSphincsContractVerifier: '0x1111111111111111111111111111111111111111',
                }),
                Verifier.createSignerAddress(publicKey, {
                    leanSphincsSignerFactory: '0x2222222222222222222222222222222222222222',
                }),
                Verifier.createSignerAddress(publicKey, {
                    leanSphincsSignerSingleton: '0x3333333333333333333333333333333333333333',
                }),
            ]);
            expect(addresses.size).toBe(6);
        });

        test('rejects key halves that are not 18 bytes', () => {
            expect(() => Verifier.createSignerAddress({ publicSeed: '0x1234', root: publicKey.root })).toThrow(RangeError);
            expect(() =>
                Verifier.createSignerAddress({ publicSeed: publicKey.publicSeed, root: `${publicKey.root}00` }),
            ).toThrow(RangeError);
            expect(() => Verifier.createSignerAddress({ publicSeed: 'not hex', root: publicKey.root })).toThrow(TypeError);
        });
    });

    describe('meta transactions', () => {
        test('createDeploySignerMetaTransaction calls createSigner of the factory', () => {
            expect(Verifier.createDeploySignerMetaTransaction(publicKey)).toEqual({
                to: Verifier.DEFAULT_LEAN_SPHINCS_SIGNER_FACTORY,
                value: 0n,
                data: `0xc0d96105${KEY_WORDS}${VERIFIERS_WORD}`,
            });
        });

        test('createConfigureSharedSignerMetaTransaction is a delegate call of configure', () => {
            expect(Verifier.createConfigureSharedSignerMetaTransaction(publicKey)).toEqual({
                to: Verifier.DEFAULT_LEAN_SPHINCS_SHARED_SIGNER,
                value: 0n,
                data: `0x364f6e7e${KEY_WORDS}${VERIFIERS_WORD}`,
                operation: ak.Operation.Delegate,
            });
        });

        test('createReplaceSharedSignerMetaTransactions creates the signer and swaps the owners', () => {
            const safe = '0x4444444444444444444444444444444444444444';
            const [deploy, swap] = Verifier.createReplaceSharedSignerMetaTransactions(safe, publicKey);
            expect(deploy).toEqual(Verifier.createDeploySignerMetaTransaction(publicKey));
            const word = (address) => address.slice(2).toLowerCase().padStart(64, '0');
            expect(swap).toEqual({
                to: safe,
                value: 0n,
                data:
                    '0xe318b52b' +
                    word(Verifier.SENTINEL_OWNERS) +
                    word(Verifier.DEFAULT_LEAN_SPHINCS_SHARED_SIGNER) +
                    word(SIGNER_ADDRESS),
            });

            const prevOwner = '0x5555555555555555555555555555555555555555';
            const [, other] = Verifier.createReplaceSharedSignerMetaTransactions(safe, publicKey, { prevOwner });
            expect(other.data.slice(10, 74)).toBe(word(prevOwner));
        });
    });

    describe('createSafeInitializerCallData', () => {
        const params = {
            safe4337ModuleAddress: SafeMultiChainSigAccountV2.DEFAULT_SAFE_4337_MODULE_ADDRESS,
            safeModuleSetupAddress: SafeMultiChainSigAccountV2.DEFAULT_SAFE_MODULE_SETUP_ADDRESS,
        };

        test('is a setup whose first owner is the shared signer, configured with the key', () => {
            const initializer = Verifier.createSafeInitializerCallData(publicKey, params);
            expect(initializer.startsWith('0xb63e800d')).toBe(true); // setup
            const body = initializer.toLowerCase();
            expect(body).toContain(Verifier.DEFAULT_LEAN_SPHINCS_SHARED_SIGNER.slice(2).toLowerCase());
            // the delegate call of configure, with the key
            expect(body).toContain(`364f6e7e${KEY_WORDS}${VERIFIERS_WORD}`);
            // the module, enabled and as the fallback handler
            expect(body.split(params.safe4337ModuleAddress.slice(2).toLowerCase()).length - 1).toBe(2);
        });

        test('rejects a threshold above the number of owners', () => {
            expect(() => Verifier.createSafeInitializerCallData(publicKey, { ...params, threshold: 2 })).toThrow(RangeError);
            expect(() => Verifier.createSafeInitializerCallData(publicKey, { ...params, threshold: 0 })).toThrow(RangeError);
            const additionalOwners = ['0x6666666666666666666666666666666666666666'];
            expect(() =>
                Verifier.createSafeInitializerCallData(publicKey, { ...params, additionalOwners, threshold: 2 }),
            ).not.toThrow();
        });
    });

    describe('signatures', () => {
        test('createSignerSignaturePair is a contract signature of the owner', () => {
            expect(Verifier.createSignerSignaturePair(SIGNER_ADDRESS, reference.signature)).toEqual({
                signer: SIGNER_ADDRESS,
                signature: reference.signature,
                isContractSignature: true,
            });
            expect(() => Verifier.createSignerSignaturePair(SIGNER_ADDRESS, '0x1234')).toThrow(RangeError);
        });

        test('createDummySignerSignaturePair has the length of a signature and no zero byte', () => {
            const pair = Verifier.createDummySignerSignaturePair(SIGNER_ADDRESS);
            expect(pair.signer).toBe(SIGNER_ADDRESS);
            expect(pair.isContractSignature).toBe(true);
            expect(byteLength(pair.signature)).toBe(SIGNATURE_BYTES);
            expect(pair.signature.slice(2)).not.toMatch(/^(..)*00/);
        });

        test('a pair is encoded by the Safe account classes as a contract signature', () => {
            const encoded = SafeAccountV0_3_0.formatSignaturesToUseroperationSignature([
                Verifier.createSignerSignaturePair(SIGNER_ADDRESS, reference.signature),
            ]);
            // validAfter and validUntil (6 bytes each), the static part of the
            // signature (the owner, the offset 65 of the dynamic part, the
            // type 0), then the length of the signature and its bytes
            expect(encoded).toBe(
                '0x' +
                    '00'.repeat(12) +
                    SIGNER_ADDRESS.slice(2).toLowerCase().padStart(64, '0') +
                    (65).toString(16).padStart(64, '0') +
                    '00' +
                    SIGNATURE_BYTES.toString(16).padStart(64, '0') +
                    reference.signature.slice(2),
            );
        });
    });

    describe('fromExperimentalSafeLeanSphincs', () => {
        test('is a contract signer at the shared signer on init, at the signer proxy otherwise', () => {
            const init = fromExperimentalSafeLeanSphincs({ signer, isInit: true });
            expect(init.type).toBe('contract');
            expect(init.address).toBe(Verifier.DEFAULT_LEAN_SPHINCS_SHARED_SIGNER);
            expect(fromExperimentalSafeLeanSphincs({ signer, isInit: false }).address).toBe(SIGNER_ADDRESS);
        });

        test('honours the overrides of the contracts', () => {
            const leanSphincsSharedSigner = '0x7777777777777777777777777777777777777777';
            expect(fromExperimentalSafeLeanSphincs({ signer, isInit: true, leanSphincsSharedSigner }).address).toBe(
                leanSphincsSharedSigner,
            );
            const leanSphincsSignerFactory = '0x2222222222222222222222222222222222222222';
            expect(fromExperimentalSafeLeanSphincs({ signer, isInit: false, leanSphincsSignerFactory }).address).toBe(
                Verifier.createSignerAddress(publicKey, { leanSphincsSignerFactory }),
            );
        });

        test('signs a hash with the key', async () => {
            const external = fromExperimentalSafeLeanSphincs({ signer, isInit: true });
            expect(await external.signHash(reference.message)).toBe(reference.signature);
        });

        test('wraps a signer that lives elsewhere, and rejects a signature of another length', async () => {
            const remote = {
                publicKey,
                signHash: async (hash) => (hash === reference.message ? reference.signature : '0x1234'),
            };
            const external = fromExperimentalSafeLeanSphincs({ signer: remote, isInit: false });
            expect(external.address).toBe(SIGNER_ADDRESS);
            expect(await external.signHash(reference.message)).toBe(reference.signature);
            await expect(external.signHash(`0x${'00'.repeat(32)}`)).rejects.toThrow(RangeError);
        });
    });
});

describe('ExperimentalSafeLeanSphincsAccount', () => {
    const SIGNER_ADDRESS = '0xa83A19e19fBc59a9fE82e5dc86F214a7FC577F6a';
    const SHARED_SIGNER = Verifier.DEFAULT_LEAN_SPHINCS_SHARED_SIGNER;
    const publicKey = { publicSeed: reference.publicSeed, root: reference.root };
    const otherKey = { publicSeed: reference.root, root: reference.publicSeed };
    const ecdsaOwner = '0x6666666666666666666666666666666666666666';
    const webAuthnOwner = { x: 1n, y: 2n };
    const word = (address) => address.slice(2).toLowerCase().padStart(64, '0');
    const transfer = { to: '0x9999999999999999999999999999999999999999', value: 1n, data: '0x' };
    // gas and fees given: no node and no bundler are needed
    const offline = {
        callGasLimit: 100000n,
        verificationGasLimit: 500000n,
        preVerificationGas: 300000n,
        maxFeePerGas: 1000000000n,
        maxPriorityFeePerGas: 1000000000n,
    };

    test('is a SafeMultiChainSigAccountV2: Safe v1.5.0 on EntryPoint v0.9', () => {
        const account = Account.initializeNewAccount([publicKey]);
        expect(account).toBeInstanceOf(Account);
        expect(account).toBeInstanceOf(SafeMultiChainSigAccountV2);
        expect(account.entrypointAddress).toBe(SafeMultiChainSigAccountV2.DEFAULT_ENTRYPOINT_ADDRESS);
        expect(account.safe4337ModuleAddress).toBe(SafeMultiChainSigAccountV2.DEFAULT_SAFE_4337_MODULE_ADDRESS);
        expect(Account.DEFAULT_LEAN_SPHINCS_SHARED_SIGNER).toBe(SHARED_SIGNER);
    });

    describe('initializeNewAccount', () => {
        test('with a leanSPHINCS owner, the account is at the address of createAccountAddress', () => {
            const account = Account.initializeNewAccount([publicKey]);
            expect(account.accountAddress).toBe(Account.createAccountAddress([publicKey]));
            const [factory, factoryData] = Account.createFactoryAddressAndData([publicKey]);
            expect(factory).toBe('0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67');
            // the setup makes the shared signer the owner, and configures it with the key
            expect(factoryData.toLowerCase()).toContain(SHARED_SIGNER.slice(2).toLowerCase());
            expect(factoryData.toLowerCase()).toContain('364f6e7e');
        });

        test('the address is of the key, the nonce, the other owners and the threshold', () => {
            const addresses = new Set([
                Account.createAccountAddress([publicKey]),
                Account.createAccountAddress([otherKey]),
                Account.createAccountAddress([publicKey], { c2Nonce: 1n }),
                Account.createAccountAddress([publicKey, ecdsaOwner]),
                Account.createAccountAddress([publicKey, ecdsaOwner], { threshold: 2 }),
                // not the Safe of an ECDSA owner at the address of the shared signer
                Account.createAccountAddress([SHARED_SIGNER]),
            ]);
            expect(addresses.size).toBe(6);
        });

        test('without a leanSPHINCS owner, it is the account of SafeMultiChainSigAccountV2', () => {
            const account = Account.initializeNewAccount([ecdsaOwner]);
            expect(account).toBeInstanceOf(Account);
            expect(account.accountAddress).toBe(SafeMultiChainSigAccountV2.createAccountAddress([ecdsaOwner]));
            expect(Account.createAccountAddress([webAuthnOwner])).toBe(
                SafeMultiChainSigAccountV2.createAccountAddress([webAuthnOwner]),
            );
            expect(Account.createFactoryAddressAndData([ecdsaOwner])).toEqual(
                SafeMultiChainSigAccountV2.createFactoryAddressAndData([ecdsaOwner]),
            );
        });

        test('takes one leanSPHINCS owner, first, and no WebAuthn owner with it', () => {
            expect(() => Account.initializeNewAccount([publicKey, otherKey])).toThrow(/Only one post-quantum signer/);
            expect(() => Account.initializeNewAccount([ecdsaOwner, publicKey])).toThrow(/has to be the first owner/);
            expect(() => Account.initializeNewAccount([publicKey, webAuthnOwner])).toThrow(/WebAuthn owner/);
            expect(() => Account.initializeNewAccount([publicKey], { threshold: 2 })).toThrow(RangeError);
        });

        test('honours the overrides of the signer contracts', () => {
            const experimentalLeanSphincsOverrides = { leanSphincsSharedSigner: '0x7777777777777777777777777777777777777777' };
            const account = Account.initializeNewAccount([publicKey], { experimentalLeanSphincsOverrides });
            expect(account.accountAddress).not.toBe(Account.createAccountAddress([publicKey]));
            expect(account.accountAddress).toBe(Account.createAccountAddress([publicKey], { experimentalLeanSphincsOverrides }));
        });
    });

    describe('createUserOperation', () => {
        test('the first operation of an account initialized with a key replaces the shared signer', async () => {
            const account = Account.initializeNewAccount([publicKey]);
            const userOperation = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 0n });

            expect(userOperation.sender).toBe(account.accountAddress);
            expect(userOperation.factory).toBe('0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67');
            const callData = userOperation.callData.toLowerCase();
            // createSigner for the key, then swapOwner from the shared signer to the signer proxy
            expect(callData).toContain(Verifier.createDeploySignerMetaTransaction(publicKey).data.slice(2));
            expect(callData).toContain(`e318b52b${word(Verifier.SENTINEL_OWNERS)}${word(SHARED_SIGNER)}${word(SIGNER_ADDRESS)}`);
            expect(callData).toContain(transfer.to.slice(2));
        });

        test('by default the gas is estimated for one leanSPHINCS signature', async () => {
            // of an owner of no Safe, as the dummy ECDSA signature of the other account classes
            const DUMMY_OWNER = '0xfD90FAd33ee8b58f32c00aceEad1358e4AFC23f9';
            expect(Account.DUMMY_SIGNER_SIGNATURE_PAIR).toEqual(Verifier.createDummySignerSignaturePair(DUMMY_OWNER));
            for (const account of [Account.initializeNewAccount([publicKey]), new Account('0x4444444444444444444444444444444444444444')]) {
                for (const nonce of [0n, 7n]) {
                    const { signature } = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce });
                    // the merkle depth, validAfter and validUntil; the static part; the length; the signature
                    expect(byteLength(signature)).toBe(13 + 65 + 32 + SIGNATURE_BYTES);
                    expect(signature.slice(2 + 26, 2 + 26 + 64)).toBe(word(DUMMY_OWNER));
                }
            }
        });

        test('an estimated verificationGasLimit makes room for the verification of that signature', async () => {
            const estimation = { preVerificationGas: '0x30000', verificationGasLimit: '0x20000', callGasLimit: '0x10000' };
            const bundler = { request: async ({ method }) => (method === 'eth_estimateUserOperationGas' ? estimation : null) };
            const fees = { nonce: 3n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n };
            const account = new Account('0x4444444444444444444444444444444444444444');
            const base = new SafeMultiChainSigAccountV2('0x4444444444444444444444444444444444444444');
            const allowance = Account.DUMMY_SIGNATURE_VERIFICATION_GAS_ALLOWANCE;
            expect(allowance).toBe(60000n);

            // what the base class makes of the estimation for one dummy signer, plus the allowance
            const reference = await base.createUserOperation([transfer], undefined, bundler, fees);
            const byDefault = await account.createUserOperation([transfer], undefined, bundler, fees);
            expect(byDefault.verificationGasLimit).toBe(reference.verificationGasLimit + allowance);
            expect(byDefault.preVerificationGas).toBe(reference.preVerificationGas);
            expect(byDefault.callGasLimit).toBe(reference.callGasLimit);
            expect((await account.estimateUserOperationGas({ ...byDefault, signature: '0x' }, bundler))[1]).toBe(
                reference.verificationGasLimit + allowance,
            );

            // not when the signers are given: their signatures are of owners, and part of the estimation
            const expected = await account.createUserOperation([transfer], undefined, bundler, { ...fees, expectedSigners: [publicKey] });
            expect(expected.verificationGasLimit).toBe(reference.verificationGasLimit);
            // and not on a verificationGasLimit that is given
            const given = await account.createUserOperation([transfer], undefined, bundler, { ...fees, verificationGasLimit: 123n });
            expect(given.verificationGasLimit).toBe(123n);
        });

        test('later operations carry no setup', async () => {
            const account = Account.initializeNewAccount([publicKey]);
            const userOperation = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 1n });
            expect(userOperation.factory).toBeNull();
            expect(userOperation.callData.toLowerCase()).not.toContain('e318b52b');
        });

        test('expectedSigners and dummySignerSignaturePairs take a key, for the owner that stands for it', async () => {
            const account = new Account('0x4444444444444444444444444444444444444444');

            const expected = await account.createUserOperation([transfer], undefined, undefined, {
                ...offline,
                nonce: 5n,
                expectedSigners: [publicKey],
            });
            expect(byteLength(expected.signature)).toBe(13 + 65 + 32 + SIGNATURE_BYTES);
            expect(expected.signature.slice(2 + 26, 2 + 26 + 64)).toBe(word(SIGNER_ADDRESS));

            const dummy = await account.createUserOperation([transfer], undefined, undefined, {
                ...offline,
                nonce: 5n,
                dummySignerSignaturePairs: [{ signer: publicKey, signature: reference.signature }],
            });
            expect(dummy.signature).toBe(
                account.formatUserOperationSignature([{ signer: publicKey, signature: reference.signature }], {
                    isInit: false,
                    // the validity window of a dummy signature
                    validAfter: 0xffffffffffffn,
                    validUntil: 0xffffffffffffn,
                }),
            );
        });

        test('mixes a leanSPHINCS key and an ECDSA owner in expectedSigners', async () => {
            const account = new Account('0x4444444444444444444444444444444444444444');
            const { signature } = await account.createUserOperation([transfer], undefined, undefined, {
                ...offline,
                nonce: 5n,
                expectedSigners: [publicKey, ecdsaOwner],
            });
            expect(byteLength(signature)).toBe(13 + 2 * 65 + 32 + SIGNATURE_BYTES);
        });

        test('needs a node, or the nonce, to know whether the operation is the first', async () => {
            const account = Account.initializeNewAccount([publicKey]);
            await expect(account.createUserOperation([transfer], undefined, undefined, offline)).rejects.toThrow(RangeError);
        });

        test('with the signers of SafeMultiChainSigAccountV2 it is its operation', async () => {
            const overrides = { ...offline, nonce: 0n, expectedSigners: [ecdsaOwner] };
            const account = Account.initializeNewAccount([ecdsaOwner]);
            const base = SafeMultiChainSigAccountV2.initializeNewAccount([ecdsaOwner]);
            expect(await account.createUserOperation([transfer], undefined, undefined, overrides)).toEqual(
                await base.createUserOperation([transfer], undefined, undefined, overrides),
            );
        });
    });

    describe('signatures', () => {
        test('a pair of a key is a contract signature of the shared signer on init, of the signer proxy otherwise', () => {
            const pair = { signer: publicKey, signature: reference.signature };
            for (const [isInit, owner] of [[true, SHARED_SIGNER], [false, SIGNER_ADDRESS]]) {
                expect(Account.formatSignaturesToUseroperationSignature([pair], { isInit })).toBe(
                    SafeMultiChainSigAccountV2.formatSignaturesToUseroperationSignature([
                        { signer: owner, signature: reference.signature, isContractSignature: true },
                    ]),
                );
            }
        });

        test('isInit has to be given with a key, and the signature has to be one', () => {
            const pair = { signer: publicKey, signature: reference.signature };
            expect(() => Account.formatSignaturesToUseroperationSignature([pair])).toThrow(/isInit/);
            expect(() =>
                Account.formatSignaturesToUseroperationSignature([{ signer: publicKey, signature: '0x1234' }], { isInit: true }),
            ).toThrow(RangeError);
        });

        test('pairs of other signers are left to the Safe account classes', () => {
            const pairs = [{ signer: ecdsaOwner, signature: `0x${'11'.repeat(65)}` }];
            expect(Account.formatSignaturesToUseroperationSignature(pairs)).toBe(
                SafeMultiChainSigAccountV2.formatSignaturesToUseroperationSignature(pairs),
            );
        });

        test('getSignerLowerCaseAddress resolves a key to the owner that stands for it', () => {
            expect(Account.getSignerLowerCaseAddress(publicKey)).toBe(SIGNER_ADDRESS.toLowerCase());
            expect(Account.getSignerLowerCaseAddress(publicKey, { isInit: true })).toBe(SHARED_SIGNER.toLowerCase());
            expect(Account.getSignerLowerCaseAddress(ecdsaOwner)).toBe(ecdsaOwner);
        });

        test('createDummySignerSignaturePairForExpectedSigners keeps the order of the signers', () => {
            const pairs = Account.createDummySignerSignaturePairForExpectedSigners([ecdsaOwner, publicKey], { isInit: false });
            expect(pairs).toHaveLength(2);
            expect(byteLength(pairs[0].signature)).toBe(65);
            expect(pairs[1]).toEqual(Verifier.createDummySignerSignaturePair(SIGNER_ADDRESS));
            expect(() => Account.createDummySignerSignaturePairForExpectedSigners([publicKey])).toThrow(/isInit/);
        });

        test('signUserOperation signs with a leanSPHINCS signer, for the owner that the operation tells', async () => {
            const chainId = 11155111n;
            const account = Account.initializeNewAccount([publicKey]);
            const head = 2 + 2 * (13 + 65 + 32);
            for (const [nonce, owner] of [[0n, SHARED_SIGNER], [1n, SIGNER_ADDRESS]]) {
                const userOperation = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce });
                const signature = account.signUserOperation(userOperation, [signer], chainId);

                expect(byteLength(signature)).toBe(13 + 65 + 32 + SIGNATURE_BYTES);
                expect(signature.slice(2 + 26, 2 + 26 + 64)).toBe(word(owner));
                const hash = account.getUserOperationEip712Hash(userOperation, chainId);
                expect(Signer.verifyHash(publicKey, hash, `0x${signature.slice(head)}`)).toBe(true);
                // the same signature as through the adapter and the ExternalSigner path
                const external = fromExperimentalSafeLeanSphincs({ signer, isInit: nonce === 0n });
                expect(signature).toBe(await account.signUserOperationWithSigners(userOperation, [external], chainId));
                // which takes the signer as it is, too
                expect(signature).toBe(await account.signUserOperationWithSigners(userOperation, [signer], chainId));
            }
        });

        test('signUserOperation honours the validity window and an explicit isInit', async () => {
            const chainId = 11155111n;
            const account = Account.initializeNewAccount([publicKey]);
            const userOperation = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 1n });
            const options = { validAfter: 100n, validUntil: 200n };
            const signature = account.signUserOperation(userOperation, [signer], chainId, options);
            const hash = account.getUserOperationEip712Hash(userOperation, chainId, options);
            expect(Signer.verifyHash(publicKey, hash, `0x${signature.slice(-2 * SIGNATURE_BYTES)}`)).toBe(true);
            expect(signature.slice(4, 28)).toBe('000000000064' + '0000000000c8');

            const forced = account.signUserOperation(userOperation, [signer], chainId, { isInit: true });
            expect(forced.slice(2 + 26, 2 + 26 + 64)).toBe(word(SHARED_SIGNER));
        });

        test('signUserOperation takes the private key of an ECDSA co-owner with a leanSPHINCS signer', async () => {
            const chainId = 11155111n;
            const privateKey = `0x${'12'.repeat(32)}`;
            const account = new Account('0x4444444444444444444444444444444444444444');
            const userOperation = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 5n });

            const both = account.signUserOperation(userOperation, [signer, privateKey], chainId);
            expect(byteLength(both)).toBe(13 + 2 * 65 + 32 + SIGNATURE_BYTES);
            // private keys alone: the signature of SafeMultiChainSigAccountV2
            expect(account.signUserOperation(userOperation, [privateKey], chainId)).toBe(
                new SafeMultiChainSigAccountV2(account.accountAddress).signUserOperation(userOperation, [privateKey], chainId),
            );
        });

        test('signUserOperation rejects what is not a signer, and a signer that signs asynchronously', async () => {
            const account = new Account('0x4444444444444444444444444444444444444444');
            const userOperation = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 5n });
            expect(() => account.signUserOperation(userOperation, [publicKey], 1n)).toThrow(TypeError);
            expect(() => account.signUserOperation(userOperation, [], 1n)).toThrow(RangeError);
            const remote = { publicKey, signHash: async () => reference.signature };
            expect(() => account.signUserOperation(userOperation, [remote], 1n)).toThrow(/signUserOperationWithSigners/);
            // the asynchronous path takes it
            const signature = await account.signUserOperationWithSigners(userOperation, [remote], 1n);
            expect(`0x${signature.slice(-2 * SIGNATURE_BYTES)}`).toBe(reference.signature);
        });

        test('signs a user operation, for the hash that the Safe verifies', async () => {
            const chainId = 11155111n;
            const account = Account.initializeNewAccount([publicKey]);
            const userOperation = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 0n });
            const external = fromExperimentalSafeLeanSphincs({ signer, isInit: userOperation.nonce === 0n });
            const signature = await account.signUserOperationWithSigners(userOperation, [external], chainId);

            // the merkle depth, validAfter and validUntil; the static part; the length: then the signature
            const head = 2 + 2 * (13 + 65 + 32);
            expect(byteLength(signature)).toBe(13 + 65 + 32 + SIGNATURE_BYTES);
            expect(signature.slice(2 + 26, 2 + 26 + 64)).toBe(word(SHARED_SIGNER));
            const hash = account.getUserOperationEip712Hash(userOperation, chainId);
            expect(Signer.verifyHash(publicKey, hash, `0x${signature.slice(head)}`)).toBe(true);
        });
    });

    describe('multi-operation (Merkle) signatures', () => {
        const chainId = 11155111n;
        const format = (...args) => Account.formatSignaturesToUseroperationsSignatures(...args);
        const baseFormat = (...args) => SafeMultiChainSigAccountV2.formatSignaturesToUseroperationsSignatures(...args);
        const contractPair = (owner, signature) => ({ signer: owner, signature, isContractSignature: true });

        // the operation that deploys the Safe, and a later one
        async function operations() {
            const account = Account.initializeNewAccount([publicKey]);
            const first = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 0n });
            const later = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 1n });
            return [
                { userOperation: first, chainId },
                { userOperation: later, chainId: 10n },
            ];
        }

        test('a key signs for the shared signer in an operation that deploys, for its signer proxy in the others', async () => {
            const ops = await operations();
            const pairs = [{ signer: publicKey, signature: reference.signature }];
            const signatures = format(ops, pairs);

            expect(signatures).toHaveLength(2);
            expect(signatures[0]).toBe(baseFormat(ops, [contractPair(SHARED_SIGNER, reference.signature)])[0]);
            expect(signatures[1]).toBe(baseFormat(ops, [contractPair(SIGNER_ADDRESS, reference.signature)])[1]);
            // the pairs of the caller are left as they are
            expect(pairs).toEqual([{ signer: publicKey, signature: reference.signature }]);
        });

        test('isInit of an operation, when it is set, decides', async () => {
            const ops = await operations();
            const pairs = [{ signer: publicKey, signature: reference.signature }];
            const forced = ops.map((op) => ({ ...op, webAuthnSignatureOverrides: { isInit: false } }));
            expect(format(forced, pairs)).toEqual(baseFormat(ops, [contractPair(SIGNER_ADDRESS, reference.signature)]));
        });

        test('the overrides of the signer contracts are of each operation', async () => {
            const ops = await operations();
            const leanSphincsSharedSigner = '0x7777777777777777777777777777777777777777';
            const withOverrides = [{ ...ops[0], experimentalLeanSphincsOverrides: { leanSphincsSharedSigner } }, ops[1]];
            const signatures = format(withOverrides, [{ signer: publicKey, signature: reference.signature }]);
            expect(signatures[0]).toBe(baseFormat(ops, [contractPair(leanSphincsSharedSigner, reference.signature)])[0]);
            expect(signatures[1]).toBe(baseFormat(ops, [contractPair(SIGNER_ADDRESS, reference.signature)])[1]);
        });

        test('mixes a key and an ECDSA owner', async () => {
            const ops = await operations();
            const ecdsaPair = { signer: ecdsaOwner, signature: `0x${'11'.repeat(65)}` };
            const signatures = format(ops, [{ signer: publicKey, signature: reference.signature }, ecdsaPair]);
            expect(signatures[0]).toBe(baseFormat(ops, [contractPair(SHARED_SIGNER, reference.signature), { ...ecdsaPair }])[0]);
            expect(signatures[1]).toBe(baseFormat(ops, [contractPair(SIGNER_ADDRESS, reference.signature), { ...ecdsaPair }])[1]);
        });

        test('a single operation is signed as one, and no key leaves it to the Safe account classes', async () => {
            const [first] = await operations();
            expect(format([first], [{ signer: publicKey, signature: reference.signature }])).toEqual(
                baseFormat([first], [contractPair(SHARED_SIGNER, reference.signature)]),
            );
            const ops = await operations();
            const ecdsaPairs = () => [{ signer: ecdsaOwner, signature: `0x${'11'.repeat(65)}` }];
            expect(format(ops, ecdsaPairs())).toEqual(baseFormat(ops, ecdsaPairs()));
            expect(() => format([], [{ signer: publicKey, signature: reference.signature }])).toThrow(RangeError);
        });

        test('signUserOperations signs the Merkle root once, for the owner of each operation', async () => {
            const ops = await operations();
            const account = Account.initializeNewAccount([publicKey]);
            const signatures = account.signUserOperations(ops, [signer]);
            const root = Account.getMultiChainSingleSignatureUserOperationsEip712Hash(ops);

            expect(signatures).toEqual(format(ops, [{ signer: publicKey, signature: signer.signHash(root) }]));
            expect(signatures[0]).toContain(word(SHARED_SIGNER));
            expect(signatures[1]).toContain(word(SIGNER_ADDRESS));
            // one operation is signed as one
            expect(account.signUserOperations([ops[0]], [signer])).toEqual([
                account.signUserOperation(ops[0].userOperation, [signer], ops[0].chainId),
            ]);
        });

        test('signUserOperationsWithSigners takes a leanSPHINCS signer, for operations of one kind', async () => {
            const [first, later] = await operations();
            const account = Account.initializeNewAccount([publicKey]);
            const laterOps = [later, { ...later, chainId: 8453n }];
            expect(await account.signUserOperationsWithSigners(laterOps, [signer])).toEqual(
                account.signUserOperations(laterOps, [signer]),
            );
            // an ExternalSigner signs for one owner: a mix is for signUserOperations
            await expect(account.signUserOperationsWithSigners([first, later], [signer])).rejects.toThrow(/signUserOperations/);
        });

        test('one signature of the Merkle root is the signature of every operation', async () => {
            const ops = await operations();
            const root = Account.getMultiChainSingleSignatureUserOperationsEip712Hash(ops);
            const signature = signer.signHash(root);
            const signatures = format(ops, [{ signer: publicKey, signature }]);

            for (const formatted of signatures) {
                // the merkle depth 1, the validity window, the root and one sibling, then the Safe signature
                expect(formatted.slice(2, 4)).toBe('01');
                expect(byteLength(formatted)).toBe(13 + 2 * 32 + 65 + 32 + SIGNATURE_BYTES);
                expect(`0x${formatted.slice(-2 * SIGNATURE_BYTES)}`).toBe(signature);
            }
            expect(Signer.verifyHash(publicKey, root, signature)).toBe(true);
        });
    });

    describe('owners', () => {
        const account = new Account('0x4444444444444444444444444444444444444444');

        test('adding a key creates its signer proxy, then adds the proxy as an owner', async () => {
            const transactions = await account.createAddOwnerWithThresholdMetaTransactions(publicKey, 2);
            expect(transactions[0]).toEqual(Verifier.createDeploySignerMetaTransaction(publicKey));
            expect(transactions.slice(1)).toEqual(await account.createAddOwnerWithThresholdMetaTransactions(SIGNER_ADDRESS, 2));
            // other owners are left to the Safe account classes
            expect(await account.createAddOwnerWithThresholdMetaTransactions(ecdsaOwner, 1)).toHaveLength(1);
        });

        test('swapping keys creates the signer proxy of the new one, and swaps the proxies', async () => {
            const prevOwner = Verifier.SENTINEL_OWNERS;
            const transactions = await account.createSwapOwnerMetaTransactions(undefined, otherKey, publicKey, { prevOwner });
            expect(transactions[0]).toEqual(Verifier.createDeploySignerMetaTransaction(otherKey));
            expect(transactions.slice(1)).toEqual(
                await account.createSwapOwnerMetaTransactions(undefined, Verifier.createSignerAddress(otherKey), SIGNER_ADDRESS, {
                    prevOwner,
                }),
            );
        });

        test('removing a key removes its signer proxy', async () => {
            const prevOwner = Verifier.SENTINEL_OWNERS;
            expect(await account.createRemoveOwnerMetaTransaction(undefined, publicKey, 1, { prevOwner })).toEqual(
                await account.createRemoveOwnerMetaTransaction(undefined, SIGNER_ADDRESS, 1, { prevOwner }),
            );
        });
    });
});
