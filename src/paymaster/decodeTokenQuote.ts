import {AbstractionKitError, ensureError} from "../errors";
import {decodeAbiParameters, getAddress} from "../ethereUtils";
import {JsonRpcNode, type Transport} from "../transport";
import {calculateUserOperationMaxGasCost, createCallData, getFunctionSelector} from "../utils";
import {getUserOperationPaymaster} from "./Paymaster";
import type {AnyUserOperation} from "./types";

/** Token paymaster providers whose signed paymaster data can be decoded. */
export type TokenPaymasterProvider = "candide" | "pimlico";

/** Layout of a known token paymaster deployment. */
export type KnownTokenPaymaster = {
	provider: TokenPaymasterProvider;
};

/**
 * The token payment a finished UserOperation commits to, read from the
 * paymaster data the paymaster signed. See {@link Erc7677Paymaster.decodeTokenQuote}.
 */
export type DecodedTokenQuote = {
	/** Provider operating the paymaster */
	provider: TokenPaymasterProvider;
	/** Paymaster address set on the operation, checksummed */
	paymaster: string;
	/**
	 * ERC-20 token paying for gas, checksummed. Pimlico's paymaster data
	 * carries it directly. Candide's names the token by an on-chain slot, read
	 * from the paymaster contract with `nodeRpcUrl`.
	 */
	token: string;
	/**
	 * Exchange rate the paymaster signed: token smallest-units per 1 ETH
	 * (10^18 wei). Before any price markup.
	 */
	exchangeRate: bigint;
	/**
	 * The most this paymaster's contract can charge for the operation, in the
	 * token's smallest unit, including its post-operation overhead (and markup
	 * or constant fee when present). Usually a bit higher than the builder's
	 * `TokenQuote.tokenCost`, which leaves the overhead out. In Candide's
	 * on-chain markup mode the markup is the paymaster's current one.
	 */
	maxTokenCost: bigint;
	/** Unix timestamp (seconds) after which the paymaster data is rejected. 0 means no expiry. */
	validUntil: number;
	/** Unix timestamp (seconds) before which the paymaster data is rejected. Pimlico only. */
	validAfter?: number;
};

/** Options for {@link Erc7677Paymaster.decodeTokenQuote}. */
export type DecodeTokenQuoteOverrides = {
	/**
	 * Additional paymaster deployments to accept, keyed by address, for custom
	 * deployments that keep a known layout
	 */
	paymasterAddresses?: Record<string, KnownTokenPaymaster>;
};

/** Known token paymaster deployments; the same address on every chain. */
const KNOWN_TOKEN_PAYMASTERS: Record<string, KnownTokenPaymaster> = {
	// Candide v4 (`/v4/` endpoints): CandidePaymaster0xV4 behind upgradeable proxies
	"0xcad1def0aa5cb55b1b9496012772f51a3153df46": { provider: "candide" }, // EntryPoint v0.6
	"0xcad1de654b0e902fc0213775ddfbee4596a7df47": { provider: "candide" }, // EntryPoint v0.7
	"0xcad1de98554447cc08779830d9513b9d96a9af48": { provider: "candide" }, // EntryPoint v0.8
	"0xcad1de79f813cc0d724821ca165d042a669e6f49": { provider: "candide" }, // EntryPoint v0.9
	"0x6666666666667849c56f2850848ce1c4da65c68b": { provider: "pimlico" }, // EntryPoint v0.6
	"0x777777777777aec03fd955926dbf81597e66834c": { provider: "pimlico" }, // EntryPoint v0.7
	"0x888888888888ec68a58ab8094cc1ad20ba3d2402": { provider: "pimlico" }, // EntryPoint v0.8
};

/**
 * Candide's post-operation gas charge on EntryPoint v0.6 (`COST_OF_POST`),
 * which has no paymaster post-op gas limit. On v0.7+ the paymaster charges
 * the operation's `paymasterPostOpGasLimit` instead.
 */
const CANDIDE_COST_OF_POST = 35000n;
/** Candide price markup denominator (`PRICE_DENOMINATOR`). */
const CANDIDE_PRICE_DENOMINATOR = 10n ** 26n;

/** Cursor over paymaster data hex (no 0x prefix). */
class ByteReader {
	private offset = 0;
	constructor(
		private readonly hex: string,
		private readonly provider: TokenPaymasterProvider,
	) {}

	read(length: number): string {
		const end = this.offset + length * 2;
		if (end > this.hex.length) {
			throw new AbstractionKitError(
				"BAD_DATA",
				`${this.provider} paymaster data is truncated`,
				{ context: { paymasterData: `0x${this.hex}` } },
			);
		}
		const value = this.hex.slice(this.offset, end);
		this.offset = end;
		return value;
	}

	uint(length: number): bigint {
		return BigInt(`0x${this.read(length)}`);
	}
}

/** Pimlico paymaster data: everything the contract charges with is signed. */
type ParsedPimlicoData = {
	token: string;
	exchangeRate: bigint;
	maxTokenCost: bigint;
	validUntil: number;
	validAfter: number;
};

/**
 * Candide paymaster data. The token, and in on-chain markup mode the markup,
 * live in the paymaster contract's token table and are read separately.
 */
type ParsedCandideData = {
	gasTokenSlot: number;
	exchangeRate: bigint;
	/** Markup from the paymaster data, or `null` when it is the on-chain one */
	priceMarkup: bigint | null;
	/** Maximum gas cost in wei, including the paymaster's post-operation overhead */
	maxCostWei: bigint;
	validUntil: number;
};

/**
 * Paymaster data without the paymaster address (and, on v0.7+, without the
 * packed paymaster gas limits), as the paymaster contract parses it.
 */
function paymasterDataHex(userOperation: AnyUserOperation): string {
	const hex =
		"initCode" in userOperation
			? userOperation.paymasterAndData.slice(42)
			: (userOperation.paymasterData ?? "0x").replace(/^0x/, "");
	if (!/^([0-9a-fA-F]{2})*$/.test(hex)) {
		throw new AbstractionKitError("BAD_DATA", "paymaster data is not valid hex", {
			context: { paymasterData: `0x${hex}` },
		});
	}
	return hex.toLowerCase();
}

/**
 * Parse Candide paymaster data (CandidePaymaster06/07/08/09V4). Returns
 * `null` for sponsored (FREE) mode.
 */
function parseCandide(
	hex: string,
	maxGasCost: bigint,
	maxFeePerGas: bigint,
	postOpGas: bigint,
): ParsedCandideData | null {
	const reader = new ByteReader(hex, "candide");
	const mode = Number(reader.uint(1));
	const markupMode = Number(reader.uint(1));
	reader.read(1); // allowOnlyTrustedBundlers
	if (mode === 2) return null; // FREE: sponsored, no token payment
	if (mode !== 0) {
		// 1 = TOKEN (rate cached on-chain), 3 = TOKEN_WITH_FIXED_FEE: never issued by Candide's service
		throw new AbstractionKitError("BAD_DATA", `unsupported Candide paymaster mode ${mode}`, {
			context: { mode },
		});
	}
	const gasTokenSlot = Number(reader.uint(1));
	const validUntil = Number(reader.uint(6));
	const exchangeRate = reader.uint(32);

	let priceMarkup: bigint | null;
	if (markupMode === 0) {
		priceMarkup = 0n; // NO_MARKUP
	} else if (markupMode === 1) {
		priceMarkup = null; // INCLUDE: the markup in the on-chain token table
	} else if (markupMode === 2) {
		priceMarkup = reader.uint(32); // INCLUDE_CUSTOM
	} else {
		throw new AbstractionKitError(
			"BAD_DATA",
			`unsupported Candide paymaster markup mode ${markupMode}`,
			{ context: { markupMode } },
		);
	}
	const maxCostWei = maxGasCost + postOpGas * maxFeePerGas;
	return { gasTokenSlot, exchangeRate, priceMarkup, maxCostWei, validUntil };
}

/**
 * The most a Candide paymaster can charge, in token units. Like the
 * contract, the markup applies only above zero; zero keeps the signed rate.
 */
function candideMaxTokenCost(parsed: ParsedCandideData, priceMarkup: bigint): bigint {
	const rate =
		priceMarkup > 0n
			? (parsed.exchangeRate * priceMarkup) / CANDIDE_PRICE_DENOMINATOR
			: parsed.exchangeRate;
	const maxTokenCost = (parsed.maxCostWei * rate) / 10n ** 18n;
	return maxTokenCost === 0n ? 1n : maxTokenCost;
}

/**
 * Parse Pimlico paymaster data (SingletonPaymasterV6/V7/V8). Returns `null`
 * for verifying (sponsored) mode.
 */
function parsePimlico(
	hex: string,
	maxGasCost: bigint,
	maxFeePerGas: bigint,
): ParsedPimlicoData | null {
	const reader = new ByteReader(hex, "pimlico");
	const mode = Number(reader.uint(1)) >> 1; // lowest bit is allowAllBundlers
	if (mode === 0) return null; // VERIFYING: sponsored, no token payment
	if (mode !== 1) {
		throw new AbstractionKitError("BAD_DATA", `unsupported Pimlico paymaster mode ${mode}`, {
			context: { mode },
		});
	}
	const flags = Number(reader.uint(1));
	const validUntil = Number(reader.uint(6));
	const validAfter = Number(reader.uint(6));
	const token = `0x${reader.read(20)}`;
	const postOpGas = reader.uint(16);
	const exchangeRate = reader.uint(32);
	reader.read(16); // paymasterValidationGasLimit
	reader.read(20); // treasury
	if (flags & 0x04) reader.read(16); // preFundInToken: only splits when the cost is taken
	const constantFee = flags & 0x01 ? reader.uint(16) : 0n;

	// getCostInToken over the maximum gas, plus the constant fee. Also bounds
	// the recipient top-up, which never exceeds the prefund at this rate.
	const maxTokenCost =
		((maxGasCost + postOpGas * maxFeePerGas) * exchangeRate) / 10n ** 18n + constantFee;
	return { token, exchangeRate, maxTokenCost, validUntil, validAfter };
}

/** `getTokens(uint8[])` on Candide's paymaster contracts. */
const CANDIDE_GET_TOKENS_SELECTOR = getFunctionSelector("getTokens(uint8[])");

/**
 * Read a slot of a Candide paymaster's on-chain token table: the token the
 * paymaster charges, and the markup it applies in on-chain markup mode.
 */
async function readCandideGasToken(
	nodeRpcUrl: string | Transport | JsonRpcNode,
	paymaster: string,
	gasTokenSlot: number,
): Promise<{ token: string; priceMarkup: bigint }> {
	const result = await JsonRpcNode.from(nodeRpcUrl).call({
		to: paymaster,
		data: createCallData(CANDIDE_GET_TOKENS_SELECTOR, ["uint8[]"], [[gasTokenSlot]]),
	});
	let token: string;
	let priceMarkup: bigint;
	try {
		// GasToken: (token, oracleType, oracle, cachedExchangeRate, priceMarkup)
		const [gasTokens] = decodeAbiParameters<[[string, bigint, string, bigint, bigint][]]>(
			["(address,uint8,bytes,uint256,uint256)[]"],
			result,
		);
		token = gasTokens[0][0];
		priceMarkup = BigInt(gasTokens[0][4]);
	} catch (err) {
		throw new AbstractionKitError("BAD_DATA", "paymaster getTokens returned ill formed data", {
			cause: ensureError(err),
			context: { paymaster, gasTokenSlot, result },
		});
	}
	if (/^0x0{40}$/i.test(token)) {
		// An empty slot: the paymaster has no token to charge, so the operation would fail.
		throw new AbstractionKitError(
			"BAD_DATA",
			`Candide paymaster token slot ${gasTokenSlot} holds no token; the operation cannot be charged`,
			{ context: { paymaster, gasTokenSlot } },
		);
	}
	return { token: getAddress(token.toLowerCase()), priceMarkup };
}

/**
 * Implementation behind the public statics {@link Erc7677Paymaster.decodeTokenQuote}
 * and {@link CandidePaymaster.decodeTokenQuote}.
 *
 * Read the token payment a finished UserOperation commits to from the
 * paymaster data the paymaster signed: the exchange rate, the most it can
 * charge, the validity window and the token. The only network use is one
 * `eth_call` reading Candide's token (and, in on-chain markup mode, its
 * markup) from the paymaster contract; for Pimlico `nodeRpcUrl` is not used.
 * It reads nothing from `callData`, so it works for any account.
 *
 * Meant for co-signers who did not build the operation and so never saw its
 * `TokenQuote`. Supports Candide's v4 (EntryPoint v0.6 to v0.9) and Pimlico's
 * (v0.6 to v0.8) token paymasters, identified by address.
 *
 * @param userOperation - The finished UserOperation
 * @param nodeRpcUrl - Node RPC used to read Candide's token from its paymaster
 *   contract (one `eth_call`); not used for Pimlico
 * @param overrides - overrides for the default values
 * @param overrides.paymasterAddresses - Additional paymaster deployments to
 *   accept, keyed by address, for custom deployments that keep a known layout
 * @returns The decoded quote, or `null` when the operation has no paymaster
 *   or its paymaster sponsors it (no token payment)
 * @throws AbstractionKitError with code "PAYMASTER_ERROR" if the paymaster is
 *   not a known deployment
 * @throws AbstractionKitError with code "BAD_DATA" if the paymaster data is in
 *   an unsupported mode, truncated, or not valid hex, or Candide's token slot
 *   is empty
 */
export async function decodeTokenQuote(
	userOperation: AnyUserOperation,
	nodeRpcUrl: string | Transport | JsonRpcNode,
	overrides: DecodeTokenQuoteOverrides = {},
): Promise<DecodedTokenQuote | null> {
	const paymaster = getUserOperationPaymaster(userOperation);
	if (paymaster == null || /^0x0*$/.test(paymaster)) return null;

	const customPaymasters = new Map(
		Object.entries(overrides.paymasterAddresses ?? {}).map(([address, known]) => [
			address.toLowerCase(),
			known,
		]),
	);
	const key = paymaster.toLowerCase();
	const known = !/^0x[0-9a-f]{40}$/.test(key)
		? undefined
		: (customPaymasters.get(key) ??
			(Object.prototype.hasOwnProperty.call(KNOWN_TOKEN_PAYMASTERS, key)
				? KNOWN_TOKEN_PAYMASTERS[key]
				: undefined));
	if (known == null) {
		throw new AbstractionKitError(
			"PAYMASTER_ERROR",
			`paymaster ${paymaster} is not a known token paymaster; its data cannot be decoded. ` +
				"Pass overrides.paymasterAddresses for a custom deployment.",
			{ context: { paymaster } },
		);
	}
	const maxGasCost = calculateUserOperationMaxGasCost(userOperation);
	const hex = paymasterDataHex(userOperation);
	// Lowercase first: getAddress rejects mixed case with a wrong checksum.
	const checksummedPaymaster = getAddress(key);

	if (known.provider === "pimlico") {
		const parsed = parsePimlico(hex, maxGasCost, userOperation.maxFeePerGas);
		if (parsed == null) return null;
		return {
			provider: known.provider,
			paymaster: checksummedPaymaster,
			token: getAddress(parsed.token.toLowerCase()),
			exchangeRate: parsed.exchangeRate,
			maxTokenCost: parsed.maxTokenCost,
			validUntil: parsed.validUntil,
			validAfter: parsed.validAfter,
		};
	}

	const postOpGas =
		"initCode" in userOperation
			? CANDIDE_COST_OF_POST
			: (userOperation.paymasterPostOpGasLimit ?? 0n);
	const parsed = parseCandide(hex, maxGasCost, userOperation.maxFeePerGas, postOpGas);
	if (parsed == null) return null;
	const gasToken = await readCandideGasToken(nodeRpcUrl, key, parsed.gasTokenSlot);
	return {
		provider: known.provider,
		paymaster: checksummedPaymaster,
		token: gasToken.token,
		exchangeRate: parsed.exchangeRate,
		maxTokenCost: candideMaxTokenCost(parsed, parsed.priceMarkup ?? gasToken.priceMarkup),
		validUntil: parsed.validUntil,
	};
}
