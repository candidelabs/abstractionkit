// Compile-time checks: the multi-operation sign methods and hash helpers accept
// a validity window in `options`, and reject options they do not use.
import {
	type ExternalSigner,
	type MultiOpSignContext,
	SafeMultiChainSigAccountV1,
	type UserOperationV9,
} from "../../src/index";

declare const account: SafeMultiChainSigAccountV1;
declare const userOperation: UserOperationV9;
declare const signer: ExternalSigner<MultiOpSignContext<UserOperationV9>>;

const chainId = 1n;
const options = { validAfter: 1n, validUntil: 100n };

const signed: string[] = account.signUserOperations([{ userOperation, chainId, options: { validUntil: 100n } }], ["0x"]);
const signedAsync: Promise<string[]> = account.signUserOperationsWithSigners(
	[{ userOperation, chainId, options: { validUntil: 100n } }],
	[signer],
);
const hash: string = SafeMultiChainSigAccountV1.getMultiChainSingleSignatureUserOperationsEip712Hash([
	{ userOperation, chainId, options: { validUntil: 100n } },
	{ userOperation, chainId, options },
]);
const data = SafeMultiChainSigAccountV1.getMultiChainSingleSignatureUserOperationsEip712Data([
	{ userOperation, chainId, options: { validUntil: 100n } },
	{ userOperation, chainId, options },
]);

// These methods always use the account's own module.
account.signUserOperations(
	// @ts-expect-error safe4337ModuleAddress is not a per-operation signing option
	[{ userOperation, chainId, options: { safe4337ModuleAddress: "0x" } }],
	["0x"],
);

void signed;
void signedAsync;
void hash;
void data;
