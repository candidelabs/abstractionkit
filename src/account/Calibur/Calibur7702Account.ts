import {
	decodeAbiParameters,
	encodeAbiParameters,
	hexlify,
	keccak256,
	privateKeyToAddress,
	signHash,
} from "src/ethereUtils";
import {Bundler} from "src/Bundler";
import {
	BaseUserOperationDummyValues,
	CALIBUR_UNISWAP_V1_1_0_SINGLETON_ADDRESS,
	ENTRYPOINT_V8,
	ZeroAddress,
} from "src/constants";
import {AbstractionKitError} from "src/errors";
import type {PrependTokenPaymasterApproveAccount} from "src/paymaster/types";
import {invokeSigner, pickScheme} from "src/signer/negotiate";
import type {SignContext, ExternalSigner, SigningScheme, TypedData} from "src/signer/types";
import {JsonRpcNode, type Transport} from "src/transport";
import type {JsonRpcResult, UserOperationV8, UserOperationV9} from "src/types";
import {
	type Authorization7702Hex,
	bigintToHex,
	createAndSignEip7702RawTransaction,
	createRevokeDelegationAuthorization,
} from "src/utils7702";
import {
	createCallData,
	createUserOperationHash,
	fetchAccountNonce,
	getFunctionSelector,
	getUserOperationEip712DataV8V9,
	getUserOperationEip712HashV8V9,
	handlefetchGasPrice,
	sendJsonRpcRequest,
} from "../../utils";
import {SendUseroperationResponse} from "../SendUseroperationResponse";
import {SmartAccount} from "../SmartAccount";
import type {SimpleMetaTransaction} from "../simple/Simple7702Account";
import {
	type CaliburCreateUserOperationOverrides,
	type CaliburKey,
	type CaliburKeySettings,
	type CaliburKeySettingsResult,
	CaliburKeyType,
	type CaliburSignatureOverrides,
	type WebAuthnSignatureData,
} from "./types";

const DEFAULT_SINGLETON_ADDRESS = CALIBUR_UNISWAP_V1_1_0_SINGLETON_ADDRESS;

/** Root key hash (bytes32 zero) — used for the EOA's own secp256k1 key */
const ROOT_KEY_HASH = "0x0000000000000000000000000000000000000000000000000000000000000000";

// Function selectors — computed from Calibur's actual Solidity interfaces:
// - executeUserOp is IAccountExecute.executeUserOp(PackedUserOperation,bytes32)
//   The EntryPoint calls this; userOp.callData = selector + abi.encode(BatchedCall)
// - register takes Key struct: register((uint8,bytes))
// - update/revoke/invalidateNonce match standard signatures

/** executeUserOp selector — `executeUserOp((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes),bytes32)` from IAccountExecute */
const EXECUTE_USER_OP_SELECTOR = "0x8dd7712f";
/** register((uint8,bytes)) — registers a Key struct */
const REGISTER_SELECTOR = "0x30b1fa3b";
/** update(bytes32,uint256) — updates key settings */
const UPDATE_SELECTOR = "0xa58bb84a";
/** revoke(bytes32) — revokes a key by hash */
const REVOKE_SELECTOR = "0xb75c7dc6";
/** invalidateNonce(uint256) — invalidates nonces */
const INVALIDATE_NONCE_SELECTOR = "0xb70e36f0";

// Read function selectors
/** isRegistered(bytes32) */
const IS_REGISTERED_SELECTOR = "0x27258b22";
/** getKeySettings(bytes32) — returns packed Settings (uint256) */
const GET_KEY_SETTINGS_SELECTOR = "0x0f3ebf6e";
/** getKey(bytes32) — returns Key struct (uint8,bytes) */
const GET_KEY_SELECTOR = "0x12aaac70";
/** keyCount() */
const KEY_COUNT_SELECTOR = "0xfac750e0";
/** keyAt(uint256) — returns Key struct */
const KEY_AT_SELECTOR = "0x4223b5c2";

/**
 * EIP-7702 smart account implementation for the Calibur (Uniswap) singleton.
 * Calibur turns an EOA into a smart account via EIP-7702 delegation, providing
 * batched transactions, passkey signing, ERC-4337 support, and per-key hooks.
 *
 * Unlike Safe accounts, there is no factory or proxy — the EOA IS the account.
 * All transactions go through `executeUserOp(PackedUserOperation,bytes32)` with `BatchedCall` encoding.
 *
 * @example
 * ```typescript
 * const account = new Calibur7702Account("0xMyEOA");
 * const userOp = await account.createUserOperation(
 *     [{ to: "0xRecipient", value: 1000000000000000n, data: "0x" }],
 *     nodeRpc, bundlerRpc,
 *     { eip7702Auth: { chainId: 11155111n } }
 * );
 * userOp.signature = account.signUserOperation(userOp, privateKey, 11155111n);
 * const response = await account.sendUserOperation(userOp, bundlerRpc);
 * ```
 */
export class Calibur7702Account
	extends SmartAccount
	implements PrependTokenPaymasterApproveAccount
{
	/** Function selector for `executeUserOp(PackedUserOperation,bytes32)` */
	static readonly executorFunctionSelector = EXECUTE_USER_OP_SELECTOR;

	/**
	 * Dummy ECDSA signature for gas estimation with root key signing.
	 * Format: `abi.encode(bytes32 keyHash, bytes sig, bytes hookData)`
	 */
	static readonly dummySignature: string = encodeAbiParameters(
		["bytes32", "bytes", "bytes"],
		[
			ROOT_KEY_HASH,
			"0xd2614025fc173b86704caf37b2fb447f7618101a0d31f5f304c777024cef38a060a29ee43fcf0c46f9107d4f670b8a85c2c017a1fe9e4af891f24f0be6ba5d671c",
			"0x",
		],
	);

	/**
	 * Create a dummy WebAuthn signature for gas estimation with passkey signing.
	 * The key hash must correspond to a key that is registered on the account.
	 * For an unregistered key the account's `validateUserOp` reports a
	 * signature failure early instead of reverting, so the estimate comes back
	 * too low rather than failing.
	 *
	 * @param keyHash - The key hash of a registered passkey (from {@link getKeyHash})
	 * @returns A dummy signature suitable for passing as `dummySignature` override
	 */
	public static createDummyWebAuthnSignature(keyHash: string): string {
		const dummyClientDataJSON =
			'{"type":"webauthn.get","challenge":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","origin":"https://example.com","crossOrigin":false}';
		const challengeIndex = BigInt(dummyClientDataJSON.indexOf('"challenge":"'));
		const typeIndex = BigInt(dummyClientDataJSON.indexOf('"type":"webauthn.get"'));
		return encodeAbiParameters(
			["bytes32", "bytes", "bytes"],
			[
				keyHash,
				encodeAbiParameters(
					["(bytes,string,uint256,uint256,uint256,uint256)"],
					[
						[
							"0x49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d97630500000000",
							dummyClientDataJSON,
							challengeIndex,
							typeIndex,
							BigInt("0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0"),
							BigInt("0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0"),
						],
					],
				),
				"0x",
			],
		);
	}

	/**
	 * Wrap a raw signature in Calibur's signature format:
	 * `abi.encode(bytes32 keyHash, bytes signature, bytes hookData)`.
	 *
	 * Use this when signing externally (e.g., with viem, hardware wallet, MPC)
	 * to avoid manually ABI-encoding the wrapped signature.
	 *
	 * @param keyHash - The key hash (use ROOT_KEY_HASH `0x00...00` for the EOA's root key)
	 * @param rawSignature - The raw signature, hex-encoded. For a secp256k1 key
	 *   this is the 65-byte ECDSA signature over the userOpHash. For a raw
	 *   P-256 key ({@link createP256Key}) it is `abi.encode(uint256 r, uint256 s)`
	 *   of a signature over `sha256(userOpHash)`.
	 * @param hookData - Optional hook data (default: "0x")
	 * @returns Hex-encoded wrapped signature ready for `userOp.signature`
	 */
	public static wrapSignature(keyHash: string, rawSignature: string, hookData = "0x"): string {
		return encodeAbiParameters(["bytes32", "bytes", "bytes"], [keyHash, rawSignature, hookData]);
	}

	/**
	 * Format a raw EIP-712 signature (from `signTypedData` over the payload
	 * returned by {@link getUserOperationEip712Data}) into Calibur's
	 * `userOp.signature` layout. Provided for API parity with Safe's
	 * `formatEip712SingleSignatureToUseroperationSignature`.
	 *
	 * Under EntryPoint v0.8 / v0.9 the userOpHash IS the EIP-712 digest of
	 * the PackedUserOperation, so a raw-hash signature and a typed-data
	 * signature are byte-identical for deterministic-ECDSA signers; this
	 * method is therefore equivalent to {@link wrapSignature} with the same
	 * `keyHash` / `hookData`. The default `keyHash` is the root-key hash
	 * (`bytes32(0)`), which selects the EOA's own secp256k1 key.
	 *
	 * @param signature - Raw ECDSA signature (65 bytes, hex-encoded) from
	 *   `signTypedData` over the payload from {@link getUserOperationEip712Data}
	 * @param overrides - Optional `keyHash` / `hookData` overrides
	 * @returns Hex-encoded wrapped signature ready for `userOp.signature`
	 */
	public static formatEip712SingleSignatureToUseroperationSignature(
		signature: string,
		overrides: CaliburSignatureOverrides = {},
	): string {
		const keyHash = overrides.keyHash ?? ROOT_KEY_HASH;
		const hookData = overrides.hookData ?? "0x";
		return Calibur7702Account.wrapSignature(keyHash, signature, hookData);
	}

	/** The EntryPoint contract address this account targets */
	readonly entrypointAddress: string;
	/** The Calibur singleton (delegatee) contract address */
	readonly delegateeAddress: string;

	/**
	 * Create a new Calibur7702Account instance for an existing EOA.
	 * @param accountAddress - The EOA address that will be (or already is) delegated via EIP-7702
	 * @param overrides - Optional overrides for entrypoint and delegatee addresses
	 * @param overrides.entrypointAddress - Custom EntryPoint address (defaults to EntryPoint v0.8)
	 * @param overrides.delegateeAddress - Custom Calibur singleton address
	 */
	constructor(
		accountAddress: string,
		overrides: {
			entrypointAddress?: string;
			delegateeAddress?: string;
		} = {},
	) {
		super(accountAddress);
		this.entrypointAddress = overrides.entrypointAddress ?? ENTRYPOINT_V8;
		this.delegateeAddress = overrides.delegateeAddress ?? DEFAULT_SINGLETON_ADDRESS;
	}

	/**
	 * Compute the UserOperation hash for this account's EntryPoint.
	 * Convenience wrapper around the standalone `createUserOperationHash` that
	 * automatically uses this account's EntryPoint address.
	 *
	 * @param userOperation - The UserOperation to hash
	 * @param chainId - Target chain ID
	 * @returns The UserOperation hash as a hex string
	 */
	public getUserOperationHash(userOperation: UserOperationV8, chainId: bigint): string {
		return createUserOperationHash(userOperation, this.entrypointAddress, chainId);
	}

	/**
	 * Build the EIP-712 typed data payload for a UserOperation under the
	 * EntryPoint v0.8 / v0.9 domain. Useful for wallets that can only sign
	 * typed data (`eth_signTypedData_v4`) — the digest of the returned payload
	 * equals the `userOpHash`, so a typed-data signature over it produces a
	 * wrapped Calibur signature that validates against the same hash on-chain.
	 *
	 * Intended for the secp256k1 key path (root key or any registered
	 * secondary secp256k1 key), since `eth_signTypedData_v4` only produces
	 * secp256k1 signatures. P-256 and WebAuthn-P256 keys sign with their
	 * own primitives — for those, start from {@link getUserOperationEip712Hash}
	 * (the digest); see there for how each key type signs it.
	 *
	 * @param userOperation - Unsigned UserOperation to wrap
	 * @param chainId - Target chain ID
	 * @param overrides - Override the entrypoint address (defaults to EntryPoint v0.8)
	 * @returns EIP-712 {@link TypedData} payload ready for `signTypedData`
	 * @throws {AbstractionKitError} if the target EntryPoint is not v0.8 / v0.9.
	 */
	public static getUserOperationEip712Data(
		userOperation: UserOperationV8 | UserOperationV9,
		chainId: bigint,
		overrides: { entrypointAddress?: string } = {},
	): TypedData {
		const entrypointAddress = overrides.entrypointAddress ?? ENTRYPOINT_V8;
		return getUserOperationEip712DataV8V9(userOperation, entrypointAddress, chainId);
	}

	/**
	 * Compute the EIP-712 digest of a UserOperation under the EntryPoint
	 * v0.8 / v0.9 domain. For these EntryPoints this digest IS the
	 * `userOpHash`; the wrapped Calibur signature is verified against this
	 * hash on-chain.
	 *
	 * This is the value every Calibur key type signs, but not all of them
	 * sign it directly. A secp256k1 key signs this digest. For a raw P-256
	 * key the contract verifies against `sha256(digest)`, which is what a
	 * P-256 signer that hashes its input with SHA-256 (e.g. WebCrypto ECDSA)
	 * produces when given the 32 digest bytes. A WebAuthn key signs its own
	 * client data, with this digest as the challenge.
	 *
	 * @param userOperation - Unsigned UserOperation to hash
	 * @param chainId - Target chain ID
	 * @param overrides - Override the entrypoint address (defaults to EntryPoint v0.8)
	 * @returns The EIP-712 digest as a hex string
	 * @throws {AbstractionKitError} if the target EntryPoint is not v0.8 / v0.9.
	 */
	public static getUserOperationEip712Hash(
		userOperation: UserOperationV8 | UserOperationV9,
		chainId: bigint,
		overrides: { entrypointAddress?: string } = {},
	): string {
		const entrypointAddress = overrides.entrypointAddress ?? ENTRYPOINT_V8;
		return getUserOperationEip712HashV8V9(userOperation, entrypointAddress, chainId);
	}

	// ─── CallData Encoding ───────────────────────────────────────────────

	/**
	 * Encode calldata for `executeUserOp(PackedUserOperation,bytes32)` with BatchedCall format.
	 * All transactions (even single ones) go through the same BatchedCall path.
	 *
	 * @param transactions - One or more transactions to encode
	 * @param revertOnFailure - Whether to revert the entire batch if any call fails (default: true)
	 * @returns Encoded calldata for the executeUserOp function
	 */
	public static createAccountCallData(
		transactions: SimpleMetaTransaction[],
		revertOnFailure = true,
	): string {
		const calls = transactions.map((tx) => [tx.to, tx.value, tx.data]);
		// BatchedCall struct { Call[] calls; bool revertOnFailure; }
		// Solidity's abi.decode(data, (BatchedCall)) expects a single struct/tuple
		// parameter, which has an extra offset layer compared to two separate args.
		const batchedCallEncoded = encodeAbiParameters(
			["((address,uint256,bytes)[],bool)"],
			[[calls, revertOnFailure]],
		);
		return EXECUTE_USER_OP_SELECTOR + batchedCallEncoded.slice(2);
	}

	// ─── UserOperation Lifecycle ─────────────────────────────────────────

	/**
	 * Build an unsigned {@link UserOperationV8} from one or more transactions.
	 * Determines nonce, fetches gas prices, estimates gas limits, and
	 * optionally includes EIP-7702 authorization. All auto-determined
	 * values can be overridden.
	 *
	 * @param transactions - One or more transactions to encode into callData
	 * @param providerRpc - JSON-RPC endpoint for nonce and gas price queries
	 * @param bundlerRpc - Bundler RPC endpoint for gas estimation
	 * @param overrides - Optional overrides for gas, nonce, and EIP-7702 auth fields
	 * @returns A promise resolving to an unsigned {@link UserOperationV8}
	 */
	public async createUserOperation(
		transactions: SimpleMetaTransaction[],
		providerRpc?: string | Transport | JsonRpcNode,
		bundlerRpc?: string | Transport | Bundler,
		overrides: CaliburCreateUserOperationOverrides = {},
	): Promise<UserOperationV8> {
		if (transactions.length < 1) {
			throw new RangeError("There should be at least one transaction");
		}
		// Reject bad input before any RPC call starts. A request left running
		// behind a synchronous throw rejects with nobody listening, which Node
		// reports as an unhandled rejection even though the caller caught the
		// error that was thrown.
		if (typeof overrides.maxFeePerGas === "bigint" && overrides.maxFeePerGas < 0n) {
			throw new RangeError("maxFeePerGas override can't be negative");
		}
		if (typeof overrides.maxPriorityFeePerGas === "bigint" && overrides.maxPriorityFeePerGas < 0n) {
			throw new RangeError("maxPriorityFeePerGas override can't be negative");
		}
		if (
			overrides.eip7702Auth != null &&
			overrides.eip7702Auth.nonce == null &&
			providerRpc == null
		) {
			throw new AbstractionKitError(
				"BAD_DATA",
				"providerRpc can't be null if eoaDelegatorNonce is not overridden",
			);
		}
		if (overrides.eip7702Auth != null) {
			const yParity = overrides.eip7702Auth.yParity ?? "0x0";
			if (yParity !== "0x0" && yParity !== "0x00" && yParity !== "0x1" && yParity !== "0x01") {
				throw new AbstractionKitError(
					"BAD_DATA",
					"invalid yParity value for eoaDelegatorSignature. " + "must be '0x0' or '0x1'",
				);
			}
		}
		if (typeof overrides.preVerificationGas === "bigint" && overrides.preVerificationGas < 0n) {
			throw new RangeError("preVerificationGas override can't be negative");
		}
		if (typeof overrides.verificationGasLimit === "bigint" && overrides.verificationGasLimit < 0n) {
			throw new RangeError("verificationGasLimit override can't be negative");
		}
		if (typeof overrides.callGasLimit === "bigint" && overrides.callGasLimit < 0n) {
			throw new RangeError("callGasLimit override can't be negative");
		}
		const skipGasEstimation = overrides.skipGasEstimation ?? false;
		const estimateGas =
			!skipGasEstimation &&
			(overrides.preVerificationGas == null ||
				overrides.verificationGasLimit == null ||
				overrides.callGasLimit == null);
		if (estimateGas && bundlerRpc == null) {
			throw new AbstractionKitError(
				"BAD_DATA",
				"bundlerRpc can't be null if preVerificationGas," +
					"verificationGasLimit and callGasLimit are not overridden",
			);
		}

		let nonce: bigint | null = null;
		let nonceOp: Promise<bigint> | null = null;

		if (overrides.nonce == null) {
			if (providerRpc != null) {
				nonceOp = fetchAccountNonce(providerRpc, this.entrypointAddress, this.accountAddress);
			} else {
				throw new AbstractionKitError(
					"BAD_DATA",
					"providerRpc can't be null if nonce is not overridden",
				);
			}
		} else {
			nonce = overrides.nonce;
		}

		let maxFeePerGas = BaseUserOperationDummyValues.maxFeePerGas;
		let maxPriorityFeePerGas = BaseUserOperationDummyValues.maxPriorityFeePerGas;

		let gasPriceOp: Promise<[bigint, bigint]> | null = null;
		if (overrides.maxFeePerGas == null || overrides.maxPriorityFeePerGas == null) {
			gasPriceOp = handlefetchGasPrice(
				providerRpc,
				overrides.polygonGasStation,
				overrides.gasLevel,
			);
		}

		let eip7702AuthChainId: bigint | null = null;
		let eip7702AuthAddress: string | null = null;
		let eip7702AuthNonce: bigint | null = null;

		if (overrides.eip7702Auth != null) {
			eip7702AuthChainId = overrides.eip7702Auth.chainId;
			eip7702AuthAddress = overrides.eip7702Auth.address ?? this.delegateeAddress;
			eip7702AuthNonce = overrides.eip7702Auth.nonce ?? null;
		}

		// When eip7702Auth is provided, check if already delegated in parallel.
		// If already delegated to the target, skip the authorization.
		let skipEip7702Auth = false;
		let delegationCheckOp: Promise<string | null> | null = null;
		if (overrides.eip7702Auth != null && providerRpc != null) {
			delegationCheckOp = JsonRpcNode.from(providerRpc)
				.getDelegatedAddress(this.accountAddress)
				.catch(() => null);
		}

		if (overrides.eip7702Auth != null && eip7702AuthNonce == null) {
			let eip7702AuthNonceOp: Promise<JsonRpcResult>;
			if (providerRpc != null) {
				eip7702AuthNonceOp = sendJsonRpcRequest(providerRpc, "eth_getTransactionCount", [
					this.accountAddress,
					"latest",
				]);
			} else {
				throw new AbstractionKitError(
					"BAD_DATA",
					"providerRpc can't be null if eoaDelegatorNonce " + "is not overridden",
				);
			}

			const ops: Promise<unknown>[] = [eip7702AuthNonceOp];
			if (nonceOp != null) ops.push(nonceOp);
			if (gasPriceOp != null) ops.push(gasPriceOp);
			if (delegationCheckOp != null) ops.push(delegationCheckOp);

			const values = await Promise.all(ops);
			let idx = 0;
			eip7702AuthNonce = BigInt(values[idx++] as string);
			if (nonceOp != null) nonce = values[idx++] as bigint;
			if (gasPriceOp != null)
				[maxFeePerGas, maxPriorityFeePerGas] = values[idx++] as [bigint, bigint];
			if (delegationCheckOp != null) {
				const delegatedTo = values[idx++] as string | null;
				if (
					delegatedTo != null &&
					delegatedTo.toLowerCase() === (eip7702AuthAddress as string).toLowerCase()
				) {
					skipEip7702Auth = true;
				}
			}
		} else if (overrides.eip7702Auth != null) {
			const ops: Promise<unknown>[] = [];
			if (nonceOp != null) ops.push(nonceOp);
			if (gasPriceOp != null) ops.push(gasPriceOp);
			if (delegationCheckOp != null) ops.push(delegationCheckOp);

			if (ops.length > 0) {
				const values = await Promise.all(ops);
				let idx = 0;
				if (nonceOp != null) nonce = values[idx++] as bigint;
				if (gasPriceOp != null)
					[maxFeePerGas, maxPriorityFeePerGas] = values[idx++] as [bigint, bigint];
				if (delegationCheckOp != null) {
					const delegatedTo = values[idx++] as string | null;
					if (
						delegatedTo != null &&
						delegatedTo.toLowerCase() === (eip7702AuthAddress as string).toLowerCase()
					) {
						skipEip7702Auth = true;
					}
				}
			}
		} else {
			if (gasPriceOp != null && nonceOp != null) {
				await Promise.all([nonceOp, gasPriceOp]).then((values) => {
					nonce = values[0];
					[maxFeePerGas, maxPriorityFeePerGas] = values[1];
				});
			} else if (gasPriceOp != null) {
				[maxFeePerGas, maxPriorityFeePerGas] = await gasPriceOp;
			} else if (nonceOp != null) {
				nonce = await nonceOp;
			}
		}

		maxFeePerGas =
			overrides.maxFeePerGas ??
			BigInt(
				Math.floor(
					Number(maxFeePerGas) * (((overrides.maxFeePerGasPercentageMultiplier ?? 0) + 100) / 100),
				),
			);
		maxPriorityFeePerGas =
			overrides.maxPriorityFeePerGas ??
			BigInt(
				Math.floor(
					Number(maxPriorityFeePerGas) *
						(((overrides.maxPriorityFeePerGasPercentageMultiplier ?? 0) + 100) / 100),
				),
			);

		if (nonce == null) {
			throw new RangeError("failed to determine nonce");
		} else if (nonce < 0n) {
			throw new RangeError("nonce can't be negative");
		}

		let callData = "0x" as string;
		if (overrides.callData == null) {
			callData = Calibur7702Account.createAccountCallData(
				transactions,
				overrides.revertOnFailure ?? true,
			);
		} else {
			callData = overrides.callData;
		}

		const pmFields = overrides.paymasterFields;
		let userOperation: UserOperationV8;
		if (overrides.eip7702Auth != null && !skipEip7702Auth) {
			// validated before the RPC calls
			const yParity = overrides.eip7702Auth.yParity ?? "0x0";

			const authorization: Authorization7702Hex = {
				chainId: bigintToHex(eip7702AuthChainId as bigint),
				address: eip7702AuthAddress as string,
				nonce: bigintToHex(eip7702AuthNonce as bigint),
				yParity: yParity,
				r:
					overrides.eip7702Auth.r ??
					"0x4277ba564d2c138823415df0ec8e8f97f30825056d54ec5128a8b29ec2dd81b2",
				s:
					overrides.eip7702Auth.s ??
					"0x1075a1bec7f59848cca899ece93075199cd2aabceb0654b9ae00b881a30044cd",
			};
			userOperation = {
				...BaseUserOperationDummyValues,
				sender: this.accountAddress,
				nonce: nonce,
				callData: callData,
				maxFeePerGas: maxFeePerGas,
				maxPriorityFeePerGas: maxPriorityFeePerGas,
				factory: "0x7702",
				factoryData: null,
				paymaster: pmFields?.paymaster ?? null,
				paymasterVerificationGasLimit: pmFields?.paymasterVerificationGasLimit ?? null,
				paymasterPostOpGasLimit: pmFields?.paymasterPostOpGasLimit ?? null,
				paymasterData: pmFields?.paymasterData ?? null,
				eip7702Auth: authorization,
			};
		} else {
			userOperation = {
				...BaseUserOperationDummyValues,
				sender: this.accountAddress,
				nonce: nonce,
				callData: callData,
				maxFeePerGas: maxFeePerGas,
				maxPriorityFeePerGas: maxPriorityFeePerGas,
				factory: null,
				factoryData: null,
				paymaster: pmFields?.paymaster ?? null,
				paymasterVerificationGasLimit: pmFields?.paymasterVerificationGasLimit ?? null,
				paymasterPostOpGasLimit: pmFields?.paymasterPostOpGasLimit ?? null,
				paymasterData: pmFields?.paymasterData ?? null,
				eip7702Auth: null,
			};
		}

		let preVerificationGas = BaseUserOperationDummyValues.preVerificationGas;
		let verificationGasLimit = BaseUserOperationDummyValues.verificationGasLimit;
		let callGasLimit = BaseUserOperationDummyValues.callGasLimit;

		if (estimateGas) {
			// bundlerRpc was checked before the RPC calls
			if (bundlerRpc != null) {
				userOperation.callGasLimit = 0n;
				userOperation.verificationGasLimit = 0n;
				userOperation.preVerificationGas = 0n;
				const inputMaxFeePerGas = userOperation.maxFeePerGas;
				const inputMaxPriorityFeePerGas = userOperation.maxPriorityFeePerGas;
				userOperation.maxFeePerGas = 0n;
				userOperation.maxPriorityFeePerGas = 0n;

				const userOperationToEstimate: UserOperationV8 = { ...userOperation };
				userOperationToEstimate.signature =
					overrides.dummySignature ?? Calibur7702Account.dummySignature;

				const bundler = Bundler.from(bundlerRpc);
				const estimation = await bundler.estimateUserOperationGas(
					userOperationToEstimate,
					this.entrypointAddress,
					overrides.state_override_set,
				);

				preVerificationGas = BigInt(estimation.preVerificationGas);
				verificationGasLimit = BigInt(estimation.verificationGasLimit);
				callGasLimit = BigInt(estimation.callGasLimit);
				// Headroom on top of the bundler's estimate, which is taken
				// with a dummy signature. For a secp256k1 key the dummy is
				// recovered like a real signature, so the estimate already
				// includes that cost. A dummy WebAuthn signature fails before
				// the P-256 check runs; where the chain has the P-256
				// precompile (RIP-7212 / EIP-7951) this margin covers the
				// difference. On a chain without it the check runs in the
				// contract and costs far more: raise
				// `verificationGasLimitPercentageMultiplier` or set
				// `verificationGasLimit` there.
				verificationGasLimit += 55_000n;

				userOperation.maxFeePerGas = inputMaxFeePerGas;
				userOperation.maxPriorityFeePerGas = inputMaxPriorityFeePerGas;
			} else {
				throw new AbstractionKitError(
					"BAD_DATA",
					"bundlerRpc can't be null if preVerificationGas," +
						"verificationGasLimit and callGasLimit are not overridden",
				);
			}
		}

		userOperation.preVerificationGas =
			overrides.preVerificationGas ??
			BigInt(
				Math.floor(
					Number(preVerificationGas) *
						(((overrides.preVerificationGasPercentageMultiplier ?? 0) + 100) / 100),
				),
			);

		userOperation.verificationGasLimit =
			overrides.verificationGasLimit ??
			BigInt(
				Math.floor(
					Number(verificationGasLimit) *
						(((overrides.verificationGasLimitPercentageMultiplier ?? 0) + 100) / 100),
				),
			);

		userOperation.callGasLimit =
			overrides.callGasLimit ??
			BigInt(
				Math.floor(
					Number(callGasLimit) * (((overrides.callGasLimitPercentageMultiplier ?? 0) + 100) / 100),
				),
			);

		// Set the dummy signature so paymaster sponsorship calls can simulate
		// validateUserOp (Calibur's signature decoder rejects empty signatures).
		userOperation.signature = overrides.dummySignature ?? Calibur7702Account.dummySignature;

		return userOperation;
	}

	/**
	 * Sign a UserOperation with a private key.
	 * Computes the UserOperation hash and wraps the ECDSA signature in
	 * Calibur's format: `abi.encode(keyHash, ecdsaSig, hookData)`.
	 *
	 * By default signs with the root key. To sign with a registered
	 * secondary key, pass its key hash via `overrides.keyHash`.
	 *
	 * @param userOperation - The UserOperation to sign
	 * @param privateKey - Hex-encoded private key
	 * @param chainId - Target chain ID
	 * @param overrides - Optional overrides (keyHash for secondary keys, hookData)
	 * @returns Hex-encoded wrapped signature
	 *
	 * @example
	 * // Sign with root key
	 * userOp.signature = account.signUserOperation(userOp, privateKey, chainId);
	 *
	 * // Sign with a registered secondary key
	 * userOp.signature = account.signUserOperation(userOp, privateKey, chainId, { keyHash });
	 */
	public signUserOperation(
		userOperation: UserOperationV8,
		privateKey: string,
		chainId: bigint,
		overrides: CaliburSignatureOverrides = {},
	): string {
		const userOperationHash = createUserOperationHash(
			userOperation,
			this.entrypointAddress,
			chainId,
		);
		const keyHash = overrides.keyHash ?? ROOT_KEY_HASH;
		const hookData = overrides.hookData ?? "0x";
		const ecdsaSig = signHash(privateKey, userOperationHash).serialized;
		return Calibur7702Account.wrapSignature(keyHash, ecdsaSig, hookData);
	}

	/**
	 * Schemes Calibur accepts from a Signer. EntryPoint v0.8/v0.9 introduced
	 * an EIP-712 domain at the EntryPoint contract, and the userOpHash IS the
	 * EIP-712 digest of the PackedUserOperation under that domain — so signing
	 * the typed data and signing the raw hash produce signatures that verify
	 * against the same `userOpHash` (and recover to the same signer address).
	 * Deterministic-ECDSA signers (ethers, viem, MetaMask) yield byte-identical
	 * bytes; signers that differ in `s` / `v` normalization still validate the
	 * same on-chain.
	 *
	 * `typedData` is listed first so JSON-RPC wallets that can only sign typed
	 * data work without a separate code path; `hash` remains a valid fallback
	 * for local-key signers.
	 */
	public static readonly ACCEPTED_SIGNING_SCHEMES: readonly SigningScheme[] = ["typedData", "hash"];

	/**
	 * Sign a UserOperation with an {@link ExternalSigner}. The signer can implement
	 * either `signTypedData` (preferred — JSON-RPC wallets, viem `WalletClient`)
	 * or `signHash` (local keys, hardware wallets). Both schemes produce
	 * signatures that validate against the same `userOpHash` because the
	 * v0.8 / v0.9 userOpHash IS the EIP-712 digest of the PackedUserOperation
	 * (deterministic-ECDSA signers yield byte-identical bytes).
	 *
	 * Signers that implement neither method fail offline with an actionable
	 * error.
	 */
	public async signUserOperationWithSigner(
		userOperation: UserOperationV8,
		signer: ExternalSigner,
		chainId: bigint,
		overrides: CaliburSignatureOverrides = {},
	): Promise<string> {
		const scheme = pickScheme(signer, Calibur7702Account.ACCEPTED_SIGNING_SCHEMES, {
			accountName: "Calibur (EIP-712 typed data or raw ECDSA over userOpHash)",
			signerIndex: 0,
		});
		const hash = createUserOperationHash(
			userOperation,
			this.entrypointAddress,
			chainId,
		) as `0x${string}`;
		const context: SignContext<UserOperationV8> = {
			userOperation,
			chainId,
			entryPoint: this.entrypointAddress,
		};
		const typedData =
			scheme === "typedData"
				? Calibur7702Account.getUserOperationEip712Data(userOperation, chainId, {
						entrypointAddress: this.entrypointAddress,
					})
				: undefined;
		const signature = await invokeSigner(signer, scheme, { hash, typedData, context });
		const keyHash = overrides.keyHash ?? ROOT_KEY_HASH;
		const hookData = overrides.hookData ?? "0x";
		return Calibur7702Account.wrapSignature(keyHash, signature, hookData);
	}

	/**
	 * Format a WebAuthn (passkey) assertion into Calibur's signature format.
	 * The challenge for the WebAuthn assertion should be `abi.encode(userOpHash)`.
	 *
	 * @param keyHash - The key hash of the registered passkey (from {@link getKeyHash})
	 * @param webAuthnAuth - WebAuthn assertion data from the browser
	 * @param overrides - Optional signature overrides (e.g., hookData)
	 * @returns Hex-encoded wrapped signature
	 */
	public formatWebAuthnSignature(
		keyHash: string,
		webAuthnAuth: WebAuthnSignatureData,
		overrides: CaliburSignatureOverrides = {},
	): string {
		const hookData = overrides.hookData ?? "0x";

		// Encode as a struct/tuple — Calibur decodes with:
		//   abi.decode(signature, (WebAuthn.WebAuthnAuth))
		// which expects struct-wrapped encoding (extra offset for dynamic tuple).
		const webAuthnEncoded = encodeAbiParameters(
			["(bytes,string,uint256,uint256,uint256,uint256)"],
			[
				[
					webAuthnAuth.authenticatorData,
					webAuthnAuth.clientDataJSON,
					webAuthnAuth.challengeIndex,
					webAuthnAuth.typeIndex,
					webAuthnAuth.r,
					webAuthnAuth.s,
				],
			],
		);

		return encodeAbiParameters(["bytes32", "bytes", "bytes"], [keyHash, webAuthnEncoded, hookData]);
	}

	/**
	 * Submit a signed UserOperation to a bundler for on-chain inclusion.
	 *
	 * @param userOperation - The signed UserOperation to submit
	 * @param bundlerRpc - Bundler RPC endpoint
	 * @returns A {@link SendUseroperationResponse} that can be used to wait for inclusion
	 */
	public async sendUserOperation(
		userOperation: UserOperationV8,
		bundlerRpc: string | Transport | Bundler,
	): Promise<SendUseroperationResponse> {
		const bundler = Bundler.from(bundlerRpc);
		const sendUserOperationRes = await bundler.sendUserOperation(
			userOperation,
			this.entrypointAddress,
		);

		return new SendUseroperationResponse(sendUserOperationRes, bundler, this.entrypointAddress);
	}

	// ─── Key Helpers (static) ────────────────────────────────────────────

	/**
	 * Create a secp256k1 key descriptor from an Ethereum address.
	 * @param address - The Ethereum address (EOA public address)
	 * @returns A {@link CaliburKey} with type Secp256k1
	 */
	public static createSecp256k1Key(address: string): CaliburKey {
		return {
			keyType: CaliburKeyType.Secp256k1,
			publicKey: encodeAbiParameters(["address"], [address]),
		};
	}

	/**
	 * Create a WebAuthn P-256 key descriptor from public key coordinates.
	 *
	 * Post-quantum notice: this key signs with P-256, which is not post-quantum.
	 * Existing accounts keep working. Replacing this key does not make the
	 * account post-quantum: the EOA's root key (ECDSA) keeps full control. See
	 * https://docs.candide.dev/wallet/plugins/passkeys/#passkeys-and-post-quantum-security
	 *
	 * @param x - The x coordinate of the P-256 public key
	 * @param y - The y coordinate of the P-256 public key
	 * @returns A {@link CaliburKey} with type WebAuthnP256
	 */
	public static createWebAuthnP256Key(x: bigint, y: bigint): CaliburKey {
		return {
			keyType: CaliburKeyType.WebAuthnP256,
			publicKey: encodeAbiParameters(["uint256", "uint256"], [x, y]),
		};
	}

	/**
	 * Create a raw P-256 key descriptor from public key coordinates.
	 *
	 * Post-quantum notice: this key signs with P-256, which is not post-quantum.
	 * Existing accounts keep working. Replacing this key does not make the
	 * account post-quantum: the EOA's root key (ECDSA) keeps full control. See
	 * https://docs.candide.dev/wallet/plugins/passkeys/#passkeys-and-post-quantum-security
	 *
	 * @param x - The x coordinate of the P-256 public key
	 * @param y - The y coordinate of the P-256 public key
	 * @returns A {@link CaliburKey} with type P256
	 */
	public static createP256Key(x: bigint, y: bigint): CaliburKey {
		return {
			keyType: CaliburKeyType.P256,
			publicKey: encodeAbiParameters(["uint256", "uint256"], [x, y]),
		};
	}

	/**
	 * Compute the key hash for a Calibur key.
	 * Uses double hashing: `keccak256(abi.encode(uint8 keyType, bytes32 keccak256(publicKey)))`.
	 *
	 * @param key - The key to hash
	 * @returns The key hash as a bytes32 hex string
	 */
	public static getKeyHash(key: CaliburKey): string {
		const innerHash = keccak256(key.publicKey);
		const encoded = encodeAbiParameters(["uint8", "bytes32"], [key.keyType, innerHash]);
		return keccak256(encoded);
	}

	/**
	 * Pack key settings into a single uint256 value.
	 * Layout: `(isAdmin << 200) | (expiration << 160) | hook`
	 *
	 * @param settings - The key settings to pack
	 * @returns The packed settings as a bigint
	 */
	public static packKeySettings(settings: CaliburKeySettings): bigint {
		const hook = BigInt(settings.hook ?? ZeroAddress);
		const expiration = BigInt(settings.expiration ?? 0);
		const isAdmin = settings.isAdmin ? 1n : 0n;
		if (expiration < 0n || expiration >= 1n << 40n) {
			// the on-chain field is uint40; an oversized value (e.g. a millisecond
			// timestamp) would bleed into the isAdmin bit at position 200
			throw new RangeError(
				"expiration must be a unix timestamp in seconds that fits in 40 bits, " +
					`got ${expiration}. Did you pass milliseconds instead of seconds?`,
			);
		}
		if (hook < 0n || hook >= 1n << 160n) {
			throw new RangeError("hook must be a valid 20-byte address.");
		}
		return (isAdmin << 200n) | (expiration << 160n) | hook;
	}

	/**
	 * Unpack a uint256 settings value into a {@link CaliburKeySettingsResult} object.
	 *
	 * @param packed - The packed settings value
	 * @returns Parsed key settings with all fields populated
	 */
	public static unpackKeySettings(packed: bigint): CaliburKeySettingsResult {
		const hook = `0x${(packed & ((1n << 160n) - 1n)).toString(16).padStart(40, "0")}`;
		const expiration = Number((packed >> 160n) & ((1n << 40n) - 1n));
		const isAdmin = ((packed >> 200n) & 1n) === 1n;
		return { hook, expiration, isAdmin };
	}

	// ─── Key Management (static, return SimpleMetaTransaction) ───────────

	/**
	 * Create meta-transactions to register a new key on the Calibur account.
	 * Returns **two transactions**: `[register, update]`. Both must be included
	 * in the same UserOperation.
	 *
	 * **Safety guardrail:** This method does not register admin keys. Passing
	 * `isAdmin: true` throws; developers who need admin keys must encode the
	 * calldata themselves.
	 *
	 * @param key - The key to register
	 * @param settings - Optional key settings (`isAdmin: true` is rejected)
	 * @throws AbstractionKitError with code "BAD_DATA" if `settings.isAdmin` is true
	 * @returns A tuple of exactly two {@link SimpleMetaTransaction}s: [registerTx, updateTx].
	 *          Both must be included in the same UserOperation.
	 */
	public static createRegisterKeyMetaTransactions(
		key: CaliburKey,
		settings: CaliburKeySettings = {},
	): [SimpleMetaTransaction, SimpleMetaTransaction] {
		if (settings.isAdmin === true) {
			throw new AbstractionKitError(
				"BAD_DATA",
				"createRegisterKeyMetaTransactions does not allow setting " +
					"isAdmin to true. Encode the calldata manually for admin keys.",
			);
		}


		// Register: register((uint8 keyType, bytes publicKey))
		const registerCallData =
			REGISTER_SELECTOR +
			encodeAbiParameters(["(uint8,bytes)"], [[key.keyType, key.publicKey]]).slice(2);

		// Update: update(bytes32 keyHash, uint256 packedSettings)
		const safeSettings: CaliburKeySettings = {
			...settings,
			isAdmin: false,
		};
		const keyHash = Calibur7702Account.getKeyHash(key);
		const packedSettings = Calibur7702Account.packKeySettings(safeSettings);
		const updateCallData =
			UPDATE_SELECTOR + encodeAbiParameters(["bytes32", "uint256"], [keyHash, packedSettings]).slice(2);

		return [
			{ to: ZeroAddress, value: 0n, data: registerCallData },
			{ to: ZeroAddress, value: 0n, data: updateCallData },
		] as [SimpleMetaTransaction, SimpleMetaTransaction];
	}

	/**
	 * Create a meta-transaction to revoke a key from the Calibur account.
	 *
	 * @param keyHash - The key hash to revoke
	 * @returns A {@link SimpleMetaTransaction} that calls `revoke(bytes32)`
	 */
	public static createRevokeKeyMetaTransaction(keyHash: string): SimpleMetaTransaction {
		const callData = REVOKE_SELECTOR + encodeAbiParameters(["bytes32"], [keyHash]).slice(2);

		return { to: ZeroAddress, value: 0n, data: callData };
	}

	/**
	 * Create meta-transactions to revoke ALL registered keys on this account.
	 * Queries the on-chain key list and returns one `revoke(bytes32)` call per key.
	 *
	 * **Recommended before revoking EIP-7702 delegation** to prevent stale keys
	 * from becoming active again if the EOA re-delegates later.
	 *
	 * @param providerRpc - JSON-RPC endpoint to query registered keys
	 * @returns Array of {@link SimpleMetaTransaction}s — one revoke call per key.
	 *          Empty array if no keys are registered.
	 *
	 * @example
	 * ```typescript
	 * // Step 1: Revoke all keys (send as UserOp)
	 * const revokeTxs = await account.createRevokeAllKeysMetaTransactions(providerRpc);
	 * if (revokeTxs.length > 0) {
	 *     const userOp = await account.createUserOperation(revokeTxs, providerRpc, bundlerRpc);
	 *     userOp.signature = account.signUserOperation(userOp, privateKey, chainId);
	 *     const response = await account.sendUserOperation(userOp, bundlerRpc);
	 *     await response.included();
	 * }
	 *
	 * // Step 2: Revoke delegation
	 * const rawTx = await account.createRevokeDelegationRawTransaction(chainId, privateKey, providerRpc);
	 * ```
	 */
	public async createRevokeAllKeysMetaTransactions(
		providerRpc: string | Transport | JsonRpcNode,
	): Promise<SimpleMetaTransaction[]> {
		const keys = await this.getKeys(providerRpc);
		return keys.map((key) => {
			const keyHash = Calibur7702Account.getKeyHash(key);
			return Calibur7702Account.createRevokeKeyMetaTransaction(keyHash);
		});
	}

	/**
	 * Create a signed raw transaction that revokes EIP-7702 delegation,
	 * restoring this account to a plain EOA.
	 *
	 * **Recommended flow:** Call {@link createRevokeAllKeysMetaTransactions} first
	 * and send the cleanup UserOp, then call this method to revoke delegation.
	 * This prevents stale keys from reactivating if the EOA re-delegates later.
	 *
	 * @param chainId - Target chain ID
	 * @param eoaPrivateKey - The EOA's private key for signing
	 * @param providerRpc - JSON-RPC endpoint for nonce and gas price queries
	 * @param overrides - Optional overrides for transaction parameters
	 * @param overrides.nonce - Transaction nonce (fetched from provider if omitted)
	 * @param overrides.authorizationNonce - EIP-7702 authorization nonce (defaults to txNonce + 1)
	 * @param overrides.maxFeePerGas - Max fee per gas (fetched from provider if omitted)
	 * @param overrides.maxPriorityFeePerGas - Max priority fee per gas (fetched if omitted)
	 * @param overrides.gasLimit - Gas limit (defaults to 60,000)
	 * @returns Hex-encoded signed EIP-7702 type-4 transaction ready for `eth_sendRawTransaction`
	 * @throws {AbstractionKitError} If the account is not delegated or is delegated to a different address
	 *
	 * @example
	 * ```typescript
	 * const rawTx = await account.createRevokeDelegationRawTransaction(
	 *     11155111n, privateKey, providerRpc,
	 * );
	 * await sendJsonRpcRequest(providerRpc, "eth_sendRawTransaction", [rawTx]);
	 * ```
	 */
	public async createRevokeDelegationRawTransaction(
		chainId: bigint,
		eoaPrivateKey: string,
		providerRpc: string | Transport | JsonRpcNode,
		overrides: {
			nonce?: bigint;
			authorizationNonce?: bigint;
			maxFeePerGas?: bigint;
			maxPriorityFeePerGas?: bigint;
			gasLimit?: bigint;
		} = {},
	): Promise<string> {
		// Verify the private key matches this account
		const signerAddress = privateKeyToAddress(eoaPrivateKey);
		if (signerAddress.toLowerCase() !== this.accountAddress.toLowerCase()) {
			throw new AbstractionKitError(
				"BAD_DATA",
				`eoaPrivateKey does not match accountAddress (${this.accountAddress})`,
			);
		}

		// Verify delegation state before revoking
		const delegatedTo = await JsonRpcNode.from(providerRpc).getDelegatedAddress(this.accountAddress);
		if (delegatedTo === null) {
			throw new AbstractionKitError("BAD_DATA", "Account is not delegated — nothing to revoke");
		}
		if (delegatedTo.toLowerCase() !== this.delegateeAddress.toLowerCase()) {
			throw new AbstractionKitError(
				"BAD_DATA",
				"Account is delegated to a different address (" +
					delegatedTo +
					"), not " +
					this.delegateeAddress +
					" — use the correct account class to revoke",
			);
		}

		const results: {
			nonce?: bigint;
			maxFeePerGas?: bigint;
			maxPriorityFeePerGas?: bigint;
		} = {};

		// Build parallel fetch list
		const ops: Promise<void>[] = [];

		if (overrides.nonce == null) {
			ops.push(
				sendJsonRpcRequest(providerRpc, "eth_getTransactionCount", [
					this.accountAddress,
					"latest",
				]).then((v) => {
					results.nonce = BigInt(v as string);
				}),
			);
		}

		if (overrides.maxFeePerGas == null || overrides.maxPriorityFeePerGas == null) {
			ops.push(
				handlefetchGasPrice(providerRpc, undefined).then(([fee, tip]) => {
					results.maxFeePerGas = fee;
					results.maxPriorityFeePerGas = tip;
				}),
			);
		}

		if (ops.length > 0) await Promise.all(ops);

		const txNonce = overrides.nonce ?? results.nonce ?? 0n;
		const maxFeePerGas = overrides.maxFeePerGas ?? results.maxFeePerGas ?? 0n;
		const maxPriorityFeePerGas =
			overrides.maxPriorityFeePerGas ?? results.maxPriorityFeePerGas ?? 0n;

		// Authorization nonce = txNonce + 1 by default
		// (tx nonce is incremented before authorization processing in EIP-7702)
		const authNonce = overrides.authorizationNonce ?? txNonce + 1n;

		// Create undelegation authorization (delegates to address(0))
		const authHex = createRevokeDelegationAuthorization(chainId, authNonce, eoaPrivateKey);

		// Convert Authorization7702Hex -> Authorization7702 for raw tx builder
		const auth = {
			chainId: BigInt(authHex.chainId),
			address: authHex.address,
			nonce: BigInt(authHex.nonce),
			yParity: (BigInt(authHex.yParity) === 0n ? 0 : 1) as 0 | 1,
			r: BigInt(authHex.r),
			s: BigInt(authHex.s),
		};

		const gasLimit = overrides.gasLimit ?? 60_000n;

		return createAndSignEip7702RawTransaction(
			chainId,
			txNonce,
			maxPriorityFeePerGas,
			maxFeePerGas,
			gasLimit,
			this.accountAddress,
			0n,
			"0x",
			[],
			[auth],
			eoaPrivateKey,
		);
	}

	/**
	 * Create a meta-transaction to update settings for a registered key.
	 *
	 * **Safety guardrail:** Throws if `settings.isAdmin` is `true`.
	 * Developers who need admin keys must encode calldata themselves.
	 *
	 * @param keyHash - The key hash to update
	 * @param settings - New settings for the key
	 * @returns A {@link SimpleMetaTransaction} that calls `update(bytes32, uint256)`
	 * @throws {AbstractionKitError} If settings.isAdmin is true
	 */
	public static createUpdateKeySettingsMetaTransaction(
		keyHash: string,
		settings: CaliburKeySettings,
	): SimpleMetaTransaction {
		if (settings.isAdmin === true) {
			throw new AbstractionKitError(
				"BAD_DATA",
				"createUpdateKeySettingsMetaTransaction does not allow setting " +
					"isAdmin to true. Encode the calldata manually for admin keys.",
			);
		}

		const packedSettings = Calibur7702Account.packKeySettings(settings);
		const callData =
			UPDATE_SELECTOR + encodeAbiParameters(["bytes32", "uint256"], [keyHash, packedSettings]).slice(2);

		return { to: ZeroAddress, value: 0n, data: callData };
	}

	/**
	 * Create a meta-transaction to invalidate nonces up to a given value.
	 *
	 * This acts on Calibur's own nonce, the one its signed batched calls use.
	 * It does not touch the EntryPoint nonce that {@link getNonce} reads and
	 * UserOperations consume.
	 *
	 * @param newNonce - The new nonce value, laid out as `(key << 64) | sequence`
	 *   (all nonces of that key below the sequence are invalidated)
	 * @returns A {@link SimpleMetaTransaction} that calls `invalidateNonce(uint256)`
	 */
	public static createInvalidateNonceMetaTransaction(newNonce: bigint): SimpleMetaTransaction {
		const callData = INVALIDATE_NONCE_SELECTOR + encodeAbiParameters(["uint256"], [newNonce]).slice(2);

		return { to: ZeroAddress, value: 0n, data: callData };
	}

	// ─── Read Functions (instance, RPC calls) ────────────────────────────

	/**
	 * Check if this EOA is delegated to this account's singleton (delegatee).
	 * Returns `false` if not delegated at all or delegated to a different
	 * singleton. Use {@link JsonRpcNode.getDelegatedAddress} to get the raw
	 * delegatee address regardless of which singleton it is.
	 *
	 * @param providerRpc - JSON-RPC endpoint
	 * @returns True if the account is delegated to `this.delegateeAddress`
	 */
	public async isDelegatedToThisAccount(providerRpc: string | Transport | JsonRpcNode): Promise<boolean> {
		const address = await JsonRpcNode.from(providerRpc).getDelegatedAddress(this.accountAddress);
		if (address === null) return false;
		return address.toLowerCase() === this.delegateeAddress.toLowerCase();
	}

	/**
	 * Get the account nonce from the EntryPoint.
	 *
	 * @param providerRpc - JSON-RPC endpoint
	 * @param sequenceKey - Optional sequence key for parallel nonce channels (default: 0)
	 * @returns The fully constructed nonce `(sequenceKey << 64) | seq`
	 */
	public async getNonce(providerRpc: string | Transport | JsonRpcNode, sequenceKey = 0): Promise<bigint> {
		return fetchAccountNonce(providerRpc, this.entrypointAddress, this.accountAddress, sequenceKey);
	}

	/**
	 * Check if a key is registered on this account.
	 *
	 * @param providerRpc - JSON-RPC endpoint
	 * @param keyHash - The key hash to check
	 * @returns True if the key is registered
	 */
	public async isKeyRegistered(providerRpc: string | Transport | JsonRpcNode, keyHash: string): Promise<boolean> {
		const callData = IS_REGISTERED_SELECTOR + encodeAbiParameters(["bytes32"], [keyHash]).slice(2);

		const result = await sendJsonRpcRequest(providerRpc, "eth_call", [
			{
				from: ZeroAddress,
				to: this.accountAddress,
				data: callData,
			},
			"latest",
		]);

		if (typeof result === "string") {
			// An EOA that is not delegated has no code and answers "0x":
			// no key is registered there (getKeys returns [] for it too).
			if (result === "0x") return false;
			const decoded = decodeAbiParameters<[boolean]>(["bool"], result);
			return decoded[0];
		}
		throw new AbstractionKitError("BAD_DATA", "Unexpected response from isRegistered call");
	}

	/**
	 * Get the settings for a registered key.
	 *
	 * @param providerRpc - JSON-RPC endpoint
	 * @param keyHash - The key hash to query
	 * @returns Parsed {@link CaliburKeySettingsResult} with all fields populated
	 */
	public async getKeySettings(
		providerRpc: string | Transport | JsonRpcNode,
		keyHash: string,
	): Promise<CaliburKeySettingsResult> {
		const callData = GET_KEY_SETTINGS_SELECTOR + encodeAbiParameters(["bytes32"], [keyHash]).slice(2);

		const result = await sendJsonRpcRequest(providerRpc, "eth_call", [
			{
				from: ZeroAddress,
				to: this.accountAddress,
				data: callData,
			},
			"latest",
		]);

		if (typeof result === "string") {
			Calibur7702Account.ensureDelegatedCallResult(result, "getKeySettings");
			const decoded = decodeAbiParameters<[bigint]>(["uint256"], result);
			return Calibur7702Account.unpackKeySettings(BigInt(decoded[0]));
		}
		throw new AbstractionKitError("BAD_DATA", "Unexpected response from getKeySettings call");
	}

	/**
	 * Get the full key data for a registered key.
	 *
	 * @param providerRpc - JSON-RPC endpoint
	 * @param keyHash - The key hash to query
	 * @returns Parsed {@link CaliburKey}
	 */
	public async getKey(providerRpc: string | Transport | JsonRpcNode, keyHash: string): Promise<CaliburKey> {
		const callData = GET_KEY_SELECTOR + encodeAbiParameters(["bytes32"], [keyHash]).slice(2);

		const result = await sendJsonRpcRequest(providerRpc, "eth_call", [
			{
				from: ZeroAddress,
				to: this.accountAddress,
				data: callData,
			},
			"latest",
		]);

		if (typeof result === "string") {
			Calibur7702Account.ensureDelegatedCallResult(result, "getKey");
			const decoded = decodeAbiParameters<[[bigint, string]]>(["(uint8,bytes)"], result);
			const keyTuple = decoded[0];
			return {
				keyType: Number(keyTuple[0]) as CaliburKeyType,
				publicKey: keyTuple[1] as string,
			};
		}
		throw new AbstractionKitError("BAD_DATA", "Unexpected response from getKey call");
	}

	/**
	 * An `eth_call` to an EOA that is not delegated returns "0x". Decoding that
	 * fails with an opaque ABI error, so name the likely cause instead.
	 */
	private static ensureDelegatedCallResult(result: string, method: string): void {
		if (result === "0x") {
			throw new AbstractionKitError(
				"BAD_DATA",
				`${method} returned an empty result, the account is probably not delegated to Calibur yet.`,
			);
		}
	}

	/**
	 * Get all keys registered on this account.
	 * Iterates `keyCount()` + `keyAt(i)` to enumerate all keys.
	 *
	 * @param providerRpc - JSON-RPC endpoint
	 * @param overrides - Optional overrides
	 * @param overrides.blockNumber - Block number to query at. If omitted,
	 *        fetches the current block number once and uses it for all reads.
	 * @returns Array of registered {@link CaliburKey}s
	 */
	public async getKeys(
		providerRpc: string | Transport | JsonRpcNode,
		overrides: { blockNumber?: bigint } = {},
	): Promise<CaliburKey[]> {
		let blockTag: string;
		if (overrides.blockNumber != null) {
			blockTag = `0x${overrides.blockNumber.toString(16)}`;
		} else {
			const blockHex = (await sendJsonRpcRequest(providerRpc, "eth_blockNumber", [])) as string;
			blockTag = blockHex;
		}

		// Get key count
		const countResult = await sendJsonRpcRequest(providerRpc, "eth_call", [
			{
				from: ZeroAddress,
				to: this.accountAddress,
				data: KEY_COUNT_SELECTOR,
			},
			blockTag,
		]);

		if (typeof countResult !== "string") {
			throw new AbstractionKitError("BAD_DATA", "Unexpected response from keyCount call");
		}

		// Non-delegated accounts return "0x" which can't be converted to BigInt.
		if (countResult === "0x" || countResult === "0x0") {
			return [];
		}

		const count = Number(BigInt(countResult));
		if (count === 0) return [];

		// Batch all keyAt calls in parallel
		const keyAtPromises: Promise<unknown>[] = [];
		for (let i = 0; i < count; i++) {
			const keyAtCallData = KEY_AT_SELECTOR + encodeAbiParameters(["uint256"], [i]).slice(2);

			keyAtPromises.push(
				sendJsonRpcRequest(providerRpc, "eth_call", [
					{
						from: ZeroAddress,
						to: this.accountAddress,
						data: keyAtCallData,
					},
					blockTag,
				]),
			);
		}

		const keyResults = await Promise.all(keyAtPromises);
		const keys: CaliburKey[] = [];

		for (let i = 0; i < keyResults.length; i++) {
			const keyResult = keyResults[i];
			if (typeof keyResult !== "string") {
				throw new AbstractionKitError(
					"BAD_DATA",
					`Unexpected response from keyAt(${i}) call on ${this.accountAddress}`,
				);
			}
			const decoded = decodeAbiParameters<[[bigint, string]]>(["(uint8,bytes)"], keyResult);
			const keyTuple = decoded[0];
			keys.push({
				keyType: Number(keyTuple[0]) as CaliburKeyType,
				publicKey: keyTuple[1] as string,
			});
		}

		return keys;
	}

	// ─── Token Paymaster Support ─────────────────────────────────────────

	/**
	 * Prepend a token `approve` call to existing calldata for a token paymaster.
	 * Decodes the existing BatchedCall, prepends an ERC-20 approve transaction,
	 * and re-encodes.
	 *
	 * @param callData - Existing encoded calldata (executeUserOp format)
	 * @param tokenAddress - ERC-20 token contract to approve
	 * @param paymasterAddress - Paymaster address to approve as spender
	 * @param approveAmount - Token amount to approve
	 * @returns Re-encoded calldata with the approve transaction prepended
	 */
	public prependTokenPaymasterApproveToCallData(
		callData: string,
		tokenAddress: string,
		paymasterAddress: string,
		approveAmount: bigint,
	): string {
		return Calibur7702Account.prependTokenPaymasterApproveToCallDataStatic(
			callData,
			tokenAddress,
			paymasterAddress,
			approveAmount,
		);
	}

	/**
	 * Static version of {@link prependTokenPaymasterApproveToCallData}.
	 * Decodes existing executeUserOp calldata, prepends an ERC-20 approve call,
	 * and re-encodes the BatchedCall.
	 *
	 * @param callData - Existing encoded calldata (executeUserOp format)
	 * @param tokenAddress - ERC-20 token contract to approve
	 * @param paymasterAddress - Paymaster address to approve as spender
	 * @param approveAmount - Token amount to approve
	 * @returns Re-encoded calldata with the approve transaction prepended
	 */
	public static prependTokenPaymasterApproveToCallDataStatic(
		callData: string,
		tokenAddress: string,
		paymasterAddress: string,
		approveAmount: bigint,
	): string {

		// Build approve transaction
		const approveFunctionSelector = getFunctionSelector("approve(address,uint256)");
		const approveCallData = createCallData(
			approveFunctionSelector,
			["address", "uint256"],
			[paymasterAddress, approveAmount],
		);

		if (!callData.startsWith(EXECUTE_USER_OP_SELECTOR)) {
			throw new AbstractionKitError(
				"BAD_DATA",
				"Invalid calldata, should start with " +
					EXECUTE_USER_OP_SELECTOR +
					" (executeUserOp selector)",
				{ context: { callData } },
			);
		}

		// Decode: strip selector -> decode BatchedCall struct
		const batchedCallDecoded = decodeAbiParameters<
			[[Array<[string, bigint, string | Uint8Array]>, boolean]]
		>(["((address,uint256,bytes)[],bool)"], `0x${callData.slice(10)}`);
		const existingCalls = batchedCallDecoded[0][0];
		const revertOnFailure = batchedCallDecoded[0][1];

		const decodedTransactions: SimpleMetaTransaction[] = existingCalls.map((call) => ({
			to: call[0],
			value: BigInt(call[1]),
			// call[2] is the inner transaction calldata (binary). When the ABI
			// decoder hands it back as bytes, hex-encode it (do NOT UTF-8 decode,
			// which would corrupt the selector/arguments).
			data: typeof call[2] !== "string" ? hexlify(call[2]) : call[2],
		}));

		// Prepend approve
		decodedTransactions.unshift({
			to: tokenAddress,
			value: 0n,
			data: approveCallData,
		});

		// Re-encode as BatchedCall struct
		const calls = decodedTransactions.map((tx) => [tx.to, tx.value, tx.data]);
		const batchedCallEncoded = encodeAbiParameters(
			["((address,uint256,bytes)[],bool)"],
			[[calls, revertOnFailure]],
		);
		return EXECUTE_USER_OP_SELECTOR + batchedCallEncoded.slice(2);
	}
}
