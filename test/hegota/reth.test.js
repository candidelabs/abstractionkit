const { CHAIN_ID, containerExists, startReth } = require('./_reth.cjs');

test('reth of hegota-devnet-1 boots, answers eth_chainId and shuts down', async () => {
    const node = await startReth();
    try {
        expect(Number(await node.rpc('eth_chainId'))).toBe(CHAIN_ID);
    } finally {
        await node.stop();
    }

    // the container is removed, and the RPC no longer answers
    expect(await containerExists(node.name)).toBe(false);
    await expect(node.rpc('eth_chainId')).rejects.toThrow();
});
