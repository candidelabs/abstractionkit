// Unit tests for a passkey as the source of a post-quantum key: the PRF
// extension of WebAuthn, the derivation of seeds from its output, and the
// signers made of them. Offline; the authenticator is the WebAuthn shim of
// the integration tests, which has the PRF extension.

const { createHash, createHmac } = require('node:crypto');
const { hkdfSync } = require('node:crypto');
const ak = require('../../dist/index.cjs');
const { WebAuthnCredentials } = require('../integration/e2e/passkeys/_webauthn.cjs');

const {
    EXPERIMENTAL_PASSKEY_PRF_DEFAULT_INPUT: DEFAULT_INPUT,
    ExperimentalFalconSigner,
    ExperimentalLeanSphincsSigner,
    experimentalCreatePasskeyPrfExtension: createExtension,
    experimentalDeriveSeedFromPasskeyPrf: deriveSeed,
    experimentalGetPasskeyPrfOutput: getOutput,
    experimentalRequestPasskeyPrfOutput: requestOutput,
} = ak;

const RP_ID = 'candide.dev';
const hex = (bytes) => `0x${Buffer.from(bytes).toString('hex')}`;

/** A new passkey of a new authenticator, created with the PRF extension. */
function newPasskey() {
    const credentials = new WebAuthnCredentials();
    const credential = credentials.create({
        publicKey: {
            rp: { name: 'Candide', id: RP_ID },
            user: { id: new Uint8Array(32), name: 'prf', displayName: 'PRF' },
            challenge: new Uint8Array(32),
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
            extensions: { prf: {} },
        },
    });
    return { credentials, credential, credentialId: new Uint8Array(credential.rawId) };
}

describe('the PRF extension', () => {
    test('the extension evaluates the PRF on the input, the default one or another', () => {
        expect(createExtension()).toEqual({ prf: { eval: { first: new TextEncoder().encode(DEFAULT_INPUT) } } });
        expect(createExtension('another')).toEqual({ prf: { eval: { first: new TextEncoder().encode('another') } } });
        expect(createExtension(Uint8Array.from([1, 2]))).toEqual({ prf: { eval: { first: Uint8Array.from([1, 2]) } } });
        expect(() => createExtension('')).toThrow(RangeError);
    });

    test('a passkey created with the extension has it', () => {
        expect(newPasskey().credential.getClientExtensionResults()).toEqual({ prf: { enabled: true } });
    });

    test('the output is read from a credential, and is what the authenticator computes', async () => {
        const { credentials, credentialId } = newPasskey();
        const credential = credentials.get({
            publicKey: {
                challenge: new Uint8Array(32),
                rpId: RP_ID,
                allowCredentials: [{ type: 'public-key', id: credentialId }],
                userVerification: 'required',
                extensions: createExtension(),
            },
        });
        const output = getOutput(credential);
        expect(output).toBeInstanceOf(Uint8Array);
        expect(output).toHaveLength(32);

        // HMAC-SHA-256, with the secret of the credential, of SHA-256("WebAuthn PRF" || 0x00 || input)
        const salt = createHash('sha256').update(Buffer.concat([Buffer.from('WebAuthn PRF'), Buffer.from([0]), Buffer.from(DEFAULT_INPUT)])).digest();
        const secret = credentials.credentials[0].prfSecret;
        expect(hex(output)).toBe(hex(createHmac('sha256', secret).update(salt).digest()));

        // the helper that asks for it gives the same
        expect(hex(await requestOutput({ rpId: RP_ID, credentialId, credentials }))).toBe(hex(output));
        expect(hex(await requestOutput({ rpId: RP_ID, credentials }))).toBe(hex(output));
        // and another output for another input, or another passkey
        expect(hex(await requestOutput({ rpId: RP_ID, credentialId, credentials, prfInput: 'another' }))).not.toBe(hex(output));
        const other = newPasskey();
        expect(hex(await requestOutput({ rpId: RP_ID, credentialId: other.credentialId, credentials: other.credentials }))).not.toBe(hex(output));
    });

    test('asks the authenticator for user verification, with the extension', async () => {
        const requests = [];
        const credentials = {
            get: async (options) => {
                requests.push(options);
                return { getClientExtensionResults: () => ({ prf: { results: { first: new Uint8Array(32).buffer } } }) };
            },
        };
        await requestOutput({ rpId: RP_ID, credentialId: Uint8Array.from([7]), credentials });
        const { publicKey } = requests[0];
        expect(publicKey.rpId).toBe(RP_ID);
        expect(publicKey.userVerification).toBe('required');
        expect(publicKey.allowCredentials).toEqual([{ type: 'public-key', id: Uint8Array.from([7]) }]);
        expect(publicKey.extensions).toEqual(createExtension());
        expect(publicKey.challenge).toHaveLength(32);

        await requestOutput({ rpId: RP_ID, credentials });
        expect(requests[1].publicKey.allowCredentials).toBeUndefined();
    });

    test('says so when there is no PRF output', async () => {
        expect(() => getOutput({ getClientExtensionResults: () => ({}) })).toThrow(/PRF extension/);
        expect(() => getOutput({ getClientExtensionResults: () => ({ prf: { enabled: true } }) })).toThrow(/PRF extension/);
        expect(() => getOutput({ getClientExtensionResults: () => ({ prf: { results: { first: new Uint8Array(31) } } }) })).toThrow(RangeError);
        // a request without the extension
        const { credentials, credentialId } = newPasskey();
        const credential = credentials.get({
            publicKey: { challenge: new Uint8Array(32), rpId: RP_ID, allowCredentials: [{ type: 'public-key', id: credentialId }] },
        });
        expect(() => getOutput(credential)).toThrow(/PRF extension/);
        await expect(requestOutput({ rpId: RP_ID, credentials: { get: async () => null } })).rejects.toThrow(/no credential/);
    });
});

describe('seeds and signers of a PRF output', () => {
    const output = Uint8Array.from({ length: 32 }, (_, i) => i);

    test('a seed is HKDF-SHA-256 of the output, for a scheme and an index', () => {
        const expected = (scheme, index) =>
            hex(hkdfSync('sha256', output, Buffer.from('abstractionkit/passkey-prf/seed/v1'), Buffer.from(`${scheme}/${index}`), 32));
        expect(deriveSeed(output, 'leanSPHINCS')).toBe(expected('leanSPHINCS', 0));
        expect(deriveSeed(hex(output), 'leanSPHINCS', { index: 3 })).toBe(expected('leanSPHINCS', 3));
        expect(deriveSeed(output, 'falcon')).toBe(expected('falcon', 0));

        const seeds = [deriveSeed(output, 'leanSPHINCS'), deriveSeed(output, 'leanSPHINCS', { index: 1 }), deriveSeed(output, 'falcon')];
        expect(new Set(seeds).size).toBe(3);
        expect(seeds).not.toContain(hex(output));

        expect(() => deriveSeed(output.slice(1), 'leanSPHINCS')).toThrow(RangeError);
        expect(() => deriveSeed('not hex', 'leanSPHINCS')).toThrow(TypeError);
        expect(() => deriveSeed(output, 'leanSPHINCS', { index: -1 })).toThrow(RangeError);
        expect(() => deriveSeed(output, 'leanSPHINCS', { index: 1.5 })).toThrow(RangeError);
    });

    test('a leanSPHINCS signer of a PRF output is the signer of its seed', () => {
        const signer = ExperimentalLeanSphincsSigner.fromPasskeyPrf(output);
        expect(signer.publicKey).toEqual(ExperimentalLeanSphincsSigner.fromSeed(deriveSeed(output, 'leanSPHINCS')).publicKey);
        expect(ExperimentalLeanSphincsSigner.fromPasskeyPrf(output, { index: 1 }).publicKey).not.toEqual(signer.publicKey);
    }, 60000);

    test('a Falcon signer of a PRF output is the signer of its seed', () => {
        const signer = ExperimentalFalconSigner.fromPasskeyPrf(output);
        expect(signer.publicKey).toEqual(ExperimentalFalconSigner.fromSeed(deriveSeed(output, 'falcon')).publicKey);
    }, 60000);

    test('a passkey gives the same leanSPHINCS key every time it is asked', async () => {
        const { credentials, credentialId } = newPasskey();
        const ask = async () => ExperimentalLeanSphincsSigner.fromPasskeyPrf(await requestOutput({ rpId: RP_ID, credentialId, credentials }));
        const signer = await ask();
        expect((await ask()).publicKey).toEqual(signer.publicKey);

        const hash = `0x${'ab'.repeat(32)}`;
        expect(ExperimentalLeanSphincsSigner.verifyHash(signer.publicKey, hash, signer.signHash(hash))).toBe(true);
    }, 60000);
});
