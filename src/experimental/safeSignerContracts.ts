import { getAddress, keccak256, solidityPackedKeccak256 } from "src/ethereUtils";
import { type MetaTransaction, Operation } from "src/types";
import { encodeMultiSendCallData, MULTISEND_SELECTOR } from "../account/Safe/multisend";
import { SafeAccount } from "../account/Safe/SafeAccount";
import { ZeroAddress } from "../constants";
import { createCallData } from "../utils";

// What the experimental Safe signer contracts have in common, as contracts in
// the style of the Safe passkey module: a factory of signer proxies, and a
// shared signer that a Safe is set up with.

/** The sentinel of the list of owners of a Safe: the "previous owner" of its first owner. */
export const SENTINEL_OWNERS = "0x0000000000000000000000000000000000000001";

/** The parameters of the `setup` of a new Safe owned through a shared signer. */
export interface ExperimentalSharedSignerSafeInitializerParams {
	/** The Safe 4337 module, enabled and set as the fallback handler. */
	safe4337ModuleAddress: string;
	/** The contract whose `enableModules` the setup delegate-calls. */
	safeModuleSetupAddress: string;
	/**
	 * Owners of the Safe besides the post-quantum key: addresses (ECDSA
	 * owners, or contracts). The shared signer is the first owner.
	 */
	additionalOwners?: string[];
	/** signature threshold
	 * @defaultValue 1
	 */
	threshold?: number;
	multisendContractAddress?: string;
}

/** The address of the proxy that a signer factory creates (CREATE2, zero salt) for constructor arguments. */
export function createSignerProxyAddress(
	factory: string,
	proxyCreationCode: string,
	constructorArguments: string,
): string {
	const codeHash = keccak256(`${proxyCreationCode}${constructorArguments.slice(2)}`);
	const proxyAddress = solidityPackedKeccak256(
		["bytes1", "address", "bytes32", "bytes32"],
		[
			"0xff",
			factory,
			"0x0000000000000000000000000000000000000000000000000000000000000000",
			codeHash,
		],
	).slice(-40);
	return getAddress(`0x${proxyAddress}`);
}

/**
 * The MetaTransactions that replace a shared signer, as an owner of a Safe,
 * with a signer proxy: the first creates the proxy, the second swaps the
 * owners.
 */
export function createReplaceSharedSignerMetaTransactions(
	accountAddress: string,
	sharedSigner: string,
	deploySigner: MetaTransaction,
	signerAddress: string,
	prevOwner: string = SENTINEL_OWNERS,
): [MetaTransaction, MetaTransaction] {
	return [
		deploySigner,
		{
			to: accountAddress,
			value: 0n,
			data: createCallData(
				"0xe318b52b", // swapOwner(address,address,address)
				["address", "address", "address"],
				[prevOwner, sharedSigner, signerAddress],
			),
		},
	];
}

/**
 * The `setup` call data of a Safe owned through a shared signer: it enables
 * the ERC-4337 module and configures the shared signer, both in the
 * delegate call of the setup, and makes the shared signer the first owner.
 */
export function createSharedSignerSafeInitializerCallData(
	sharedSigner: string,
	configureSharedSigner: MetaTransaction,
	params: ExperimentalSharedSignerSafeInitializerParams,
): string {
	const owners = [sharedSigner, ...(params.additionalOwners ?? [])];
	const threshold = params.threshold ?? 1;
	if (threshold < 1) {
		throw new RangeError("threshold should be at least one");
	}
	if (threshold > owners.length) {
		throw new RangeError("threshold can't be larger than number of owners");
	}

	const enableModule: MetaTransaction = {
		to: params.safeModuleSetupAddress,
		value: 0n,
		data: createCallData(
			"0x8d0dc49f", // enableModules(address[])
			["address[]"],
			[[params.safe4337ModuleAddress]],
		),
		operation: Operation.Delegate,
	};
	const multiSendCallData = createCallData(
		MULTISEND_SELECTOR,
		["bytes"],
		[encodeMultiSendCallData([enableModule, configureSharedSigner])],
	);

	return createCallData(
		SafeAccount.initializerFunctionSelector,
		SafeAccount.initializerFunctionInputAbi,
		[
			owners,
			threshold,
			// to and data: the delegate call of the setup
			params.multisendContractAddress ?? SafeAccount.DEFAULT_MULTISEND_CONTRACT_ADDRESS,
			multiSendCallData,
			params.safe4337ModuleAddress, // the fallback handler
			ZeroAddress, // paymentToken
			0, // payment
			ZeroAddress, // paymentReceiver
		],
	);
}
