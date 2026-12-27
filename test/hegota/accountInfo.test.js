const { getAccountInfo } = require('../../dist/index.cjs');
const { startReth } = require('./_reth.cjs');

describe('getAccountInfo on reth of hegota-devnet-1', () => {
    let node;

    beforeAll(async () => {
        node = await startReth();
    });

    afterAll(() => node?.stop());

    test('a developer account has no code', async () => {
        const developer = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
        expect(await getAccountInfo(developer, node.rpcUrl)).toEqual({ kind: 'empty' });
    });

    test('the deposit contract is a contract', async () => {
        const depositContract = '0x00000000219ab540356cBB839Cbe05303d7705Fa';
        expect(await getAccountInfo(depositContract, node.rpcUrl)).toEqual({ kind: 'contract' });
    });
});
