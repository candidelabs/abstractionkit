import type { HDAccount, LocalAccount, PrivateKeyAccount } from "viem";
import {
	experimentalCreatePasskeyPrfExtension,
	experimentalDeriveSeedFromPasskeyPrf,
	type ExperimentalFalconKeySigner,
	ExperimentalFalconSigner,
	experimentalGetPasskeyPrfOutput,
	ExperimentalLeanSphincsSigner,
	type ExperimentalPasskeyPrfExtension,
	type ExperimentalPostQuantumPublicKey,
	experimentalRequestPasskeyPrfOutput,
	ExperimentalSafeFalconVerifier,
	ExperimentalSafeLeanSphincsAccount,
	ExperimentalSafeLeanSphincsVerifier,
	ExperimentalSafeWebAuthnMlDsaVerifier,
	ExperimentalSimpleFalconAccount,
	ExperimentalSimpleLeanSphincsAccount,
	type ExperimentalWebAuthnMlDsaKeySigner,
	type ExternalSigner,
	fromEthersWallet,
	fromExperimentalSafeFalcon,
	fromExperimentalSafeLeanSphincs,
	fromExperimentalSafeWebAuthnMlDsa,
	fromPrivateKey,
	fromSafeWebauthn,
	fromViem,
	type MultiOpSignContext,
	SafeMultiChainSigAccountV1,
	SafeMultiChainSigAccountV2,
	type SignContext,
	type TypedData,
	type UserOperationV9,
} from "../../src/index";

const address = "0x0000000000000000000000000000000000000001" as const;
const signature = "0x1234" as `0x${string}`;

const hashOnlySigner: ExternalSigner = {
	address,
	signHash: async (_hash) => signature,
};

const typedDataOnlySigner: ExternalSigner = {
	address,
	signTypedData: async (_typedData) => signature,
};

const dualSchemeSigner: ExternalSigner<SignContext<UserOperationV9>> = {
	address,
	signHash: async (_hash, context) => {
		context.userOperation.sender;
		context.chainId;
		context.entryPoint;
		return signature;
	},
	signTypedData: async (_typedData, context) => {
		context.userOperation.sender;
		return signature;
	},
};

const multiOpSigner: ExternalSigner<MultiOpSignContext<UserOperationV9>> = {
	address,
	signHash: async (_hash, context) => {
		context.userOperations[0]?.chainId;
		context.entryPoint;
		return signature;
	},
};

const typedData: TypedData = {
	domain: {
		name: "Safe",
		version: "1",
		chainId: 1n,
		verifyingContract: address,
	},
	types: {
		SafeOp: [{ name: "sender", type: "address" }],
	},
	primaryType: "SafeOp",
	message: { sender: address },
};

void typedData;
void hashOnlySigner;
void typedDataOnlySigner;
void dualSchemeSigner;
void multiOpSigner;

const universalSigner: ExternalSigner<unknown> = fromPrivateKey(`0x${"11".repeat(32)}`);
void universalSigner;

const ethersLikeSigner = fromEthersWallet({
	address,
	signingKey: {
		sign: () => ({ serialized: signature }),
	},
	signTypedData: async () => signature,
});
void ethersLikeSigner;

const webauthnSigner: ExternalSigner<unknown> = fromSafeWebauthn({
	publicKey: { x: 1n, y: 2n },
	isInit: true,
	accountClass: {
		DEFAULT_WEB_AUTHN_SHARED_SIGNER: address,
		DEFAULT_WEB_AUTHN_SIGNER_FACTORY: address,
		DEFAULT_WEB_AUTHN_SIGNER_SINGLETON: address,
		DEFAULT_WEB_AUTHN_SIGNER_PROXY_CREATION_CODE: "0x00",
		DEFAULT_WEB_AUTHN_PRECOMPILE: address,
		DEFAULT_WEB_AUTHN_CONTRACT_VERIFIER: address,
	},
	getAssertion: async () => ({
		authenticatorData: new Uint8Array(37).buffer,
		clientDataFields: "0x",
		rs: [1n, 2n],
	}),
});
void webauthnSigner;

// Experimental leanSPHINCS: a signer of the SDK, or anything with the public
// key and a signHash, wrapped as a contract ExternalSigner.
const leanSphincsKey: ExperimentalLeanSphincsSigner = ExperimentalLeanSphincsSigner.fromSeed(
	new Uint8Array(32),
);
const leanSphincsSigner: ExternalSigner<unknown> = fromExperimentalSafeLeanSphincs({
	signer: leanSphincsKey,
	isInit: true,
});
void leanSphincsSigner;
const remoteLeanSphincsSigner: ExternalSigner<unknown> = fromExperimentalSafeLeanSphincs({
	signer: {
		publicKey: { publicSeed: "0x00", root: "0x00" },
		signHash: async () => signature,
	},
	isInit: false,
	leanSphincsSignerFactory: address,
});
void remoteLeanSphincsSigner;
const leanSphincsOwner: string = ExperimentalSafeLeanSphincsVerifier.createSignerAddress(
	leanSphincsKey.publicKey,
);
void leanSphincsOwner;

// The experimental account takes a leanSPHINCS public key wherever the Safe
// account classes take a signer, and is a SafeMultiChainSigAccountV2.
const leanSphincsAccount: ExperimentalSafeLeanSphincsAccount =
	ExperimentalSafeLeanSphincsAccount.initializeNewAccount([leanSphincsKey.publicKey, address], {
		threshold: 2,
		experimentalLeanSphincsOverrides: { leanSphincsSharedSigner: address },
	});
const asMultiChainAccount: SafeMultiChainSigAccountV2 = leanSphincsAccount;
void asMultiChainAccount;
const leanSphincsAccountAddress: string = ExperimentalSafeLeanSphincsAccount.createAccountAddress([
	leanSphincsKey.publicKey,
]);
void leanSphincsAccountAddress;
void leanSphincsAccount.createUserOperation([], undefined, undefined, {
	expectedSigners: [leanSphincsKey.publicKey, address, { x: 1n, y: 2n }],
});
void leanSphincsAccount.createUserOperation([], undefined, undefined, {
	dummySignerSignaturePairs: [{ signer: leanSphincsKey.publicKey, signature }],
});
const leanSphincsSignature: string = leanSphincsAccount.formatUserOperationSignature(
	[{ signer: leanSphincsKey.publicKey, signature }],
	{ isInit: false },
);
void leanSphincsSignature;
void leanSphincsAccount.createSwapOwnerMetaTransactions(
	"http://localhost",
	leanSphincsKey.publicKey,
	address,
);
// leanSPHINCS is the signing default of the account: signers are given as they
// are, with the private keys of ECDSA co-owners. The account holds no key.
const attachedLeanSphincsAccount = new ExperimentalSafeLeanSphincsAccount(address);
const dummyLeanSphincsPair: { signer: unknown; signature: string } =
	ExperimentalSafeLeanSphincsAccount.DUMMY_SIGNER_SIGNATURE_PAIR;
void dummyLeanSphincsPair;
const leanSphincsAllowance: bigint =
	ExperimentalSafeLeanSphincsAccount.DUMMY_SIGNATURE_VERIFICATION_GAS_ALLOWANCE;
void leanSphincsAllowance;
const signedWithLeanSphincs: string = attachedLeanSphincsAccount.signUserOperation(
	{} as UserOperationV9,
	[leanSphincsKey, "0x01"],
	1n,
	{ isInit: false, validAfter: 0n },
);
void signedWithLeanSphincs;
const signedOperations: string[] = attachedLeanSphincsAccount.signUserOperations(
	[{ chainId: 1n, userOperation: {} as UserOperationV9 }],
	[leanSphincsKey],
);
void signedOperations;
const signedWithSigners: Promise<string> = attachedLeanSphincsAccount.signUserOperationWithSigners(
	{} as UserOperationV9,
	[leanSphincsKey, leanSphincsSigner, { publicKey: leanSphincsKey.publicKey, signHash: async () => signature }],
	1n,
);
void signedWithSigners;
// @ts-expect-error the account is not told its owners: it has no such option
new ExperimentalSafeLeanSphincsAccount(address, { owners: [leanSphincsKey.publicKey] });
// @ts-expect-error a public key is not a signer: it cannot sign
attachedLeanSphincsAccount.signUserOperation({} as UserOperationV9, [leanSphincsKey.publicKey], 1n);

const leanSphincsMerkleSignatures: string[] =
	ExperimentalSafeLeanSphincsAccount.formatSignaturesToUseroperationsSignatures(
		[
			{
				chainId: 1n,
				userOperation: {} as UserOperationV9,
				webAuthnSignatureOverrides: { isInit: true },
				experimentalLeanSphincsOverrides: { leanSphincsSharedSigner: address },
			},
		],
		[{ signer: leanSphincsKey.publicKey, signature }, { signer: address, signature }],
	);
void leanSphincsMerkleSignatures;
// the other Safe account classes do not take a leanSPHINCS public key
// @ts-expect-error a leanSPHINCS public key is not a Signer of SafeMultiChainSigAccountV2
SafeMultiChainSigAccountV2.initializeNewAccount([leanSphincsKey.publicKey]);

const safe = SafeMultiChainSigAccountV1.initializeNewAccount([address]);
const userOperationV9: UserOperationV9 = {
	sender: address,
	nonce: 0n,
	factory: null,
	factoryData: null,
	callData: "0x",
	callGasLimit: 1n,
	verificationGasLimit: 1n,
	preVerificationGas: 1n,
	maxFeePerGas: 1n,
	maxPriorityFeePerGas: 1n,
	paymaster: null,
	paymasterVerificationGasLimit: null,
	paymasterPostOpGasLimit: null,
	paymasterData: null,
	signature: "0x",
	eip7702Auth: null,
};
void safe.estimateUserOperationGas(userOperationV9, "http://localhost:4337", {
	expectedSigners: [address],
});

// fromViem takes viem's own account types. `LocalAccount` declares `sign` as
// optional (a custom `toAccount` may leave it out), so requiring it rejected
// the type the adapter's documentation names.
declare const localAccount: LocalAccount;
declare const privateKeyAccount: PrivateKeyAccount;
declare const hdAccount: HDAccount;
const fromLocalAccount: ExternalSigner<unknown> = fromViem(localAccount);
const fromPrivateKeyAccount: ExternalSigner<unknown> = fromViem(privateKeyAccount);
const fromHdAccount: ExternalSigner<unknown> = fromViem(hdAccount);
void fromLocalAccount;
void fromPrivateKeyAccount;
void fromHdAccount;

// Experimental Falcon and WebAuthn ML-DSA: the SDK signs with neither, a
// signer is an object with the public key and what signs.
const falconSigner: ExperimentalFalconKeySigner = {
	publicKey: { falconPublicKey: "0x00" },
	signMessage: async () => signature,
};
const mlDsaSigner: ExperimentalWebAuthnMlDsaKeySigner = {
	publicKey: { expandedPublicKey: "0x00" },
	signChallenge: () => ({ authenticatorData: "0x", clientDataFields: "", signature }),
};
const falconExternalSigner: ExternalSigner<unknown> = fromExperimentalSafeFalcon({
	signer: falconSigner,
	isInit: true,
	falconVerifier: address,
});
void falconExternalSigner;
const mlDsaExternalSigner: ExternalSigner<unknown> = fromExperimentalSafeWebAuthnMlDsa({
	signer: mlDsaSigner,
	isInit: false,
	webAuthnMlDsaSignerFactory: address,
});
void mlDsaExternalSigner;
const falconOwner: string = ExperimentalSafeFalconVerifier.createSignerAddress(falconSigner.publicKey);
const mlDsaOwner: string = ExperimentalSafeWebAuthnMlDsaVerifier.createSignerAddress(
	mlDsaSigner.publicKey,
);
void [falconOwner, mlDsaOwner];

// The experimental Safe account takes them wherever it takes a leanSPHINCS key.
const postQuantumKeys: ExperimentalPostQuantumPublicKey[] = [
	falconSigner.publicKey,
	mlDsaSigner.publicKey,
	leanSphincsKey.publicKey,
];
void postQuantumKeys;
const falconSafe: ExperimentalSafeLeanSphincsAccount =
	ExperimentalSafeLeanSphincsAccount.initializeNewAccount([falconSigner.publicKey, address], {
		experimentalLeanSphincsOverrides: { falconSharedSigner: address, webAuthnMlDsaVerifier: address },
	});
void falconSafe.createUserOperation([], undefined, undefined, {
	expectedSigners: [falconSigner.publicKey, mlDsaSigner.publicKey, address],
});
const falconSafeSignature: Promise<string> = falconSafe.signUserOperationWithSigners(
	{} as UserOperationV9,
	[falconSigner, mlDsaSigner, leanSphincsKey],
	1n,
);
void falconSafeSignature;

// The experimental simple accounts: a key in place of the ECDSA owner.
const simpleLeanSphincs: ExperimentalSimpleLeanSphincsAccount =
	ExperimentalSimpleLeanSphincsAccount.initializeNewAccount(leanSphincsKey.publicKey, { salt: 1n });
const simpleLeanSphincsSignature: string = simpleLeanSphincs.signUserOperation(
	{} as UserOperationV9,
	leanSphincsKey,
	1n,
);
void simpleLeanSphincsSignature;
const simpleFalcon: ExperimentalSimpleFalconAccount = new ExperimentalSimpleFalconAccount(address);
const simpleFalconSignature: Promise<string> = simpleFalcon.signUserOperationWithSigner(
	{} as UserOperationV9,
	falconSigner,
	1n,
);
void simpleFalconSignature;
const simpleOperation: Promise<UserOperationV9> = simpleFalcon.createUserOperation(
	[simpleFalcon.createSetPublicKeyMetaTransaction(falconSigner.publicKey)],
	undefined,
	undefined,
	{ nonce: 1n },
);
void simpleOperation;

// The Falcon signer of the SDK is a Falcon key signer, and the ML-DSA helper expands a public key.
const sdkFalconSigner: ExperimentalFalconKeySigner = ExperimentalFalconSigner.fromSeed(new Uint8Array(32));
const sdkFalconSignature: string = ExperimentalFalconSigner.fromSeed("0x00").signMessage("0x00");
void [sdkFalconSigner, sdkFalconSignature];
const expandedMlDsaKey: ExperimentalPostQuantumPublicKey =
	ExperimentalSafeWebAuthnMlDsaVerifier.expandPublicKey(new Uint8Array(1312));
void expandedMlDsaKey;

// A passkey as the source of a key: the PRF extension, its output, and the signers of it.
const prfExtension: ExperimentalPasskeyPrfExtension = experimentalCreatePasskeyPrfExtension();
void prfExtension;
const prfOutput: Uint8Array = experimentalGetPasskeyPrfOutput({
	getClientExtensionResults: () => ({}),
});
const requestedPrfOutput: Promise<Uint8Array> = experimentalRequestPasskeyPrfOutput({
	rpId: "example.com",
	credentialId: new Uint8Array(20),
	credentials: { get: async () => null },
});
void requestedPrfOutput;
const prfSeed: string = experimentalDeriveSeedFromPasskeyPrf(prfOutput, "leanSPHINCS", { index: 1 });
void prfSeed;
const prfLeanSphincsKey: ExperimentalLeanSphincsSigner =
	ExperimentalLeanSphincsSigner.fromPasskeyPrf(prfOutput);
const prfFalconKey: ExperimentalFalconSigner = ExperimentalFalconSigner.fromPasskeyPrf(prfOutput, {
	index: 2,
});
void [prfLeanSphincsKey, prfFalconKey];
