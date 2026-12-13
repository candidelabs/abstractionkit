// Falcon and WebAuthn ML-DSA signers for the tests.
//
// Falcon: the experimental signer of the SDK.
//
// WebAuthn ML-DSA: the SDK does not sign with ML-DSA (an authenticator
// does). This plays the part of a WebAuthn authenticator whose credential is
// of the ML-DSA-44 algorithm, with @noble/post-quantum (a development
// dependency): the signature is the "pure" ML-DSA signature, with the empty
// context, of `authenticatorData || SHA-256(clientDataJSON)`.
const { createHash } = require('node:crypto');
const { ml_dsa44 } = require('@noble/post-quantum/ml-dsa');
const { ExperimentalFalconSigner, ExperimentalSafeWebAuthnMlDsaVerifier } = require('../../../../dist/index.cjs');

const bytes = (hex) => Uint8Array.from(Buffer.from(hex.slice(2), 'hex'));
const hex = (value) => `0x${Buffer.from(value).toString('hex')}`;
const sha256 = (value) => createHash('sha256').update(value).digest();

// the relying party of the credential, and what a client adds to the client data
const RP_ID = 'safe.global';
const CLIENT_DATA_FIELDS = '"origin":"https://safe.global","crossOrigin":false';
// user present and user verified
const FLAGS = 0x05;

/** A Falcon signer (ETHFALCON) of the key of a seed (hex, 32 bytes): an ExperimentalFalconKeySigner. */
const falconSigner = (seed) => ExperimentalFalconSigner.fromSeed(seed);

/**
 * A WebAuthn authenticator with a credential of the ML-DSA-44 algorithm, of the key of a seed (hex, 32 bytes): an
 * ExperimentalWebAuthnMlDsaKeySigner.
 */
function webAuthnMlDsaSigner(seed) {
    const { publicKey, secretKey } = ml_dsa44.keygen(bytes(seed));
    return {
        publicKey: ExperimentalSafeWebAuthnMlDsaVerifier.expandPublicKey(publicKey),
        signChallenge: (challenge) => {
            const authenticatorData = Buffer.concat([sha256(RP_ID), Buffer.from([FLAGS]), Buffer.from([0, 0, 0, 1])]);
            const clientDataJSON = `{"type":"webauthn.get","challenge":"${Buffer.from(bytes(challenge)).toString('base64url')}",${CLIENT_DATA_FIELDS}}`;
            const message = Buffer.concat([authenticatorData, sha256(clientDataJSON)]);
            return {
                authenticatorData: hex(authenticatorData),
                clientDataFields: CLIENT_DATA_FIELDS,
                signature: hex(ml_dsa44.sign(secretKey, message)),
            };
        },
    };
}

module.exports = { falconSigner, webAuthnMlDsaSigner };
