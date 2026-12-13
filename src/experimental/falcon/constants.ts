// Safe Falcon signer contracts (https://github.com/candidelabs/safe-falcon-signer).
//
// EXPERIMENTAL: these are the addresses that the contracts get from the
// deterministic deployment proxy (CREATE2, zero salt) for the build of the
// first commit of that repository, where they are on Ethereum Sepolia. They are the same on every chain, but the
// contracts are NOT audited, and are deployed only where somebody ran their
// deployment script: check that there is code at these addresses on the chain
// you use, or pass your own.

/**
 * ETHFALCON verifier contract (ZKNOX's `ZKNOX_ethfalcon`, unchanged), as built by
 * https://github.com/candidelabs/safe-falcon-signer: the verifier that the Safe
 * Falcon signers of this SDK name by default. (A Falcon simple account calls the
 * verifier that its factory was deployed with.)
 */
export const EXPERIMENTAL_FALCON_VERIFIER = "0x6590Eadfe93938b0014957eE983A8e843732C949";
/** Safe Falcon signer factory, which creates a signer proxy per public key. */
export const EXPERIMENTAL_FALCON_SIGNER_FACTORY = "0xa15395c57fB2f14F3c7ad74c63c2414d115DF2B3";
/** Safe Falcon signer singleton, the implementation behind the signer proxies. */
export const EXPERIMENTAL_FALCON_SIGNER_SINGLETON = "0xc3353213a4D7b9CEa00bA456D3fb11b07AA77b8b";
/** Safe Falcon shared signer, which reads the hash of the public key from the storage of the Safe that calls it. */
export const EXPERIMENTAL_FALCON_SHARED_SIGNER = "0x42E6d698C17dda050Ba6D0Aa86fD53af133CaD52";
/** Creation code of the Safe Falcon signer proxy, used for CREATE2 address prediction. */
export const EXPERIMENTAL_FALCON_SIGNER_PROXY_CREATION_CODE =
	"0x60e060405234801561000f575f5ffd5b506040516101f43803806101f483398101604081905261002e916100bc565b6001600160a01b0383166100885760405162461bcd60e51b815260206004820152601d60248201527f73696e676c65746f6e20697320746865207a65726f2061646472657373000000604482015260640160405180910390fd5b6001600160a01b0392831660805260a0919091521660c0526100fc565b6001600160a01b03811681146100b9575f5ffd5b50565b5f5f5f606084860312156100ce575f5ffd5b83516100d9816100a5565b6020850151604086015191945092506100f1816100a5565b809150509250925092565b60805160a05160c05160d36101215f395f604d01525f602b01525f6009015260d35ff3fe60806040526040517f0000000000000000000000000000000000000000000000000000000000000000907f0000000000000000000000000000000000000000000000000000000000000000907f000000000000000000000000000000000000000000000000000000000000000090365f823782368201528160601b602036018201525f5f6034360183875af43d5f833e80156098573d82f35b503d81fdfea2646970667358221220707102b12a5cc91faa7500caedb0d7ef291c2232344b2eec39b810864acffc9964736f6c634300081e0033";
