// A one-node chain of the reth of hegota-devnet-1, in Docker, for the tests
// of this directory.

const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const { promisify } = require('node:util');

const run = promisify(execFile);

// The reth of hegota-devnet-1, as built by ethpandaops: hegota-devnet-1-e9b4fda,
// of 2026-12-24. The tag moves and the builds differ (an earlier one hashed
// frame transactions another way and had no set-key operation), so the image
// is pinned by digest: a new build is a deliberate change here.
const RETH_IMAGE =
    process.env.RETH_IMAGE ||
    'ethpandaops/reth@sha256:1a10e82d691bc6dc8ba1a7054e8a8f63f2cd7c220451f8b79b32c770f864a5ce';

// Chain id of genesis.json.
const CHAIN_ID = 1337;

const GENESIS = path.join(__dirname, 'genesis.json');
const RPC_PORT = 8545;

async function docker(...args) {
    try {
        const { stdout } = await run('docker', args);
        return stdout.trim();
    } catch (error) {
        throw new Error(`docker ${args[0]} failed: ${(error.stderr || '').trim() || error.message}`);
    }
}

async function jsonRpc(url, method, params) {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(5000),
    });
    const body = await response.json();
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
}

// Whether a container of this name exists, running or not.
async function containerExists(name) {
    return (await docker('ps', '-a', '--quiet', '--filter', `name=^${name}$`)) !== '';
}

// Starts the node in developer mode, on a free local port, and waits until its
// RPC answers. Returns { name, rpcUrl, rpc(method, params), stop() }.
async function startReth({ timeoutMs = 60000 } = {}) {
    const name = `abstractionkit-reth-${randomBytes(4).toString('hex')}`;

    await docker(
        'run',
        '--detach',
        '--name',
        name,
        // a free port of the host, on the loopback interface only
        '--publish',
        `127.0.0.1::${RPC_PORT}`,
        '--volume',
        `${GENESIS}:/genesis.json:ro`,
        RETH_IMAGE,
        'node',
        '--chain',
        '/genesis.json',
        '--dev',
        '--dev.block-time',
        '1s',
        '--http',
        '--http.addr',
        '0.0.0.0',
        '--http.api',
        'eth,net,web3,debug,txpool',
    );

    let stopped = false;
    const stop = async () => {
        if (stopped) return;
        stopped = true;
        await docker('rm', '--force', '--volumes', name);
    };

    try {
        // "127.0.0.1:55001"
        const published = await docker('port', name, `${RPC_PORT}/tcp`);
        const rpcUrl = `http://${published.split('\n')[0]}`;

        const deadline = Date.now() + timeoutMs;
        for (;;) {
            try {
                await jsonRpc(rpcUrl, 'eth_chainId', []);
                break;
            } catch (error) {
                if (Date.now() > deadline) {
                    const logs = await docker('logs', '--tail', '40', name).catch(() => '');
                    throw new Error(`reth did not answer within ${timeoutMs} ms: ${error.message}\n${logs}`);
                }
                await new Promise((resolve) => setTimeout(resolve, 250));
            }
        }

        return { name, rpcUrl, rpc: (method, params = []) => jsonRpc(rpcUrl, method, params), stop };
    } catch (error) {
        await stop().catch(() => {});
        throw error;
    }
}

module.exports = { CHAIN_ID, RETH_IMAGE, containerExists, startReth };
