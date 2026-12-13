import { getBytes, hexlify } from "src/ethereUtils";
import type { UserOperationV9 } from "src/types";
import type { SimpleMetaTransaction } from "../../account/simple/Simple7702Account";
import { createCallData } from "../../utils";
import {
	type ExperimentalLeanSphincsPublicKey,
	ExperimentalLeanSphincsSigner,
} from "../leanSphincs/ExperimentalLeanSphincsSigner";
import {
	EXPERIMENTAL_SIMPLE_LEAN_SPHINCS_ACCOUNT_FACTORY,
	EXPERIMENTAL_SIMPLE_LEAN_SPHINCS_ACCOUNT_IMPLEMENTATION,
	EXPERIMENTAL_SIMPLE_LEAN_SPHINCS_ACCOUNT_PROXY_CREATION_CODE,
} from "./constants";
import {
	ExperimentalSimplePostQuantumAccount,
	type ExperimentalSimplePostQuantumInitOverrides,
} from "./ExperimentalSimplePostQuantumAccount";

/**
 * What signs for an {@link ExperimentalSimpleLeanSphincsAccount}: an
 * `ExperimentalLeanSphincsSigner`, or anything with a `signHash` that
 * returns the leanSPHINCS signature of `hash || messageDomain` (a signer
 * that lives elsewhere, whose `signHash` can then return a promise).
 */
export interface ExperimentalSimpleLeanSphincsKeySigner {
	signHash: (hash: string, messageDomain: string) => string | Promise<string>;
}

function keyHalf(value: string, name: string): string {
	let bytes: Uint8Array;
	try {
		bytes = getBytes(value);
	} catch {
		throw new TypeError(
			`ExperimentalSimpleLeanSphincsAccount: publicKey.${name} must be a 0x-prefixed hex string of 18 bytes`,
		);
	}
	if (bytes.length !== 18) {
		throw new RangeError(
			`ExperimentalSimpleLeanSphincsAccount: publicKey.${name} must be 18 bytes, got ${bytes.length}`,
		);
	}
	return hexlify(bytes);
}

/**
 * **EXPERIMENTAL — not ready for production.** A simple account owned with
 * a leanSPHINCS (post-quantum, hash-based) key: the `SimpleAccount` of the
 * ERC-4337 reference, for the EntryPoint v0.9, with a leanSPHINCS public
 * key in place of its ECDSA owner
 * (https://github.com/candidelabs/simple-leansphincs-account).
 *
 * The key signs user operations and nothing else: every call of the
 * account goes through the EntryPoint, the replacement of its key included
 * ({@link createSetPublicKeyMetaTransaction}).
 *
 * What makes this unfit for production:
 * - leanSPHINCS (https://github.com/ethereum/lean-sphincs) is under audit
 *   and may change, and the account contracts are not audited;
 * - the contracts are deployed only where somebody ran their deployment
 *   script: check that there is code at {@link DEFAULT_FACTORY_ADDRESS} on
 *   your chain;
 * - a signature is 5646 bytes of calldata on every operation, and a key must
 *   not sign more than 340,000 messages;
 * - there is no recovery: losing the key loses the account.
 *
 * @example
 * const key = ExperimentalLeanSphincsSigner.fromSeed(seed);
 *
 * // a new account, or an existing one
 * const account = ExperimentalSimpleLeanSphincsAccount.initializeNewAccount(key.publicKey);
 * const existing = new ExperimentalSimpleLeanSphincsAccount(address);
 *
 * const userOperation = await account.createUserOperation([tx], nodeRpc, bundlerRpc);
 * userOperation.signature = account.signUserOperation(userOperation, key, chainId);
 * await account.sendUserOperation(userOperation, bundlerRpc);
 */
export class ExperimentalSimpleLeanSphincsAccount extends ExperimentalSimplePostQuantumAccount {
	static readonly DEFAULT_FACTORY_ADDRESS: string =
		EXPERIMENTAL_SIMPLE_LEAN_SPHINCS_ACCOUNT_FACTORY;
	static readonly DEFAULT_ACCOUNT_IMPLEMENTATION_ADDRESS: string =
		EXPERIMENTAL_SIMPLE_LEAN_SPHINCS_ACCOUNT_IMPLEMENTATION;
	static readonly DEFAULT_PROXY_CREATION_CODE: string =
		EXPERIMENTAL_SIMPLE_LEAN_SPHINCS_ACCOUNT_PROXY_CREATION_CODE;

	/**
	 * The domain tag of the messages that a key signs for these accounts:
	 * the 36-byte leanSPHINCS message is `userOpHash || MESSAGE_DOMAIN`.
	 * It is not the tag of the Safe leanSPHINCS signers: a signature for one
	 * is not a signature for the other.
	 */
	static readonly MESSAGE_DOMAIN = "0x30f30e1b";
	/** The length of a leanSPHINCS signature, in bytes. */
	static readonly SIGNATURE_LENGTH = ExperimentalLeanSphincsSigner.SIGNATURE_LENGTH;
	/** The signature that the gas of a user operation is estimated with. */
	static readonly DUMMY_SIGNATURE =
		`0x${"ee".repeat(ExperimentalLeanSphincsSigner.SIGNATURE_LENGTH)}`;
	/**
	 * What is added to an estimated `verificationGasLimit`. The verifier
	 * runs on the dummy signature as on a real one, at a cost that depends
	 * on the signature: this is room for the difference.
	 */
	static readonly DUMMY_SIGNATURE_VERIFICATION_GAS_ALLOWANCE = 40_000n;

	protected dummySignature(): string {
		return (this.constructor as typeof ExperimentalSimpleLeanSphincsAccount).DUMMY_SIGNATURE;
	}

	protected verificationGasAllowance(): bigint {
		return (this.constructor as typeof ExperimentalSimpleLeanSphincsAccount)
			.DUMMY_SIGNATURE_VERIFICATION_GAS_ALLOWANCE;
	}

	private static initializerCallData(publicKey: ExperimentalLeanSphincsPublicKey): string {
		return createCallData(
			"0xae0a8817", // initialize(bytes18,bytes18)
			["bytes18", "bytes18"],
			[keyHalf(publicKey.publicSeed, "publicSeed"), keyHalf(publicKey.root, "root")],
		);
	}

	/**
	 * Calculate the address of the account of a leanSPHINCS public key,
	 * created or not.
	 * @param publicKey - the leanSPHINCS public key
	 * @param overrides - the salt, and overrides for the default contracts
	 * @returns the account address
	 */
	public static createAccountAddress(
		publicKey: ExperimentalLeanSphincsPublicKey,
		overrides: ExperimentalSimplePostQuantumInitOverrides = {},
	): string {
		const cls = ExperimentalSimpleLeanSphincsAccount;
		return ExperimentalSimplePostQuantumAccount.createProxyAddress(
			cls.initializerCallData(publicKey),
			overrides.salt ?? 0n,
			overrides.factoryAddress ?? cls.DEFAULT_FACTORY_ADDRESS,
			overrides.accountImplementationAddress ?? cls.DEFAULT_ACCOUNT_IMPLEMENTATION_ADDRESS,
			overrides.proxyCreationCode ?? cls.DEFAULT_PROXY_CREATION_CODE,
		);
	}

	/**
	 * Create the factory address and the factory call that create the
	 * account of a leanSPHINCS public key.
	 * @param publicKey - the leanSPHINCS public key
	 * @param overrides - the salt, and overrides for the default contracts
	 * @returns A tuple of [factoryAddress, factoryData]
	 */
	public static createFactoryAddressAndData(
		publicKey: ExperimentalLeanSphincsPublicKey,
		overrides: ExperimentalSimplePostQuantumInitOverrides = {},
	): [string, string] {
		const salt = overrides.salt ?? 0n;
		if (salt < 0n) {
			throw new RangeError("salt can't be negative");
		}
		return [
			overrides.factoryAddress ?? ExperimentalSimpleLeanSphincsAccount.DEFAULT_FACTORY_ADDRESS,
			createCallData(
				"0xbc0f1fae", // createAccount(bytes18,bytes18,uint256)
				["bytes18", "bytes18", "uint256"],
				[keyHalf(publicKey.publicSeed, "publicSeed"), keyHalf(publicKey.root, "root"), salt],
			),
		];
	}

	/**
	 * Create and initialize a new account from its leanSPHINCS public key.
	 * The account address is deterministically computed but not yet
	 * deployed on-chain: the first UserOperation sent deploys it.
	 * @param publicKey - the leanSPHINCS public key that owns the account
	 * @param overrides - the salt, and overrides for the default contracts
	 * @returns the account, with its factory data set for deployment
	 */
	public static initializeNewAccount(
		publicKey: ExperimentalLeanSphincsPublicKey,
		overrides: ExperimentalSimplePostQuantumInitOverrides = {},
	): ExperimentalSimpleLeanSphincsAccount {
		const account = new ExperimentalSimpleLeanSphincsAccount(
			ExperimentalSimpleLeanSphincsAccount.createAccountAddress(publicKey, overrides),
			{ entrypointAddress: overrides.entrypointAddress },
		);
		[account.factoryAddress, account.factoryData] =
			ExperimentalSimpleLeanSphincsAccount.createFactoryAddressAndData(publicKey, overrides);
		return account;
	}

	/**
	 * Create a MetaTransaction that replaces the key that owns the account
	 * (`setPublicKey`): a call of the account to itself, to send in a user
	 * operation signed with the key that it replaces. A leanSPHINCS key is
	 * good for a limited number of signatures: an account has to move to a
	 * new one before its key is used up.
	 * @param newPublicKey - the new leanSPHINCS public key
	 * @returns a metaTransaction
	 */
	public createSetPublicKeyMetaTransaction(
		newPublicKey: ExperimentalLeanSphincsPublicKey,
	): SimpleMetaTransaction {
		return {
			to: this.accountAddress,
			value: 0n,
			data: createCallData(
				"0xb3fc0c57", // setPublicKey(bytes18,bytes18)
				["bytes18", "bytes18"],
				[keyHalf(newPublicKey.publicSeed, "publicSeed"), keyHalf(newPublicKey.root, "root")],
			),
		};
	}

	private static checkedSignature(signature: string): string {
		const length = getBytes(signature).length;
		if (length !== ExperimentalSimpleLeanSphincsAccount.SIGNATURE_LENGTH) {
			throw new RangeError(
				`a leanSPHINCS signature is ${ExperimentalSimpleLeanSphincsAccount.SIGNATURE_LENGTH} bytes, got ${length}`,
			);
		}
		return signature;
	}

	/**
	 * Sign a {@link UserOperationV9} with a leanSPHINCS signer: the
	 * signature of the user operation hash, with the domain tag of these
	 * accounts.
	 * @param userOperation - The UserOperation to sign
	 * @param signer - the leanSPHINCS signer of the key that owns the account
	 * @param chainId - Target chain ID
	 * @returns the signature, 5646 bytes
	 */
	public signUserOperation(
		userOperation: UserOperationV9,
		signer: ExperimentalSimpleLeanSphincsKeySigner,
		chainId: bigint,
	): string {
		const signature = signer.signHash(
			this.getUserOperationHash(userOperation, chainId),
			ExperimentalSimpleLeanSphincsAccount.MESSAGE_DOMAIN,
		);
		if (typeof signature !== "string") {
			throw new TypeError(
				"signUserOperation: this leanSPHINCS signer signs asynchronously, " +
					"use signUserOperationWithSigner for it",
			);
		}
		return ExperimentalSimpleLeanSphincsAccount.checkedSignature(signature);
	}

	/**
	 * Sign a {@link UserOperationV9} with a leanSPHINCS signer that may
	 * sign asynchronously (a signer that lives elsewhere).
	 * @param userOperation - The UserOperation to sign
	 * @param signer - the leanSPHINCS signer of the key that owns the account
	 * @param chainId - Target chain ID
	 * @returns the signature, 5646 bytes
	 */
	public async signUserOperationWithSigner(
		userOperation: UserOperationV9,
		signer: ExperimentalSimpleLeanSphincsKeySigner,
		chainId: bigint,
	): Promise<string> {
		return ExperimentalSimpleLeanSphincsAccount.checkedSignature(
			await signer.signHash(
				this.getUserOperationHash(userOperation, chainId),
				ExperimentalSimpleLeanSphincsAccount.MESSAGE_DOMAIN,
			),
		);
	}
}
