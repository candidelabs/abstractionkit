// Deploys the experimental post-quantum contracts to a local fork, where they
// are missing: the simple accounts' factories, the Safe Falcon and the Safe
// WebAuthn ML-DSA signer contracts, and their verifiers. Deployed with CREATE2
// and a zero salt by the deterministic deployment proxy, as their own
// deployment scripts do, they land at the default addresses of the SDK.
const {
    ExperimentalSafeFalconVerifier: Falcon,
    ExperimentalSafeLeanSphincsVerifier: LeanSphincs,
    ExperimentalSafeWebAuthnMlDsaVerifier: MlDsa,
    ExperimentalSimpleFalconAccount: SimpleFalcon,
    ExperimentalSimpleLeanSphincsAccount: SimpleLeanSphincs,
    sendJsonRpcRequest,
} = require('../../../../dist/index.cjs');
const { ensureLeanSphincsContracts } = require('../experimental-leansphincs/_contracts.cjs');
const { creationCode, simpleAccountVerifiers } = require('./_contracts.json');

const DETERMINISTIC_DEPLOYMENT_PROXY = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const ZERO_SALT = '00'.repeat(32);
// an account of no one, that anvil lets send the deployments
const DEPLOYER = '0x1ea45f1ea45f1ea45f1ea45f1ea45f1ea45f1ea5';

const hasCode = async (node, address) => (await sendJsonRpcRequest(node, 'eth_getCode', [address, 'latest'])) !== '0x';

async function waitForCode(node, address) {
    for (let attempt = 0; attempt < 100; attempt++) {
        if (await hasCode(node, address)) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`no code at ${address} after its deployment`);
}

async function sendFromDeployer(node, to, data) {
    await sendJsonRpcRequest(node, 'anvil_setBalance', [DEPLOYER, '0x8AC7230489E80000']);
    await sendJsonRpcRequest(node, 'anvil_impersonateAccount', [DEPLOYER]);
    return sendJsonRpcRequest(node, 'eth_sendTransaction', [{ from: DEPLOYER, to, data, gas: '0x989680' }]);
}

// One deployment per node at a time: tests of a chain run concurrently.
const deployments = new Map();

async function deploy(node) {
    // the leanSPHINCS verifier, which the leanSPHINCS simple accounts name
    await ensureLeanSphincsContracts(node);
    const contracts = [
        [SimpleLeanSphincs.DEFAULT_FACTORY_ADDRESS, creationCode.LeanSphincsSimpleAccountFactory],
        [Falcon.DEFAULT_FALCON_VERIFIER, creationCode.FalconVerifier],
        // the verifier that the Falcon simple accounts call: another build of the same contract
        [simpleAccountVerifiers.falcon, creationCode.FalconSimpleAccountVerifier],
        [SimpleFalcon.DEFAULT_FACTORY_ADDRESS, creationCode.FalconSimpleAccountFactory],
        [Falcon.DEFAULT_FALCON_SIGNER_FACTORY, creationCode.SafeFalconSignerFactory],
        [Falcon.DEFAULT_FALCON_SHARED_SIGNER, creationCode.SafeFalconSharedSigner],
        [MlDsa.DEFAULT_WEBAUTHN_ML_DSA_VERIFIER, creationCode.MlDsaVerifier],
        [MlDsa.DEFAULT_WEBAUTHN_ML_DSA_SIGNER_FACTORY, creationCode.SafeWebAuthnMlDsaSignerFactory],
        [MlDsa.DEFAULT_WEBAUTHN_ML_DSA_SHARED_SIGNER, creationCode.SafeWebAuthnMlDsaSharedSigner],
    ];
    if (!(await hasCode(node, DETERMINISTIC_DEPLOYMENT_PROXY))) {
        throw new Error('the deterministic deployment proxy is not deployed on this chain');
    }
    for (const [address, code] of contracts) {
        if (await hasCode(node, address)) continue;
        await sendFromDeployer(node, DETERMINISTIC_DEPLOYMENT_PROXY, `0x${ZERO_SALT}${code.slice(2)}`);
        await waitForCode(node, address);
    }
    // The verifier that the leanSPHINCS simple accounts call is another build of the leanSPHINCS verifier, whose
    // creation code is not here: the code of the one that is deployed is put at its address.
    if (!(await hasCode(node, simpleAccountVerifiers.leanSphincs))) {
        await sendJsonRpcRequest(node, 'anvil_setCode', [
            simpleAccountVerifiers.leanSphincs,
            await sendJsonRpcRequest(node, 'eth_getCode', [LeanSphincs.DEFAULT_LEAN_SPHINCS_CONTRACT_VERIFIER, 'latest']),
        ]);
    }
    // what the factories create
    for (const address of [
        SimpleLeanSphincs.DEFAULT_ACCOUNT_IMPLEMENTATION_ADDRESS,
        SimpleFalcon.DEFAULT_ACCOUNT_IMPLEMENTATION_ADDRESS,
        Falcon.DEFAULT_FALCON_SIGNER_SINGLETON,
        MlDsa.DEFAULT_WEBAUTHN_ML_DSA_SIGNER_SINGLETON,
    ]) {
        await waitForCode(node, address);
    }
}

/** Makes sure that the experimental post-quantum contracts are on the fork at `node`. */
function ensurePostQuantumContracts(node) {
    if (!deployments.has(node)) deployments.set(node, deploy(node));
    return deployments.get(node);
}

/**
 * Creates the public key contract of an expanded ML-DSA public key: a transaction of its own, as it has to be
 * before the first user operation signed with the key.
 */
async function ensureMlDsaPublicKeyContract(node, publicKey, options = {}) {
    const address = MlDsa.createPublicKeyAddress(publicKey);
    if (await hasCode(node, address)) return address;
    const transaction = MlDsa.createDeployPublicKeyMetaTransaction(publicKey);
    const hash = await sendFromDeployer(node, transaction.to, transaction.data);
    await waitForCode(node, address);
    // the hash of the transaction, for what measures it
    return options.returnTransactionHash === true ? hash : address;
}

module.exports = { ensurePostQuantumContracts, ensureMlDsaPublicKeyContract };
