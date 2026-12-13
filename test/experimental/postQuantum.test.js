// Unit tests for the experimental post-quantum support beyond the Safe
// leanSPHINCS signers: the simple accounts owned with leanSPHINCS and Falcon
// keys, and the Falcon and WebAuthn ML-DSA owners of a Safe. Offline; no
// network. That the contracts accept what is built here is for the
// integration tests (test/integration/e2e/experimental-post-quantum).

const { AbiCoder, getCreate2Address, keccak256, solidityPacked, id } = require('ethers');
const ak = require('../../dist/index.cjs');

const {
    ExperimentalSafeFalconVerifier: Falcon,
    ExperimentalSafeLeanSphincsAccount: SafeAccount,
    ExperimentalSafeLeanSphincsVerifier: LeanSphincs,
    ExperimentalSafeWebAuthnMlDsaVerifier: MlDsa,
    ExperimentalSimpleFalconAccount: SimpleFalcon,
    ExperimentalSimpleLeanSphincsAccount: SimpleLeanSphincs,
    fromExperimentalSafeFalcon,
    fromExperimentalSafeWebAuthnMlDsa,
    createUserOperationHash,
    ENTRYPOINT_V9,
} = ak;

const coder = AbiCoder.defaultAbiCoder();
const byteLength = (hex) => (hex.length - 2) / 2;
const hexOf = (byte, length) => `0x${byte.repeat(length)}`;

const leanSphincsKey = { publicSeed: hexOf('11', 18), root: hexOf('22', 18) };
const falconKey = { falconPublicKey: hexOf('0a', 1024) };
const otherFalconKey = { falconPublicKey: hexOf('0b', 1024) };
const mlDsaKey = { expandedPublicKey: hexOf('0c', 22400) };
const ecdsaOwner = '0x1111111111111111111111111111111111111111';

// signers that sign nothing real: what the SDK does around a signature is what is tested
const falconSigner = (publicKey = falconKey) => {
    const signer = { publicKey, messages: [], signMessage: (message) => (signer.messages.push(message), hexOf('5a', 1064)) };
    return signer;
};
const assertion = {
    authenticatorData: hexOf('05', 37),
    clientDataFields: '"origin":"https://example.com","crossOrigin":false',
    signature: hexOf('5b', 2420),
};
const mlDsaSigner = () => {
    const signer = { publicKey: mlDsaKey, challenges: [], signChallenge: (challenge) => (signer.challenges.push(challenge), assertion) };
    return signer;
};

const transfer = { to: '0x2222222222222222222222222222222222222222', value: 1n, data: '0x' };
const offline = { preVerificationGas: 1n, verificationGasLimit: 2n, callGasLimit: 3n, maxFeePerGas: 4n, maxPriorityFeePerGas: 5n };

describe('experimental simple accounts', () => {
    const cases = [
        {
            name: 'leanSPHINCS',
            Account: SimpleLeanSphincs,
            publicKey: leanSphincsKey,
            initialize: `0xae0a8817${coder.encode(['bytes18', 'bytes18'], [leanSphincsKey.publicSeed, leanSphincsKey.root]).slice(2)}`,
            factoryData: (salt) =>
                `0xbc0f1fae${coder.encode(['bytes18', 'bytes18', 'uint256'], [leanSphincsKey.publicSeed, leanSphincsKey.root, salt]).slice(2)}`,
            signatureLength: 5646,
        },
        {
            name: 'Falcon',
            Account: SimpleFalcon,
            publicKey: falconKey,
            initialize: `0x9498bd71${keccak256(falconKey.falconPublicKey).slice(2)}`,
            factoryData: (salt) => `0xd7eb8e81${coder.encode(['bytes32', 'uint256'], [keccak256(falconKey.falconPublicKey), salt]).slice(2)}`,
            signatureLength: 2088,
        },
    ];

    describe.each(cases)('$name', ({ Account, publicKey, initialize, factoryData, signatureLength }) => {
        const proxyAddress = (salt) =>
            getCreate2Address(
                Account.DEFAULT_FACTORY_ADDRESS,
                coder.encode(['uint256'], [salt]),
                keccak256(
                    solidityPacked(
                        ['bytes', 'bytes'],
                        [
                            Account.DEFAULT_PROXY_CREATION_CODE,
                            coder.encode(['address', 'bytes'], [Account.DEFAULT_ACCOUNT_IMPLEMENTATION_ADDRESS, initialize]),
                        ],
                    ),
                ),
            );

        test('the address of an account is the CREATE2 address of its proxy', () => {
            expect(Account.createAccountAddress(publicKey)).toBe(proxyAddress(0n));
            expect(Account.createAccountAddress(publicKey, { salt: 7n })).toBe(proxyAddress(7n));
            expect(Account.createAccountAddress(publicKey, { salt: 7n })).not.toBe(proxyAddress(0n));
            expect(() => Account.createAccountAddress(publicKey, { salt: -1n })).toThrow(RangeError);
        });

        test('the factory call creates the account of the key', () => {
            expect(Account.createFactoryAddressAndData(publicKey)).toEqual([Account.DEFAULT_FACTORY_ADDRESS, factoryData(0n)]);
            expect(Account.createFactoryAddressAndData(publicKey, { salt: 7n, factoryAddress: ecdsaOwner })).toEqual([
                ecdsaOwner,
                factoryData(7n),
            ]);
        });

        test('the first user operation of a new account carries its factory call, the next ones do not', async () => {
            const account = Account.initializeNewAccount(publicKey);
            expect(account.accountAddress).toBe(proxyAddress(0n));
            expect(account.entrypointAddress).toBe(ENTRYPOINT_V9);

            const first = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 0n });
            expect(first.factory).toBe(Account.DEFAULT_FACTORY_ADDRESS);
            expect(first.factoryData).toBe(factoryData(0n));
            expect(first.sender).toBe(account.accountAddress);
            expect(first.eip7702Auth).toBeNull();
            expect(first).toMatchObject({ ...offline, nonce: 0n });

            const second = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 1n });
            expect(second.factory).toBeNull();
            // an account attached by its address has no factory call to carry
            const attached = await new Account(account.accountAddress).createUserOperation([transfer], undefined, undefined, {
                ...offline,
                nonce: 0n,
            });
            expect(attached.factory).toBeNull();
        });

        test('a user operation calls execute, or executeBatch, and has a dummy signature of the size of a real one', async () => {
            const account = new Account(ecdsaOwner);
            const one = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 1n });
            expect(one.callData).toBe(Account.createAccountCallDataSingleTransaction(transfer));
            expect(one.callData.slice(0, 10)).toBe('0xb61d27f6');
            expect(byteLength(one.signature)).toBe(signatureLength);
            expect(one.signature).toBe(Account.DUMMY_SIGNATURE);
            expect(Account.SIGNATURE_LENGTH).toBe(signatureLength);

            const two = await account.createUserOperation([transfer, transfer], undefined, undefined, { ...offline, nonce: 1n });
            expect(two.callData).toBe(Account.createAccountCallDataBatchTransactions([transfer, transfer]));
            expect(two.callData.slice(0, 10)).toBe('0x34fcd5be');
        });

        test('needs a bundler to estimate gas, and a node for the nonce', async () => {
            const account = new Account(ecdsaOwner);
            await expect(account.createUserOperation([transfer], undefined, undefined, { nonce: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n })).rejects.toThrow(/bundlerRpc/);
            await expect(account.createUserOperation([transfer], undefined, undefined, offline)).rejects.toThrow(/providerRpc/);
            await expect(account.createUserOperation([], undefined, undefined, { ...offline, nonce: 1n })).rejects.toThrow(RangeError);
        });

        test('estimates gas with the dummy signature, and adds its allowance to the verification gas', async () => {
            const account = new Account(ecdsaOwner);
            const requests = [];
            const bundler = {
                request: async (request) => {
                    requests.push(request);
                    return { preVerificationGas: '0x64', verificationGasLimit: '0xc8', callGasLimit: '0x12c' };
                },
            };
            const userOperation = await account.createUserOperation([transfer], undefined, bundler, {
                nonce: 1n,
                maxFeePerGas: 4n,
                maxPriorityFeePerGas: 5n,
                verificationGasLimitPercentageMultiplier: 100,
            });
            expect(requests).toHaveLength(1);
            expect(requests[0].method).toBe('eth_estimateUserOperationGas');
            expect(requests[0].params[0].signature).toBe(Account.DUMMY_SIGNATURE);
            expect(userOperation.preVerificationGas).toBe(100n);
            expect(userOperation.callGasLimit).toBe(300n);
            // (200 + the allowance), doubled by the multiplier
            expect(userOperation.verificationGasLimit).toBe(2n * (200n + Account.DUMMY_SIGNATURE_VERIFICATION_GAS_ALLOWANCE));
            expect([userOperation.maxFeePerGas, userOperation.maxPriorityFeePerGas]).toEqual([4n, 5n]);

            // a dummy signature of the caller's is the caller's to make room for
            const [, verificationGasLimit] = await account.estimateUserOperationGas(userOperation, bundler, { dummySignature: '0x1234' });
            expect(verificationGasLimit).toBe(200n);
        });

        test('the administration of the account is a call to itself', () => {
            const account = new Account(ecdsaOwner);
            const withdraw = account.createWithdrawDepositMetaTransaction(transfer.to, 9n);
            expect(withdraw).toEqual({
                to: ecdsaOwner,
                value: 0n,
                data: `0x4d44560d${coder.encode(['address', 'uint256'], [transfer.to, 9n]).slice(2)}`,
            });
            expect(account.createSetPublicKeyMetaTransaction(publicKey).to).toBe(ecdsaOwner);
        });
    });

    test('leanSPHINCS: a signer signs the user operation hash with the tag of the simple accounts', async () => {
        const account = new SimpleLeanSphincs(ecdsaOwner);
        const userOperation = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 1n });
        const hash = createUserOperationHash(userOperation, ENTRYPOINT_V9, 5n);
        expect(account.getUserOperationHash(userOperation, 5n)).toBe(hash);
        expect(SimpleLeanSphincs.MESSAGE_DOMAIN).toBe(id('LeanSphincsSimpleAccount').slice(0, 10));

        const calls = [];
        const signer = { signHash: (...args) => (calls.push(args), hexOf('5a', 5646)) };
        expect(account.signUserOperation(userOperation, signer, 5n)).toBe(hexOf('5a', 5646));
        expect(calls).toEqual([[hash, '0x30f30e1b']]);

        expect(() => account.signUserOperation(userOperation, { signHash: () => '0x1234' }, 5n)).toThrow(RangeError);
        const remote = { signHash: async () => hexOf('5a', 5646) };
        expect(() => account.signUserOperation(userOperation, remote, 5n)).toThrow(/signUserOperationWithSigner/);
        expect(await account.signUserOperationWithSigner(userOperation, remote, 5n)).toBe(hexOf('5a', 5646));

        expect(account.createSetPublicKeyMetaTransaction(leanSphincsKey).data).toBe(
            `0xb3fc0c57${coder.encode(['bytes18', 'bytes18'], [leanSphincsKey.publicSeed, leanSphincsKey.root]).slice(2)}`,
        );
        expect(() => SimpleLeanSphincs.createAccountAddress({ publicSeed: '0x1234', root: leanSphincsKey.root })).toThrow(RangeError);
    });

    test('Falcon: a signer signs the tagged user operation hash, and the signature carries its public key', async () => {
        const account = new SimpleFalcon(ecdsaOwner);
        const userOperation = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 1n });
        const hash = createUserOperationHash(userOperation, ENTRYPOINT_V9, 5n);
        expect(SimpleFalcon.MESSAGE_DOMAIN).toBe(id('FalconSimpleAccount'));
        expect(account.getUserOperationMessageToSign(userOperation, 5n)).toBe(`${id('FalconSimpleAccount')}${hash.slice(2)}`);

        const signer = falconSigner();
        const signature = account.signUserOperation(userOperation, signer, 5n);
        expect(signer.messages).toEqual([`${id('FalconSimpleAccount')}${hash.slice(2)}`]);
        expect(signature).toBe(`${hexOf('5a', 1064)}${falconKey.falconPublicKey.slice(2)}`);
        expect(byteLength(signature)).toBe(2088);

        expect(() => account.signUserOperation(userOperation, { ...signer, signMessage: () => '0x1234' }, 5n)).toThrow(RangeError);
        const remote = { publicKey: falconKey, signMessage: async () => hexOf('5a', 1064) };
        expect(() => account.signUserOperation(userOperation, remote, 5n)).toThrow(/signUserOperationWithSigner/);
        expect(await account.signUserOperationWithSigner(userOperation, remote, 5n)).toBe(signature);

        expect(account.createSetPublicKeyMetaTransaction(otherFalconKey).data).toBe(
            `0x1371cd1d${keccak256(otherFalconKey.falconPublicKey).slice(2)}`,
        );
        expect(() => SimpleFalcon.createAccountAddress({ falconPublicKey: '0x1234' })).toThrow(RangeError);
        expect(() => SimpleFalcon.createAccountAddress({ falconPublicKey: 'not hex' })).toThrow(TypeError);
    });
});

describe('ExperimentalSafeFalconVerifier', () => {
    const keyHash = keccak256(falconKey.falconPublicKey);

    test('the signer of a key is the CREATE2 proxy of its hash and its verifier', () => {
        const expected = (verifier) =>
            getCreate2Address(
                Falcon.DEFAULT_FALCON_SIGNER_FACTORY,
                `0x${'00'.repeat(32)}`,
                keccak256(
                    solidityPacked(
                        ['bytes', 'bytes'],
                        [
                            Falcon.DEFAULT_FALCON_SIGNER_PROXY_CREATION_CODE,
                            coder.encode(['address', 'bytes32', 'address'], [Falcon.DEFAULT_FALCON_SIGNER_SINGLETON, keyHash, verifier]),
                        ],
                    ),
                ),
            );
        expect(Falcon.createSignerAddress(falconKey)).toBe(expected(Falcon.DEFAULT_FALCON_VERIFIER));
        expect(Falcon.createSignerAddress(falconKey, { falconVerifier: ecdsaOwner })).toBe(expected(ecdsaOwner));
        expect(Falcon.createSignerAddress(otherFalconKey)).not.toBe(Falcon.createSignerAddress(falconKey));
    });

    test('creates and configures signers with the hash of the key', () => {
        const args = coder.encode(['bytes32', 'address'], [keyHash, Falcon.DEFAULT_FALCON_VERIFIER]).slice(2);
        expect(Falcon.createDeploySignerMetaTransaction(falconKey)).toEqual({
            to: Falcon.DEFAULT_FALCON_SIGNER_FACTORY,
            value: 0n,
            data: `0x98e5f133${args}`,
        });
        expect(Falcon.createConfigureSharedSignerMetaTransaction(falconKey)).toEqual({
            to: Falcon.DEFAULT_FALCON_SHARED_SIGNER,
            value: 0n,
            data: `0xa7808550${args}`,
            operation: 1,
        });
        const [deploy, swap] = Falcon.createReplaceSharedSignerMetaTransactions(ecdsaOwner, falconKey);
        expect(deploy).toEqual(Falcon.createDeploySignerMetaTransaction(falconKey));
        expect(swap).toEqual({
            to: ecdsaOwner,
            value: 0n,
            data: `0xe318b52b${coder
                .encode(
                    ['address', 'address', 'address'],
                    ['0x0000000000000000000000000000000000000001', Falcon.DEFAULT_FALCON_SHARED_SIGNER, Falcon.createSignerAddress(falconKey)],
                )
                .slice(2)}`,
        });
    });

    test('signs the tagged hash, and gives the signature with the public key', async () => {
        const hash = keccak256('0x1234');
        expect(Falcon.MESSAGE_DOMAIN).toBe(id('SafeFalconSigner'));
        expect(Falcon.createMessageToSign(hash)).toBe(`${id('SafeFalconSigner')}${hash.slice(2)}`);
        expect(() => Falcon.createMessageToSign('0x1234')).toThrow(RangeError);

        const signer = falconSigner();
        const signature = Falcon.signHash(signer, hash);
        expect(signer.messages).toEqual([Falcon.createMessageToSign(hash)]);
        expect(signature).toBe(`${hexOf('5a', 1064)}${falconKey.falconPublicKey.slice(2)}`);

        const pair = Falcon.createSignerSignaturePair(ecdsaOwner, signature);
        expect(pair).toEqual({ signer: ecdsaOwner, signature, isContractSignature: true });
        expect(() => Falcon.createSignerSignaturePair(ecdsaOwner, hexOf('5a', 1064))).toThrow(RangeError);
        expect(byteLength(Falcon.createDummySignerSignaturePair(ecdsaOwner).signature)).toBe(2088);

        const external = fromExperimentalSafeFalcon({ signer, isInit: true });
        expect(external.address).toBe(Falcon.DEFAULT_FALCON_SHARED_SIGNER);
        expect(external.type).toBe('contract');
        expect(await external.signHash(hash)).toBe(signature);
        expect(fromExperimentalSafeFalcon({ signer, isInit: false }).address).toBe(Falcon.createSignerAddress(falconKey));
    });
});

describe('ExperimentalSafeWebAuthnMlDsaVerifier', () => {
    const publicKeyAddress = getCreate2Address(
        MlDsa.DEFAULT_WEBAUTHN_ML_DSA_SIGNER_FACTORY,
        `0x${'00'.repeat(32)}`,
        // the creation code of the public key contract: a prefix that returns the zero byte and the key
        keccak256(`0x63${(22401).toString(16).padStart(8, '0')}80600e6000396000f300${mlDsaKey.expandedPublicKey.slice(2)}`),
    );

    test('the public key contract, and the signer that names it, are at CREATE2 addresses', () => {
        expect(MlDsa.createPublicKeyAddress(mlDsaKey)).toBe(publicKeyAddress);
        expect(MlDsa.createSignerAddress(mlDsaKey)).toBe(
            getCreate2Address(
                MlDsa.DEFAULT_WEBAUTHN_ML_DSA_SIGNER_FACTORY,
                `0x${'00'.repeat(32)}`,
                keccak256(
                    solidityPacked(
                        ['bytes', 'bytes'],
                        [
                            MlDsa.DEFAULT_WEBAUTHN_ML_DSA_SIGNER_PROXY_CREATION_CODE,
                            coder.encode(
                                ['address', 'address', 'address'],
                                [MlDsa.DEFAULT_WEBAUTHN_ML_DSA_SIGNER_SINGLETON, publicKeyAddress, MlDsa.DEFAULT_WEBAUTHN_ML_DSA_VERIFIER],
                            ),
                        ],
                    ),
                ),
            ),
        );
        expect(() => MlDsa.createPublicKeyAddress({ expandedPublicKey: '0x' })).toThrow(RangeError);
        expect(() => MlDsa.createPublicKeyAddress({ expandedPublicKey: 'not hex' })).toThrow(TypeError);
    });

    test('creates the public key contract, and creates and configures signers with its address', () => {
        expect(MlDsa.createDeployPublicKeyMetaTransaction(mlDsaKey)).toEqual({
            to: MlDsa.DEFAULT_WEBAUTHN_ML_DSA_SIGNER_FACTORY,
            value: 0n,
            data: `0xa75c127b${coder.encode(['bytes'], [mlDsaKey.expandedPublicKey]).slice(2)}`,
        });
        const args = coder.encode(['address', 'address'], [publicKeyAddress, MlDsa.DEFAULT_WEBAUTHN_ML_DSA_VERIFIER]).slice(2);
        expect(MlDsa.createDeploySignerMetaTransaction(mlDsaKey).data).toBe(`0x04b3bd99${args}`);
        expect(MlDsa.createConfigureSharedSignerMetaTransaction(mlDsaKey)).toEqual({
            to: MlDsa.DEFAULT_WEBAUTHN_ML_DSA_SHARED_SIGNER,
            value: 0n,
            data: `0xc5119ef9${args}`,
            operation: 1,
        });
    });

    test('a signature is the ABI encoding of the assertion of the hash, as a challenge', async () => {
        const hash = keccak256('0x1234');
        const encoded = coder.encode(['bytes', 'string', 'bytes'], [assertion.authenticatorData, assertion.clientDataFields, assertion.signature]);
        expect(MlDsa.createSignature(assertion)).toBe(encoded);
        expect(() => MlDsa.createSignature({ ...assertion, signature: '0x1234' })).toThrow(RangeError);

        const signer = mlDsaSigner();
        expect(MlDsa.signHash(signer, hash)).toBe(encoded);
        expect(signer.challenges).toEqual([hash]);
        expect(MlDsa.createSignerSignaturePair(ecdsaOwner, encoded)).toEqual({ signer: ecdsaOwner, signature: encoded, isContractSignature: true });
        expect(() => MlDsa.createSignerSignaturePair(ecdsaOwner, '0x1234')).toThrow(RangeError);

        const external = fromExperimentalSafeWebAuthnMlDsa({ signer: { ...signer, signChallenge: async () => assertion }, isInit: true });
        expect(external.address).toBe(MlDsa.DEFAULT_WEBAUTHN_ML_DSA_SHARED_SIGNER);
        expect(await external.signHash(hash)).toBe(encoded);
    });

    test('the dummy signature is of the size of a real one, and without the user verification flag', () => {
        const { signature } = MlDsa.createDummySignerSignaturePair(ecdsaOwner);
        const [authenticatorData, , mlDsaSignature] = coder.decode(['bytes', 'string', 'bytes'], signature);
        expect(byteLength(mlDsaSignature)).toBe(2420);
        expect(byteLength(authenticatorData)).toBe(37);
        // the flags are the 33rd byte: the bit 0x04 is the user verification
        expect(Number.parseInt(authenticatorData.slice(2 + 64, 2 + 66), 16) & 0x04).toBe(0);
    });
});

describe('ExperimentalSafeLeanSphincsAccount with Falcon and WebAuthn ML-DSA keys', () => {
    const schemes = [
        { name: 'Falcon', Verifier: Falcon, publicKey: falconKey, sharedSigner: Falcon.DEFAULT_FALCON_SHARED_SIGNER, newSigner: falconSigner, allowance: 1_500_000n },
        {
            name: 'WebAuthn ML-DSA',
            Verifier: MlDsa,
            publicKey: mlDsaKey,
            sharedSigner: MlDsa.DEFAULT_WEBAUTHN_ML_DSA_SHARED_SIGNER,
            newSigner: mlDsaSigner,
            allowance: 9_400_000n,
        },
    ];
    const bundler = () => {
        const requests = [];
        return {
            requests,
            request: async (request) => {
                requests.push(request);
                return { preVerificationGas: '0x64', verificationGasLimit: '0xc8', callGasLimit: '0x12c' };
            },
        };
    };
    const fees = { maxFeePerGas: 4n, maxPriorityFeePerGas: 5n };

    describe.each(schemes)('$name', ({ Verifier, publicKey, sharedSigner, newSigner, allowance }) => {
        const signerProxy = Verifier.createSignerAddress(publicKey);

        test('a new Safe has the shared signer of the scheme as its owner, configured with the key', () => {
            const account = SafeAccount.initializeNewAccount([publicKey, ecdsaOwner], { threshold: 2 });
            expect(account.accountAddress).toBe(SafeAccount.createAccountAddress([publicKey, ecdsaOwner], { threshold: 2 }));
            const [, factoryData] = SafeAccount.createFactoryAddressAndData([publicKey, ecdsaOwner], { threshold: 2 });
            // the setup names the shared signer, and its delegate call configures it with the key
            expect(factoryData.toLowerCase()).toContain(sharedSigner.slice(2).toLowerCase());
            expect(factoryData).toContain(Verifier.createConfigureSharedSignerMetaTransaction(publicKey).data.slice(2));
            expect(account.accountAddress).not.toBe(SafeAccount.initializeNewAccount([leanSphincsKey, ecdsaOwner], { threshold: 2 }).accountAddress);

            expect(() => SafeAccount.initializeNewAccount([publicKey, leanSphincsKey])).toThrow(/Only one post-quantum signer/);
            expect(() => SafeAccount.initializeNewAccount([ecdsaOwner, publicKey])).toThrow(/has to be the first owner/);
        });

        test('a key stands for the shared signer in the first operation, for its signer proxy afterwards', () => {
            expect(SafeAccount.getSignerLowerCaseAddress(publicKey, { isInit: true })).toBe(sharedSigner.toLowerCase());
            expect(SafeAccount.getSignerLowerCaseAddress(publicKey, { isInit: false })).toBe(signerProxy.toLowerCase());
            const [dummy] = SafeAccount.createDummySignerSignaturePairForExpectedSigners([publicKey], { isInit: false });
            expect(dummy).toEqual(Verifier.createDummySignerSignaturePair(signerProxy));
            expect(() => SafeAccount.createDummySignerSignaturePairForExpectedSigners([publicKey])).toThrow(/isInit/);
        });

        test('the first user operation replaces the shared signer by the signer proxy, and makes room for the verification', async () => {
            const account = SafeAccount.initializeNewAccount([publicKey]);
            const rpc = bundler();
            const userOperation = await account.createUserOperation([transfer], undefined, rpc, { ...fees, nonce: 0n });
            expect(userOperation.factory).not.toBeNull();
            const [deploy, swap] = Verifier.createReplaceSharedSignerMetaTransactions(account.accountAddress, publicKey);
            expect(userOperation.callData).toContain(deploy.data.slice(2));
            expect(userOperation.callData).toContain(swap.data.slice(2));
            // the dummy signature that was estimated with is of the scheme of the key
            expect(rpc.requests[0].params[0].signature).toContain(Verifier.createDummySignerSignaturePair(ecdsaOwner).signature.slice(2));
            expect(userOperation.verificationGasLimit).toBeGreaterThanOrEqual(200n + allowance);

            // an account attached by its address estimates for leanSPHINCS, unless it is told the key
            const attached = new SafeAccount(account.accountAddress);
            const told = await attached.createUserOperation([transfer], undefined, bundler(), { ...fees, nonce: 1n, expectedSigners: [publicKey] });
            const untold = await attached.createUserOperation([transfer], undefined, bundler(), { ...fees, nonce: 1n });
            expect(told.verificationGasLimit - untold.verificationGasLimit).toBe(allowance - SafeAccount.DUMMY_SIGNATURE_VERIFICATION_GAS_ALLOWANCE);
            expect(told.callData).not.toContain(deploy.data.slice(2));
            // and a verificationGasLimit that is given is left as it is
            const given = await attached.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 1n, expectedSigners: [publicKey] });
            expect(given.verificationGasLimit).toBe(2n);
        });

        test('signUserOperation signs the hash of the Safe with the signer of the scheme', async () => {
            const account = SafeAccount.initializeNewAccount([publicKey]);
            const signer = newSigner();
            const signature = await Verifier.signHash(signer, keccak256('0x00'));

            for (const nonce of [0n, 1n]) {
                const userOperation = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce });
                const hash = account.getUserOperationEip712Hash(userOperation, 5n);
                const owner = nonce === 0n ? sharedSigner : signerProxy;
                const expected = account.formatUserOperationSignature([{ signer: owner, signature, isContractSignature: true }], {});
                expect(account.signUserOperation(userOperation, [signer], 5n)).toBe(expected);
                expect(await account.signUserOperationWithSigners(userOperation, [signer], 5n)).toBe(expected);
                // what was signed is the hash of the Safe: tagged for Falcon, as a challenge for WebAuthn
                const signed = signer.messages ?? signer.challenges;
                expect(signed.at(-1).endsWith(hash.slice(2))).toBe(true);
                // a pair with the public key as its signer formats to the same
                expect(account.formatUserOperationSignature([{ signer: publicKey, signature }], { isInit: nonce === 0n })).toBe(expected);
            }
        });

        test('owners: a key stands for its signer proxy, which adding it creates', async () => {
            const account = new SafeAccount(ecdsaOwner);
            const [deploy, add] = await account.createAddOwnerWithThresholdMetaTransactions(publicKey, 1);
            expect(deploy).toEqual(Verifier.createDeploySignerMetaTransaction(publicKey));
            expect(add.data.toLowerCase()).toContain(signerProxy.slice(2).toLowerCase());
        });
    });

    test('a Safe can be signed for by keys of several schemes at once', async () => {
        const account = new SafeAccount(ecdsaOwner);
        const userOperation = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 1n });
        const leanSphincsSigner = { publicKey: leanSphincsKey, signHash: () => hexOf('5c', 5646) };
        const signature = account.signUserOperation(userOperation, [falconSigner(), mlDsaSigner(), leanSphincsSigner], 5n);
        for (const owner of [Falcon.createSignerAddress(falconKey), MlDsa.createSignerAddress(mlDsaKey), LeanSphincs.createSignerAddress(leanSphincsKey)]) {
            expect(signature.toLowerCase()).toContain(owner.slice(2).toLowerCase());
        }
        expect(() => account.signUserOperation(userOperation, [{ publicKey: { unknown: '0x' }, signHash: () => '0x' }], 5n)).toThrow(TypeError);
    });
});

describe('ExperimentalFalconSigner', () => {
    const { ExperimentalFalconSigner: Signer } = ak;
    const falconReference = require('./fixtures/falconReference.json');
    const secretKey = [falconReference.f, falconReference.g, falconReference.F, falconReference.G];
    const publicKey = { falconPublicKey: falconReference.publicKey };

    test('gives the public key of the reference for the same secret key', () => {
        expect(Signer.fromSecretKey(secretKey).publicKey).toEqual(publicKey);
        expect(byteLength(falconReference.publicKey)).toBe(Signer.PUBLIC_KEY_LENGTH);
    });

    test('verifies a signature of the reference signer, and not for another message or key', () => {
        expect(Signer.verifyMessage(publicKey, falconReference.message, falconReference.signature)).toBe(true);
        expect(Signer.verifyMessage(publicKey, `${falconReference.message}00`, falconReference.signature)).toBe(false);
        expect(Signer.verifyMessage(falconKey, falconReference.message, falconReference.signature)).toBe(false);
        // a changed salt, a changed coefficient, another length
        const changed = (at) => {
            const digits = [...falconReference.signature];
            digits[at] = digits[at] === '0' ? '1' : '0';
            return digits.join('');
        };
        expect(Signer.verifyMessage(publicKey, falconReference.message, changed(4))).toBe(false);
        expect(Signer.verifyMessage(publicKey, falconReference.message, changed(2 + 80 + 63))).toBe(false);
        expect(Signer.verifyMessage(publicKey, falconReference.message, falconReference.signature.slice(0, -2))).toBe(false);
        expect(Signer.verifyMessage(publicKey, falconReference.message, 'not hex')).toBe(false);
    });

    test('signs: a signature is 1064 bytes, valid, and new at every call', () => {
        const signer = Signer.fromSecretKey(secretKey);
        const message = '0x1234';
        const signature = signer.signMessage(message);
        expect(byteLength(signature)).toBe(Signer.SIGNATURE_LENGTH);
        expect(Signer.verifyMessage(publicKey, message, signature)).toBe(true);
        expect(Signer.verifyMessage(publicKey, '0x1235', signature)).toBe(false);
        expect(signer.signMessage(message)).not.toBe(signature);
        // bytes as well as hex
        expect(Signer.verifyMessage(publicKey, Uint8Array.from([0x12, 0x34]), signer.signMessage(Uint8Array.from([0x12, 0x34])))).toBe(true);
        for (let i = 0; i < 20; i++) {
            expect(Signer.verifyMessage(publicKey, `0x${i.toString(16).padStart(2, '0')}`, signer.signMessage(`0x${i.toString(16).padStart(2, '0')}`))).toBe(true);
        }
    });

    test('makes the key of a seed, the same every time', () => {
        const seed = hexOf('07', 32);
        const signer = Signer.fromSeed(seed);
        expect(Signer.fromSeed(Uint8Array.from(Buffer.from(seed.slice(2), 'hex'))).publicKey).toEqual(signer.publicKey);
        expect(Signer.fromSeed(hexOf('08', 32)).publicKey).not.toEqual(signer.publicKey);
        expect(byteLength(signer.publicKey.falconPublicKey)).toBe(1024);
        expect(Signer.verifyMessage(signer.publicKey, '0xabcd', signer.signMessage('0xabcd'))).toBe(true);
        expect(Signer.verifyMessage(publicKey, '0xabcd', signer.signMessage('0xabcd'))).toBe(false);

        expect(() => Signer.fromSeed(hexOf('07', 31))).toThrow(RangeError);
        expect(() => Signer.fromSeed('not hex')).toThrow(TypeError);
    }, 60000);

    test('refuses a secret key that is not one', () => {
        expect(() => Signer.fromSecretKey([falconReference.f, falconReference.g, falconReference.F])).toThrow(RangeError);
        const wrong = falconReference.G.slice();
        wrong[0] += 1;
        expect(() => Signer.fromSecretKey([falconReference.f, falconReference.g, falconReference.F, wrong])).toThrow(/f G - g F/);
    });

    test('is a signer of the Falcon accounts', async () => {
        const signer = Signer.fromSecretKey(secretKey);
        const account = SimpleFalcon.initializeNewAccount(signer.publicKey);
        const userOperation = await account.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 0n });
        const signature = account.signUserOperation(userOperation, signer, 5n);
        expect(byteLength(signature)).toBe(2088);
        expect(signature.endsWith(falconReference.publicKey.slice(2))).toBe(true);
        expect(Signer.verifyMessage(publicKey, account.getUserOperationMessageToSign(userOperation, 5n), signature.slice(0, 2 + 2 * 1064))).toBe(true);

        const safe = SafeAccount.initializeNewAccount([signer.publicKey]);
        const safeOperation = await safe.createUserOperation([transfer], undefined, undefined, { ...offline, nonce: 0n });
        const hash = safe.getUserOperationEip712Hash(safeOperation, 5n);
        const safeSignature = safe.signUserOperation(safeOperation, [signer], 5n);
        // the signature of the Safe holds the signer's, which is of the tagged hash
        const at = safeSignature.indexOf(falconReference.publicKey.slice(2)) - 2 * 1064;
        expect(Signer.verifyMessage(publicKey, Falcon.createMessageToSign(hash), `0x${safeSignature.slice(at, at + 2 * 1064)}`)).toBe(true);
    });
});

describe('ExperimentalSafeWebAuthnMlDsaVerifier.expandPublicKey', () => {
    const { keys } = require('./fixtures/mlDsaExpandedKeys.json');

    test('expands a public key as the reference of the verifier does', () => {
        for (const key of keys) {
            const { expandedPublicKey } = MlDsa.expandPublicKey(key.publicKey);
            expect(byteLength(expandedPublicKey)).toBe(key.expandedPublicKeyLength);
            expect(keccak256(expandedPublicKey)).toBe(key.expandedPublicKeyHash);
            // bytes as well as hex
            expect(MlDsa.expandPublicKey(Uint8Array.from(Buffer.from(key.publicKey.slice(2), 'hex'))).expandedPublicKey).toBe(expandedPublicKey);
        }
    });

    test('takes the 1312 bytes of an ML-DSA-44 public key', () => {
        expect(() => MlDsa.expandPublicKey(keys[0].publicKey.slice(0, -2))).toThrow(RangeError);
        expect(() => MlDsa.expandPublicKey('not hex')).toThrow(TypeError);
    });
});
