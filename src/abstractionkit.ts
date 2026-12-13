export { Calibur7702Account } from "./account/Calibur/Calibur7702Account";
export type {
	CaliburCreateUserOperationOverrides,
	CaliburKey,
	CaliburKeySettings,
	CaliburKeySettingsResult,
	CaliburSignatureOverrides,
	WebAuthnSignatureData,
} from "./account/Calibur/types";
export { CaliburKeyType } from "./account/Calibur/types";
export type { Allowance } from "./account/Safe/modules/AllowanceModule";
export {
	ALLOWANCE_MODULE_V0_1_0_ADDRESS,
	ALLOWANCE_MODULE_V0_1_1_ADDRESS,
	AllowanceModule,
} from "./account/Safe/modules/AllowanceModule";
export { SafeModule } from "./account/Safe/modules/SafeModule";
export type {
	RecoveryRequestTypedDataDomain,
	RecoveryRequestV1,
	RecoveryRequestV2,
	RecoveryRequestTypedMessageValue,
	RecoverySignaturePair,
} from "./account/Safe/modules/SocialRecoveryModule";
// ViemLocalAccountLike / ViemWalletClientLike / EthersWalletLike are NOT
// exported. They're internal structural shapes the adapters match against;
// callers pass concrete viem / ethers instances directly. If you need the
// input type for a wrapper, use `Parameters<typeof fromViem>[0]` etc.
export {
	EIP712_RECOVERY_MODULE_TYPE,
	EXECUTE_RECOVERY_PRIMARY_TYPE,
	SocialRecoveryModuleBase,
	SocialRecoveryModuleGracePeriodSelectorV1,
	SocialRecoveryModuleGracePeriodSelectorV2,
	SocialRecoveryModuleV1,
	SocialRecoveryModuleV2,
} from "./account/Safe/modules/SocialRecoveryModule";
export { SafeAccountV0_2_0 } from "./account/Safe/SafeAccountV0_2_0";
export { SafeAccountV0_3_0 } from "./account/Safe/SafeAccountV0_3_0";
export { SafeMultiChainSigAccountV1 } from "./account/Safe/SafeMultiChainSigAccount";
export { SafeMultiChainSigAccountV2 } from "./account/Safe/SafeMultiChainSigAccountV2";
export type {
	SafeMessageTypedDataDomain,
	SafeMessageTypedMessageValue,
} from "./account/Safe/safeMessage";
export {
	getSafeMessageEip712Data,
	SAFE_MESSAGE_MODULE_TYPE,
	SAFE_MESSAGE_PRIMARY_TYPE,
} from "./account/Safe/safeMessage";
export type {
	CreateUserOperationV6Overrides,
	CreateUserOperationV7Overrides,
	CreateUserOperationV9Overrides,
	ECDSAPublicAddress,
	InitCodeOverrides,
	SafeAccountSingleton,
	SafeSignatureOptions,
	SafeUserOperationTypedDataDomain,
	Signer,
	SignerSignaturePair,
	WebAuthnSignatureOverrides,
	WebauthnPublicKey,
	WebauthnSignatureData,
} from "./account/Safe/types";
export {
	EOADummySignerSignaturePair,
	SafeModuleExecutorFunctionSelector,
	WebauthnDummySignerSignaturePair,
} from "./account/Safe/types";
export { SendUseroperationResponse } from "./account/SendUseroperationResponse";
export { SmartAccount } from "./account/SmartAccount";
export { Simple7702Account } from "./account/simple/Simple7702Account";
export { Simple7702AccountV09 } from "./account/simple/Simple7702AccountV09";

export { Bundler } from "./Bundler";
export {
	BaseUserOperationDummyValues,
	CALIBUR_UNISWAP_V1_1_0_SINGLETON_ADDRESS,
	DEFAULT_SECP256R1_PRECOMPILE_ADDRESS,
	EIP712_MULTI_CHAIN_OPERATIONS_PRIMARY_TYPE,
	EIP712_MULTI_CHAIN_OPERATIONS_TYPE,
	EIP712_SAFE_OPERATION_PRIMARY_TYPE,
	EIP712_SAFE_OPERATION_V6_TYPE,
	EIP712_SAFE_OPERATION_V7_TYPE,
	ENTRYPOINT_V6,
	ENTRYPOINT_V7,
	ENTRYPOINT_V8,
	ENTRYPOINT_V9,
	Safe_L2_V1_4_1,
	Safe_L2_V1_5_0,
	SAFE_FALLBACK_HANDLER_STORAGE_SLOT,
	ZeroAddress,
} from "./constants";
export type { BasicErrorCode, BundlerErrorCode, JsonRpcErrorCode } from "./errors";
export { AbstractionKitError, parseAaCode } from "./errors";
export { SafeAccountFactory } from "./factory/SafeAccountFactory";
export { SmartAccountFactory } from "./factory/SmartAccountFactory";
export { ExperimentalAllowAllParallelPaymaster } from "./paymaster/AllowAllPaymaster";
export { CandidePaymaster } from "./paymaster/CandidePaymaster";
export type {
	Erc7677Context,
	Erc7677PaymasterFields,
	Erc7677StubDataResult,
} from "./paymaster/Erc7677Paymaster";
export { Erc7677Paymaster } from "./paymaster/Erc7677Paymaster";
export type {
	DecodedTokenQuote,
	DecodeTokenQuoteOverrides,
	KnownTokenPaymaster,
	TokenPaymasterProvider,
} from "./paymaster/decodeTokenQuote";
export type {
	AnyUserOperation,
	CandidePaymasterContext,
	Erc7677PaymasterConstructorOptions,
	Erc7677Provider,
	GasPaymasterUserOperationOverrides,
	PrependTokenPaymasterApproveAccount,
	SameUserOp,
} from "./paymaster/types";
export {
	createWorldIdSignal,
	WorldIdPermissionlessPaymaster,
} from "./paymaster/WorldIdPermissionlessPaymaster";
export type {
	FromSafeWebauthnParams,
	WebauthnAssertionFetcher,
} from "./account/Safe/adapters";
export {
	fromSafeWebauthn,
	pubkeyCoordinatesFromJson,
	pubkeyCoordinatesToJson,
	webauthnSignatureFromAssertion,
} from "./account/Safe/adapters";
export {
	fromEthersWallet,
	fromPrivateKey,
	fromViem,
	fromViemWalletClient,
} from "./signer/adapters";
// ─── Signer interface design (capability-oriented) ──────────────────────
// Named `ExternalSigner` (declaration and export alike) because the old
// package-level `Signer` is already taken by an owner-identifier union in
// Safe/types. An eventual rename there would free the unqualified `Signer`.
export type {
	ExternalSigner,
	MultiOpSignContext,
	SignContext,
	SignHashFn,
	SigningScheme,
	SignTypedDataFn,
	TypedData,
} from "./signer/types";
export type {
	AbiInputValue,
	AddressToState,
	ERC20Token,
	ERC20TokenWithExchangeRate,
	GasEstimationResult,
	JsonRpcError,
	JsonRpcParam,
	JsonRpcResponse,
	JsonRpcResult,
	Log,
	MetaTransaction,
	OnChainIdentifierParamsType,
	ParallelPaymasterInitValues,
	PaymasterMetadata,
	SingleTransactionTenderlySimulationResult,
	SponsorInfo,
	SponsorMetadata,
	StateOverrideSet,
	SupportedERC20TokensAndMetadata,
	SupportedERC20TokensAndMetadataWithExchangeRate,
	TenderlySimulationResult,
	TokenQuote,
	UserOperationByHashResult,
	UserOperationReceipt,
	UserOperationReceiptResult,
	UserOperationV6,
	UserOperationV7,
	UserOperationV8,
	UserOperationV9,
} from "./types";

export {
	BaseRpcTransport,
	HttpTransport,
	isEventfulTransport,
	isHttpTransport,
	JsonRpcNode,
	TransportRpcError,
} from "./transport";
export type {
	EthCallTransaction,
	EventfulTransport,
	HttpTransportOptions,
	JsonRpcEnvelope,
	ProviderRpcError,
	RequestArgs,
	RequestOptions,
	Transport,
} from "./transport";
export { GasOption, Operation, PolygonChain } from "./types";
export type { DepositInfo } from "./utils";
export {
	calculateUserOperationMaxGasCost,
	createCallData,
	createUserOperationHash,
	fetchAccountNonce,
	getFunctionSelector,
	sendJsonRpcRequest,
} from "./utils";
export type { UserOperationRevert } from "./userOperationRevert";
export { decodeUserOperationRevertReason } from "./userOperationRevert";
export type { Authorization7702, Authorization7702Hex } from "./utils7702";
export {
	createAndSignEip7702DelegationAuthorization,
	createAndSignEip7702RawTransaction,
	createAndSignLegacyRawTransaction,
	createEip7702DelegationAuthorizationHash,
	createEip7702TransactionHash,
	signHash,
} from "./utils7702";
export {
	callTenderlySimulateBundle,
	shareTenderlySimulationAndCreateLink,
	simulateSenderCallDataWithTenderly,
	simulateSenderCallDataWithTenderlyAndCreateShareLink,
	simulateUserOperationCallDataWithTenderly,
	simulateUserOperationCallDataWithTenderlyAndCreateShareLink,
	simulateUserOperationWithTenderly,
	simulateUserOperationWithTenderlyAndCreateShareLink,
} from "./utilsTenderly";
// Experimental: leanSPHINCS (post-quantum) owners of Safe accounts. Not ready for production.
export type { ExperimentalLeanSphincsPublicKey } from "./experimental/leanSphincs/ExperimentalLeanSphincsSigner";
export { ExperimentalLeanSphincsSigner } from "./experimental/leanSphincs/ExperimentalLeanSphincsSigner";
export type {
	ExperimentalLeanSphincsCreateUserOperationOverrides,
	ExperimentalLeanSphincsInitCodeOverrides,
	ExperimentalLeanSphincsOperationSigner,
	ExperimentalLeanSphincsOverridesOption,
	ExperimentalLeanSphincsSafeSigner,
	ExperimentalLeanSphincsSignatureOptions,
	ExperimentalLeanSphincsSignerSignaturePair,
	ExperimentalLeanSphincsSigningOptions,
	ExperimentalLeanSphincsUserOperationToSign,
} from "./experimental/leanSphincs/ExperimentalSafeLeanSphincsAccount";
export { ExperimentalSafeLeanSphincsAccount } from "./experimental/leanSphincs/ExperimentalSafeLeanSphincsAccount";
export type {
	ExperimentalLeanSphincsKeySigner,
	ExperimentalLeanSphincsSafeInitializerParams,
	ExperimentalLeanSphincsVerifierOverrides,
	FromExperimentalSafeLeanSphincsParams,
} from "./experimental/leanSphincs/ExperimentalSafeLeanSphincsVerifier";
export {
	ExperimentalSafeLeanSphincsVerifier,
	fromExperimentalSafeLeanSphincs,
} from "./experimental/leanSphincs/ExperimentalSafeLeanSphincsVerifier";

// Experimental: Falcon and WebAuthn ML-DSA (post-quantum) owners of Safe accounts, and
// simple accounts owned with leanSPHINCS and Falcon keys. Not ready for production.
export type {
	ExperimentalFalconKeySigner,
	ExperimentalFalconPublicKey,
} from "./experimental/falcon/types";
export { ExperimentalFalconSigner } from "./experimental/falcon/ExperimentalFalconSigner";
export type {
	ExperimentalFalconSafeInitializerParams,
	ExperimentalFalconVerifierOverrides,
	FromExperimentalSafeFalconParams,
} from "./experimental/falcon/ExperimentalSafeFalconVerifier";
export {
	ExperimentalSafeFalconVerifier,
	fromExperimentalSafeFalcon,
} from "./experimental/falcon/ExperimentalSafeFalconVerifier";
export type {
	ExperimentalWebAuthnMlDsaAssertion,
	ExperimentalWebAuthnMlDsaKeySigner,
	ExperimentalWebAuthnMlDsaPublicKey,
	ExperimentalWebAuthnMlDsaSafeInitializerParams,
	ExperimentalWebAuthnMlDsaVerifierOverrides,
	FromExperimentalSafeWebAuthnMlDsaParams,
} from "./experimental/webAuthnMlDsa/ExperimentalSafeWebAuthnMlDsaVerifier";
export {
	ExperimentalSafeWebAuthnMlDsaVerifier,
	fromExperimentalSafeWebAuthnMlDsa,
} from "./experimental/webAuthnMlDsa/ExperimentalSafeWebAuthnMlDsaVerifier";
export type {
	ExperimentalPostQuantumKeySigner,
	ExperimentalPostQuantumPublicKey,
	ExperimentalPostQuantumSafeInitializerParams,
	ExperimentalPostQuantumVerifierOverrides,
} from "./experimental/postQuantum";
export type { ExperimentalSharedSignerSafeInitializerParams } from "./experimental/safeSignerContracts";
export type {
	ExperimentalSimplePostQuantumCreateUserOperationOverrides,
	ExperimentalSimplePostQuantumInitOverrides,
} from "./experimental/simple/ExperimentalSimplePostQuantumAccount";
export { ExperimentalSimplePostQuantumAccount } from "./experimental/simple/ExperimentalSimplePostQuantumAccount";
export type { ExperimentalSimpleLeanSphincsKeySigner } from "./experimental/simple/ExperimentalSimpleLeanSphincsAccount";
export { ExperimentalSimpleLeanSphincsAccount } from "./experimental/simple/ExperimentalSimpleLeanSphincsAccount";
export { ExperimentalSimpleFalconAccount } from "./experimental/simple/ExperimentalSimpleFalconAccount";

// Experimental: a passkey as the source of a post-quantum key, through the PRF extension of WebAuthn.
export type {
	ExperimentalPasskeyCredentialsContainer,
	ExperimentalPasskeyPrfCredential,
	ExperimentalPasskeyPrfExtension,
	ExperimentalPasskeyPrfScheme,
	ExperimentalPasskeyPrfSeedOptions,
	ExperimentalRequestPasskeyPrfOutputParams,
} from "./experimental/passkeyPrf";
export {
	EXPERIMENTAL_PASSKEY_PRF_DEFAULT_INPUT,
	experimentalCreatePasskeyPrfExtension,
	experimentalDeriveSeedFromPasskeyPrf,
	experimentalGetPasskeyPrfOutput,
	experimentalRequestPasskeyPrfOutput,
} from "./experimental/passkeyPrf";
