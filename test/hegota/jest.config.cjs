// Tests against a local reth of hegota-devnet-1. They need Docker, so they
// are not part of `npm test`: run them with `npm run test:hegota`.
module.exports = {
    testEnvironment: 'node',
    rootDir: '../..',
    testMatch: ['<rootDir>/test/hegota/**/*.test.js'],
    globalSetup: '<rootDir>/test/_ensureFreshDist.cjs',
    testTimeout: 120000,
};
