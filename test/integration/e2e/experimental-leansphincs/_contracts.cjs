// Deploys the Safe leanSPHINCS signer contracts to a local fork, where they
// are missing: they are experimental, and on few chains. Deployed with
// CREATE2 and a zero salt by the deterministic deployment proxy, as their own
// deployment script does, they land at the default addresses of
// ExperimentalSafeLeanSphincsVerifier.
const { ExperimentalSafeLeanSphincsVerifier: Verifier, sendJsonRpcRequest } = require('../../../../dist/index.cjs');
const { creationCode } = require('./_contracts.json');

const DETERMINISTIC_DEPLOYMENT_PROXY = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const ZERO_SALT = '00'.repeat(32);
// an account of no one, that anvil lets send the deployments
const DEPLOYER = '0x1ea45f1ea45f1ea45f1ea45f1ea45f1ea45f1ea4';

const hasCode = async (node, address) => (await sendJsonRpcRequest(node, 'eth_getCode', [address, 'latest'])) !== '0x';

async function waitForCode(node, address) {
    for (let attempt = 0; attempt < 50; attempt++) {
        if (await hasCode(node, address)) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`no code at ${address} after its deployment`);
}

// One deployment per node at a time: tests of a chain run concurrently.
const deployments = new Map();

async function deploy(node) {
    const contracts = [
        [Verifier.DEFAULT_LEAN_SPHINCS_CONTRACT_VERIFIER, creationCode.LeanSphincs],
        // the factory creates the singleton of the signers
        [Verifier.DEFAULT_LEAN_SPHINCS_SIGNER_FACTORY, creationCode.SafeLeanSphincsSignerFactory],
        [Verifier.DEFAULT_LEAN_SPHINCS_SHARED_SIGNER, creationCode.SafeLeanSphincsSharedSigner],
    ];
    if (!(await hasCode(node, DETERMINISTIC_DEPLOYMENT_PROXY))) {
        throw new Error('the deterministic deployment proxy is not deployed on this chain');
    }
    await sendJsonRpcRequest(node, 'anvil_setBalance', [DEPLOYER, '0x8AC7230489E80000']);
    await sendJsonRpcRequest(node, 'anvil_impersonateAccount', [DEPLOYER]);
    for (const [address, code] of contracts) {
        if (await hasCode(node, address)) continue;
        await sendJsonRpcRequest(node, 'eth_sendTransaction', [
            { from: DEPLOYER, to: DETERMINISTIC_DEPLOYMENT_PROXY, data: `0x${ZERO_SALT}${code.slice(2)}`, gas: '0x7a1200' },
        ]);
        await waitForCode(node, address);
    }
    await waitForCode(node, Verifier.DEFAULT_LEAN_SPHINCS_SIGNER_SINGLETON);
}

/** Makes sure that the Safe leanSPHINCS signer contracts are on the fork at `node`. */
function ensureLeanSphincsContracts(node) {
    if (!deployments.has(node)) deployments.set(node, deploy(node));
    return deployments.get(node);
}

module.exports = { ensureLeanSphincsContracts };
