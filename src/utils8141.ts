// The kinds of account of the Hegota upgrade, read from the code of an account:
// https://eips.ethereum.org/EIPS/eip-7702 (delegation, the ECDSA key stays active)
// https://eips.ethereum.org/EIPS/eip-7851 (delegation, the ECDSA key is off for good)
// https://eips.ethereum.org/EIPS/eip-8141 (frame transactions, and their default code)
// These EIPs are drafts, and the addresses below are provisional devnet assignments.
import type { JsonRpcNode, Transport } from "./transport";
import { sendJsonRpcRequest } from "./utils";

/** Prefix of an ECDSA-enabled delegation (EIP-7702): the code is `0xef0100 || delegate`. */
export const EIP7702_DELEGATION_PREFIX = "0xef0100";

/** Prefix of an ECDSA-disabled delegation (EIP-7851): the code is `0xef0101 || delegate`. */
export const EIP7851_DELEGATION_PREFIX = "0xef0101";

/**
 * The default account of frame transactions (EIP-8141). An account whose code
 * is `0xef0101 || EIP8141_DEFAULT_ACCOUNT` is authenticated by the verifier and key in
 * its storage at {@link EIP8141_KEY_SLOT}. A provisional devnet assignment.
 */
export const EIP8141_DEFAULT_ACCOUNT = "0x0000000000000000000000000000000000008141";

/** The secp256k1 (ECDSA) protocol verifier of EIP-8141. A provisional devnet assignment. */
export const EIP8141_SECP256K1_VERIFIER = "0x00000000000000000000000000000000000081a1";

/** The leanSPHINCS protocol verifier of EIP-8141. A provisional devnet assignment. */
export const EIP8141_LEANSPHINCS_VERIFIER = "0x00000000000000000000000000000000000081a3";

/**
 * Where the default account keeps the key of an account (EIP-8141): the
 * ERC-7201 location of the namespace `eip8141.key`. From this slot on:
 * `verifier (20 bytes) || k (1 byte) || key (k bytes)`, right-padded.
 */
export const EIP8141_KEY_SLOT =
	"0x4cf110af0614b7abfdf5bfd60516d2af6541bc1d8bea938b4179b8d8c495c500";

/** Length of a delegation indicator: a 3-byte prefix and a 20-byte address. */
const DELEGATION_INDICATOR_BYTES = 23;

/** A 20-byte address, as lower-case hex. */
export type Address = `0x${string}`;

const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

/** What the code of an account tells about it. */
export type AccountInfo =
	/** No code: an ordinary account, or an address that was never used. */
	| { kind: "empty" }
	/**
	 * `0xef0100 || delegate` (EIP-7702): runs the code of `delegate`, and its
	 * ECDSA key stays active. A delegation to {@link EIP8141_DEFAULT_ACCOUNT} does not
	 * run the default code, so it is an address like any other here.
	 */
	| { kind: "eip7702Delegated"; delegate: Address }
	/**
	 * `0xef0101 || delegate` (EIP-7851): runs the code of `delegate`, a wallet,
	 * and its original ECDSA key is off for good.
	 */
	| { kind: "eip7851Delegated"; delegate: Address }
	/**
	 * `0xef0101 || EIP8141_DEFAULT_ACCOUNT` (EIP-7851, EIP-8141): on the default code,
	 * which authenticates the account by the verifier and key in its storage at
	 * {@link EIP8141_KEY_SLOT}. Its original ECDSA key is off for good.
	 *
	 * `verifier` is that verifier: `"secp256k1"` ({@link EIP8141_SECP256K1_VERIFIER}),
	 * `"leanSphincs"` ({@link EIP8141_LEANSPHINCS_VERIFIER}), or the address of another one.
	 */
	| {
			kind: "eip7851Delegated";
			delegate: "default";
			verifier: "secp256k1" | "leanSphincs" | Address;
	  }
	/** Any other code: a contract, which never had an ECDSA key. */
	| { kind: "contract" };

/** The code of an account on the default code of EIP-8141: `0xef0101 || EIP8141_DEFAULT_ACCOUNT`. */
const DEFAULT_CODE_INDICATOR = `${EIP7851_DELEGATION_PREFIX}${EIP8141_DEFAULT_ACCOUNT.slice(2)}`;

/**
 * What the code of an account tells about it: its kind, the account it is
 * delegated to and, for an account on the default code of EIP-8141, the
 * verifier of the key in its storage. Makes no request: {@link getAccountInfo}
 * reads the code and the storage from a node, and calls this.
 *
 * The kind tells whether the original ECDSA key of the address can still sign
 * transactions and EIP-7702 authorizations: it can for `"empty"` and
 * `"eip7702Delegated"`, it cannot for `"eip7851Delegated"`, and a `"contract"`
 * never had one. It does not say which signatures the account accepts: the
 * code of a wallet or a contract decides for itself.
 *
 * ```text
 * code
 * ├── none .................................. { kind: "empty" }
 * ├── 0xef0100 || delegate (EIP-7702) ....... { kind: "eip7702Delegated", delegate }
 * ├── 0xef0101 || delegate (EIP-7851)
 * │   ├── delegate is a wallet .............. { kind: "eip7851Delegated", delegate }
 * │   └── delegate is the default account ... { kind: "eip7851Delegated", delegate: "default", verifier }
 * │       │   verifier: the first 20 bytes of keySlotValue
 * │       ├── EIP8141_SECP256K1_VERIFIER .... verifier: "secp256k1"
 * │       ├── EIP8141_LEANSPHINCS_VERIFIER .. verifier: "leanSphincs"
 * │       ├── the zero address .............. throws: an invalid account
 * │       └── another address ............... verifier: that address, a contract verifier
 * └── any other code ........................ { kind: "contract" }
 * ```
 *
 * @param code - the code of the account, as `eth_getCode` returns it (`"0x"` for none)
 * @param keySlotValue - the storage of the account at {@link EIP8141_KEY_SLOT}, as
 * `eth_getStorageAt` returns it. Needed when the account is on the default
 * code, and not read otherwise.
 * @throws if `code` is not code; if the account is on the default code and
 * `keySlotValue` is missing or not a storage word; and if its verifier is the
 * zero address, an invalid state in which the account can never act.
 */
export function parseAccountInfo(code: string, keySlotValue?: string): AccountInfo {
	if (!/^0x([0-9a-fA-F]{2})*$/.test(code)) {
		throw new Error(`not the code of an account: ${code}`);
	}
	code = code.toLowerCase();
	if (code === "0x") return { kind: "empty" };

	// anything but a delegation indicator (a 3-byte prefix and a 20-byte address) is a contract
	if (code.length !== 2 + 2 * DELEGATION_INDICATOR_BYTES) return { kind: "contract" };
	const delegate: Address = `0x${code.slice(8)}`;
	if (code.startsWith(EIP7702_DELEGATION_PREFIX)) return { kind: "eip7702Delegated", delegate };
	if (!code.startsWith(EIP7851_DELEGATION_PREFIX)) return { kind: "contract" };
	if (delegate !== EIP8141_DEFAULT_ACCOUNT) return { kind: "eip7851Delegated", delegate };

	if (keySlotValue === undefined) {
		throw new Error(
			"the account is on the default code: its storage at the key slot is needed to read its verifier",
		);
	}
	if (!/^0x[0-9a-fA-F]{0,64}$/.test(keySlotValue)) {
		throw new Error(`not a storage word: ${keySlotValue}`);
	}
	// the first 20 bytes of the key are its verifier
	const verifier: Address = `0x${keySlotValue.slice(2).padStart(64, "0").slice(0, 40).toLowerCase()}`;
	if (verifier === ZERO_ADDRESS) {
		throw new Error(
			"invalid account: it is on the default code with no verifier in its storage, and can never act",
		);
	}
	return {
		kind: "eip7851Delegated",
		delegate: "default",
		verifier:
			verifier === EIP8141_SECP256K1_VERIFIER
				? "secp256k1"
				: verifier === EIP8141_LEANSPHINCS_VERIFIER
					? "leanSphincs"
					: verifier,
	};
}

/**
 * What the code of an account tells about it, read from a node at the latest
 * block: {@link parseAccountInfo} of its code and, for an account on the
 * default code of EIP-8141, of its storage at {@link EIP8141_KEY_SLOT}.
 *
 * Makes one request, and a second one for an account on the default code.
 *
 * @param address - the account, as a 20-byte hex string
 * @param providerRpc - the JSON-RPC endpoint of a node, or a transport to one
 * @throws if `address` is not an address; if the node fails; and as
 * {@link parseAccountInfo}, for an account on the default code with the zero
 * address as its verifier.
 */
export async function getAccountInfo(
	address: string,
	providerRpc: string | Transport | JsonRpcNode,
): Promise<AccountInfo> {
	if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
		throw new Error(`not an address: ${address}`);
	}
	const code = (await sendJsonRpcRequest(providerRpc, "eth_getCode", [
		address,
		"latest",
	])) as string;
	const keySlotValue =
		code.toLowerCase() === DEFAULT_CODE_INDICATOR
			? ((await sendJsonRpcRequest(providerRpc, "eth_getStorageAt", [
					address,
					EIP8141_KEY_SLOT,
					"latest",
				])) as string)
			: undefined;
	return parseAccountInfo(code, keySlotValue);
}

/**
 * The verifier and the key of an account on the default code of EIP-8141,
 * read from its storage from {@link EIP8141_KEY_SLOT} on, at the latest block.
 *
 * Makes one request, and one more for each further word of the key: a
 * leanSPHINCS key of 40 bytes takes two words.
 *
 * @param address - the account, as a 20-byte hex string
 * @param providerRpc - the JSON-RPC endpoint of a node, or a transport to one
 * @returns `verifier`, the address of the verifier, and `key`, the bytes that
 * the verifier checks a proof against. The verifier is the zero address, and
 * the key empty, for an account that has no key there.
 */
export async function getDefaultAccountKey(
	address: string,
	providerRpc: string | Transport | JsonRpcNode,
): Promise<{ verifier: Address; key: `0x${string}` }> {
	if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
		throw new Error(`not an address: ${address}`);
	}
	const word = async (index: bigint) => {
		const value = (await sendJsonRpcRequest(providerRpc, "eth_getStorageAt", [
			address,
			`0x${(BigInt(EIP8141_KEY_SLOT) + index).toString(16)}`,
			"latest",
		])) as string;
		if (!/^0x[0-9a-fA-F]{0,64}$/.test(value)) {
			throw new Error(`not a storage word: ${value}`);
		}
		return value.slice(2).padStart(64, "0").toLowerCase();
	};
	// verifier (20 bytes) || k (1 byte) || key (k bytes)
	let stored = await word(0n);
	const length = Number.parseInt(stored.slice(40, 42), 16);
	const words = Math.ceil((21 + length) / 32);
	for (let index = 1; index < words; index++) {
		stored += await word(BigInt(index));
	}
	return { verifier: `0x${stored.slice(0, 40)}`, key: `0x${stored.slice(42, 42 + 2 * length)}` };
}

/**
 * Whether no ECDSA key can control an account, from what {@link getAccountInfo}
 * or {@link parseAccountInfo} tells about it.
 *
 * | Account | Result |
 * | --- | --- |
 * | `"empty"` | false: its own ECDSA key |
 * | `"eip7702Delegated"` | false: its own ECDSA key stays active |
 * | on the default code, verifier `"secp256k1"` | false: the stored ECDSA key, its own or another one |
 * | on the default code, verifier `"leanSphincs"` | true |
 * | on the default code, another verifier | null: the scheme of a contract verifier is not known |
 * | `"eip7851Delegated"` to a wallet | null: the original key is off, but the code of the wallet decides which signatures it accepts |
 * | `"contract"` | null: its code decides |
 *
 * @returns true or false when the account tells, and null when it does not.
 * Null is not false: compare with `=== true` and `=== false`.
 */
export function isEcdsaDisabled(account: AccountInfo): boolean | null {
	switch (account.kind) {
		case "empty":
		case "eip7702Delegated":
			return false;
		case "contract":
			return null;
		case "eip7851Delegated":
			if (account.delegate !== "default") return null;
			if (account.verifier === "secp256k1") return false;
			if (account.verifier === "leanSphincs") return true;
			return null;
	}
}
