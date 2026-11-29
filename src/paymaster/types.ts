import type {
	StateOverrideSet,
	UserOperationV6,
	UserOperationV7,
	UserOperationV8,
	UserOperationV9,
} from "../types";

/** Union of all UserOperation versions supported by the Candide paymaster. */
export type AnyUserOperation =
	| UserOperationV9
	| UserOperationV8
	| UserOperationV7
	| UserOperationV6;

/**
 * Conditional type that maps an input UserOperation type to its matching output type.
 * Preserves type narrowing: pass V7 in → get V7 back.
 * Order matters: V9/V8 is checked first (V7 lacks `eip7702Auth` so won't match V8/V9).
 */
export type SameUserOp<T extends AnyUserOperation> = T extends UserOperationV9
	? UserOperationV9
	: T extends UserOperationV8
		? UserOperationV8
		: T extends UserOperationV7
			? UserOperationV7
			: UserOperationV6;

/**
 * Context passed to the Candide paymaster RPC when requesting sponsorship
 * or ERC-20 token payment for gas.
 *
 * This context is forwarded as the fourth argument to the `pm_getPaymasterData`
 * JSON-RPC call on the Candide paymaster.
 *
 * @example Sponsored (gasless) UserOperation
 * ```ts
 * const { userOperation, sponsorMetadata } = await paymaster.createSponsorPaymasterUserOperation(
 *   smartAccount, userOp, bundlerRpc,
 *   "my-sponsorship-policy-id",
 * );
 * ```
 *
 * @example ERC-20 token gas payment
 * ```ts
 * const { userOperation, tokenQuote } = await paymaster.createTokenPaymasterUserOperation(
 *   smartAccount, userOp, USDC_ADDRESS, bundlerRpc,
 * );
 * ```
 *
 * @example Parallel signing with `signingPhase` (two-step commit/finalize)
 * ```ts
 * // ── Step 1: COMMIT ──
 * // Request initial paymaster fields with dummy signature.
 * // The paymaster returns gas limits and init paymasterData (ending with
 * // PAYMASTER_SIG_MAGIC) so owners can sign in parallel without waiting
 * // for the final paymaster signature.
 * const { userOperation: commitOp } = await paymaster.createSponsorPaymasterUserOperation(
 *   smartAccount, userOp, bundlerRpc,
 *   sponsorshipPolicyId,
 *   { signingPhase: "commit" },
 * );
 *
 * // Sign the UserOperation (safe because the UserOp hash is stable —
 * // the PAYMASTER_SIG_MAGIC boundary ensures the hash stays the same
 * // whether init or final paymasterData is used).
 * commitOp.signature = smartAccount.signUserOperation(
 *   commitOp, [signer], chainId,
 * );
 *
 * // ── Step 2: FINALIZE ──
 * // Send the already-signed UserOperation back to the paymaster.
 * // The paymaster replaces the init paymasterData with the final
 * // paymaster signature. Gas estimation is skipped (already done in commit).
 * const { userOperation: finalOp } = await paymaster.createSponsorPaymasterUserOperation(
 *   smartAccount, commitOp, bundlerRpc,
 *   sponsorshipPolicyId,
 *   { signingPhase: "finalize" },
 * );
 *
 * // Send the finalized UserOperation to the bundler.
 * const response = await smartAccount.sendUserOperation(finalOp, bundlerRpc);
 * ```
 */
export interface CandidePaymasterContext {
	/** ERC-20 token address to use for gas payment. Omit for sponsored (gasless) operations. */
	token?: string;
	/** Sponsorship policy identifier for the Candide paymaster. */
	sponsorshipPolicyId?: string;
	/**
	 * Opt into the **parallel signing** two-phase flow. It only works on
	 * EntryPoint v0.9; the value is forwarded to the paymaster as is and the
	 * SDK does not check the EntryPoint version for you.
	 *
	 * Decouples owner signing from the paymaster's final signature, so owners
	 * can sign asynchronously on separate devices (multi-sig, hardware wallets,
	 * cross-chain multi-sig) without waiting for the paymaster. Works because
	 * EP v0.9 truncates `paymasterData` at the `PAYMASTER_SIG_MAGIC` boundary
	 * (`22e325a297439656`) when computing the UserOperation hash — the hash is
	 * identical whether `paymasterData` holds the init placeholder or the final
	 * signature, so owners can sign before the paymaster commits.
	 *
	 * - `"commit"` — first call: stub fields, gas estimation, returns init
	 *   `paymasterData` ending with `PAYMASTER_SIG_MAGIC`. Owners then sign.
	 * - `"finalize"` — second call: skips gas estimation, swaps the placeholder
	 *   for the real paymaster signature. Ready to send to the bundler.
	 *
	 * Omit for the default single-step (sequential) flow.
	 */
	signingPhase?: "commit" | "finalize";
}

export interface SmartAccountWithEntrypoint {
	/** The EntryPoint contract address this account targets */
	readonly entrypointAddress: string;
}

/**
 * Interface for smart accounts that support prepending an ERC-20 approval
 * to their callData so the token paymaster can collect gas fees.
 */
export interface PrependTokenPaymasterApproveAccount extends SmartAccountWithEntrypoint {
	/**
	 * Prepends a token approval call to the existing callData.
	 * @param callData - The original encoded callData
	 * @param tokenAddress - ERC-20 token address to approve
	 * @param paymasterAddress - Paymaster address to approve as spender
	 * @param approveAmount - Amount of tokens to approve
	 * @returns The modified callData with the approval prepended
	 */
	prependTokenPaymasterApproveToCallData(
		callData: string,
		tokenAddress: string,
		paymasterAddress: string,
		approveAmount: bigint,
	): string;
}

/** Known paymaster provider identifiers for provider-specific features (token quotes, etc.). */
export type Erc7677Provider = "pimlico" | "candide" | null;

/** Constructor options for {@link Erc7677Paymaster}. */
export interface Erc7677PaymasterConstructorOptions {
	/** Chain id as a bigint (e.g. `1n` for mainnet). Avoids a lookup at first use. */
	chainId?: bigint;
	/**
	 * Paymaster provider. `"auto"` (default) detects from the RPC URL.
	 * Set explicitly to override detection, or `null` to disable provider features.
	 */
	provider?: "auto" | Erc7677Provider;
}

/**
 * Base overrides for paymaster-assisted UserOperation creation.
 * Allows manually specifying the EntryPoint address instead of auto-detection.
 */
export interface BasePaymasterUserOperationOverrides {
	/** set the entrypoint address instead of determining it from the useroperation structure. */
	entrypoint?: string;
	/** When true, prepend an approve(0) call before the actual token approval. Required for tokens like USDT that don't allow changing a non-zero allowance directly. */
	resetApproval?: boolean;
	/**
	 * Token paymaster flows only: the allowance the prepended
	 * `approve(paymaster, amount)` grants, in the token's smallest unit. It
	 * replaces the default of twice the quoted `tokenCost` and is reported
	 * back as `tokenQuote.approveAmount`. Use it to cap what the signed
	 * operation can approve, e.g. at a maximum fee the user agreed to.
	 *
	 * The flow throws `PAYMASTER_ERROR` when the amount is below the quoted
	 * `tokenCost` (both values are in the error's `context`, as decimal
	 * strings), since such an approval can never cover the fee. `tokenCost`
	 * is quoted during the call, from the gas estimate and the provider's
	 * current exchange rate, so it is not known beforehand. It also throws
	 * when the paymaster's final response raises the cost above the amount
	 * (`context.quotedTokenCost` is then set as well, see
	 * `approveAmountPercentageMultiplier`).
	 *
	 * Ignored where no approval is built: sponsored operations, the
	 * `finalize` signing phase, and `Erc7677Paymaster` without a provider or
	 * `context.exchangeRate`.
	 */
	approveAmount?: bigint;
	/**
	 * Token paymaster flows only: sets the prepended approval relative to the
	 * quoted `tokenCost`, as a percent added on top of it, like the gas
	 * `*PercentageMultiplier` overrides. `20` approves `tokenCost` x 1.2, `0`
	 * approves exactly `tokenCost`, and leaving it unset keeps the default of
	 * twice `tokenCost` (the same as `100`). Fractions keep two decimals
	 * (`12.5`). The result is rounded down and reported back as
	 * `tokenQuote.approveAmount`.
	 *
	 * Use it when the approval should follow the quoted cost, which is only
	 * known during the call: one build then yields an operation whose
	 * approval is a known multiple of the fee. Must be a non-negative number.
	 * Throws `PAYMASTER_ERROR` when combined with `approveAmount`.
	 *
	 * Choosing a low value: `tokenCost` leaves out the paymaster contract's
	 * post-operation overhead, a fixed amount of gas (35,000 on Candide's
	 * paymasters, `postOpGas` from the quote on Pimlico's) charged at the
	 * operation's gas price. The most the contract can charge is `tokenCost`
	 * plus that term, so the gap is larger, in percent, the less gas the
	 * operation uses: `Erc7677Paymaster.decodeTokenQuote` returns the exact
	 * figure for a built operation as `maxTokenCost`. An approval below it
	 * still succeeds as long as the actual charge stays under the approval,
	 * and the charge is taken on the gas actually used, normally well below
	 * `tokenCost`. The operation fails only if the charge ends up above the
	 * approval.
	 *
	 * The flow also throws `PAYMASTER_ERROR` when the paymaster's final
	 * response raises the gas limits enough to put the operation's token cost
	 * above the approval. In that error `context.tokenCost` is the cost of the
	 * finished operation and `context.quotedTokenCost` the cost the approval
	 * was sized from. `quotedTokenCost` is only present on this error, which
	 * tells it apart from an `approveAmount` below the quoted cost, where
	 * `context.tokenCost` is the quoted cost. A larger value is the fix: a
	 * paymaster that always returns higher limits in its final response
	 * raises the cost on every build.
	 *
	 * Ignored in the same cases as `approveAmount`.
	 */
	approveAmountPercentageMultiplier?: number;
}

/**
 * Extended overrides for paymaster-assisted UserOperation creation with
 * fine-grained control over gas limits and estimation parameters.
 */
export interface GasPaymasterUserOperationOverrides extends BasePaymasterUserOperationOverrides {
	/** set the callGasLimit instead of estimating gas using the bundler*/
	callGasLimit?: bigint;
	/** set the verificationGasLimit instead of estimating gas using the bundler*/
	verificationGasLimit?: bigint;
	/** set the preVerificationGas instead of estimating gas using the bundler*/
	preVerificationGas?: bigint;

	/** set the callGasLimitPercentageMultiplier instead of estimating gas using the bundler*/
	callGasLimitPercentageMultiplier?: number;
	/** set the verificationGasLimitPercentageMultiplier instead of estimating gas using the bundler*/
	verificationGasLimitPercentageMultiplier?: number;
	/** set the preVerificationGasPercentageMultiplier instead of estimating gas using the bundler*/
	preVerificationGasPercentageMultiplier?: number;

	/** pass some state overrides for gas estimation */
	state_override_set?: StateOverrideSet;
}
