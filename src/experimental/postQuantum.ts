import type { ExternalSigner } from "src/signer/types";
import type { MetaTransaction } from "src/types";
import type { SignerSignaturePair } from "../account/Safe/types";
import {
	type ExperimentalFalconSafeInitializerParams,
	type ExperimentalFalconVerifierOverrides,
	ExperimentalSafeFalconVerifier,
	fromExperimentalSafeFalcon,
} from "./falcon/ExperimentalSafeFalconVerifier";
import {
	type ExperimentalFalconKeySigner,
	type ExperimentalFalconPublicKey,
	isExperimentalFalconKeySigner,
	isExperimentalFalconPublicKey,
} from "./falcon/types";
import type { ExperimentalLeanSphincsPublicKey } from "./leanSphincs/ExperimentalLeanSphincsSigner";
import {
	type ExperimentalLeanSphincsKeySigner,
	type ExperimentalLeanSphincsSafeInitializerParams,
	type ExperimentalLeanSphincsVerifierOverrides,
	ExperimentalSafeLeanSphincsVerifier,
	fromExperimentalSafeLeanSphincs,
} from "./leanSphincs/ExperimentalSafeLeanSphincsVerifier";
import {
	ExperimentalSafeWebAuthnMlDsaVerifier,
	type ExperimentalWebAuthnMlDsaKeySigner,
	type ExperimentalWebAuthnMlDsaPublicKey,
	type ExperimentalWebAuthnMlDsaSafeInitializerParams,
	type ExperimentalWebAuthnMlDsaVerifierOverrides,
	fromExperimentalSafeWebAuthnMlDsa,
	isExperimentalWebAuthnMlDsaKeySigner,
	isExperimentalWebAuthnMlDsaPublicKey,
} from "./webAuthnMlDsa/ExperimentalSafeWebAuthnMlDsaVerifier";

// The post-quantum keys that own a Safe through signer contracts in the
// style of the Safe passkey module, as one kind of thing: what
// ExperimentalSafeLeanSphincsAccount handles its keys through.

/** A post-quantum public key that can own a Safe: leanSPHINCS, Falcon, or a WebAuthn ML-DSA credential. */
export type ExperimentalPostQuantumPublicKey =
	| ExperimentalLeanSphincsPublicKey
	| ExperimentalFalconPublicKey
	| ExperimentalWebAuthnMlDsaPublicKey;

/** What signs with a post-quantum key: the key signer of its scheme. */
export type ExperimentalPostQuantumKeySigner =
	| ExperimentalLeanSphincsKeySigner
	| ExperimentalFalconKeySigner
	| ExperimentalWebAuthnMlDsaKeySigner;

/**
 * Overrides of the signer contracts of every post-quantum scheme: those of
 * leanSPHINCS, of Falcon and of WebAuthn ML-DSA, whose names do not
 * overlap.
 */
export type ExperimentalPostQuantumVerifierOverrides = ExperimentalLeanSphincsVerifierOverrides &
	ExperimentalFalconVerifierOverrides &
	ExperimentalWebAuthnMlDsaVerifierOverrides;

/** The parameters of the `setup` of a new Safe owned with a post-quantum key through its shared signer. */
export type ExperimentalPostQuantumSafeInitializerParams =
	ExperimentalLeanSphincsSafeInitializerParams &
		ExperimentalFalconSafeInitializerParams &
		ExperimentalWebAuthnMlDsaSafeInitializerParams;

function isLeanSphincsPublicKey(value: unknown): value is ExperimentalLeanSphincsPublicKey {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as ExperimentalLeanSphincsPublicKey).publicSeed === "string" &&
		typeof (value as ExperimentalLeanSphincsPublicKey).root === "string"
	);
}

function isLeanSphincsKeySigner(value: unknown): value is ExperimentalLeanSphincsKeySigner {
	return (
		typeof value === "object" &&
		value !== null &&
		isLeanSphincsPublicKey((value as ExperimentalLeanSphincsKeySigner).publicKey) &&
		typeof (value as ExperimentalLeanSphincsKeySigner).signHash === "function"
	);
}

export function isExperimentalPostQuantumPublicKey(
	value: unknown,
): value is ExperimentalPostQuantumPublicKey {
	return (
		isLeanSphincsPublicKey(value) ||
		isExperimentalFalconPublicKey(value) ||
		isExperimentalWebAuthnMlDsaPublicKey(value)
	);
}

export function isExperimentalPostQuantumKeySigner(
	value: unknown,
): value is ExperimentalPostQuantumKeySigner {
	return (
		isLeanSphincsKeySigner(value) ||
		isExperimentalFalconKeySigner(value) ||
		isExperimentalWebAuthnMlDsaKeySigner(value)
	);
}

/** What the helpers of a scheme do for the account class, for a key of that scheme. */
interface Scheme<K> {
	name: string;
	/** The gas to add to a `verificationGasLimit` estimated with the dummy signature of an owner of this scheme. */
	dummyOwnerVerificationGasAllowance: bigint;
	/** The same, when the dummy signature is of no owner: the default estimation of an account. */
	dummyNonOwnerVerificationGasAllowance: bigint;
	sharedSigner(overrides: ExperimentalPostQuantumVerifierOverrides): string;
	createSignerAddress(publicKey: K, overrides: ExperimentalPostQuantumVerifierOverrides): string;
	createDeploySignerMetaTransaction(
		publicKey: K,
		overrides: ExperimentalPostQuantumVerifierOverrides,
	): MetaTransaction;
	createReplaceSharedSignerMetaTransactions(
		accountAddress: string,
		publicKey: K,
		overrides: ExperimentalPostQuantumVerifierOverrides & { prevOwner?: string },
	): [MetaTransaction, MetaTransaction];
	createSafeInitializerCallData(
		publicKey: K,
		params: ExperimentalPostQuantumSafeInitializerParams,
	): string;
	createSignerSignaturePair(signerAddress: string, signature: string): SignerSignaturePair;
	createDummySignerSignaturePair(signerAddress: string): SignerSignaturePair;
}

const LEAN_SPHINCS: Scheme<ExperimentalLeanSphincsPublicKey> = {
	name: "leanSPHINCS",
	// the verifier runs on the dummy signature of an owner as on a real one
	dummyOwnerVerificationGasAllowance: 0n,
	// about 160,000 gas, of which the margin that SafeAccount adds for a dummy
	// signer leaves some 15,000 uncovered (measured against the Voltaire bundler)
	dummyNonOwnerVerificationGasAllowance: 60_000n,
	sharedSigner: (overrides) =>
		overrides.leanSphincsSharedSigner ??
		ExperimentalSafeLeanSphincsVerifier.DEFAULT_LEAN_SPHINCS_SHARED_SIGNER,
	createSignerAddress: (k, o) => ExperimentalSafeLeanSphincsVerifier.createSignerAddress(k, o),
	createDeploySignerMetaTransaction: (k, o) =>
		ExperimentalSafeLeanSphincsVerifier.createDeploySignerMetaTransaction(k, o),
	createReplaceSharedSignerMetaTransactions: (a, k, o) =>
		ExperimentalSafeLeanSphincsVerifier.createReplaceSharedSignerMetaTransactions(a, k, o),
	createSafeInitializerCallData: (k, p) =>
		ExperimentalSafeLeanSphincsVerifier.createSafeInitializerCallData(k, p),
	createSignerSignaturePair: (a, s) =>
		ExperimentalSafeLeanSphincsVerifier.createSignerSignaturePair(a, s),
	createDummySignerSignaturePair: (a) =>
		ExperimentalSafeLeanSphincsVerifier.createDummySignerSignaturePair(a),
};

const FALCON: Scheme<ExperimentalFalconPublicKey> = {
	name: "Falcon",
	// the dummy signature carries no owner's key: the verifier is not called
	dummyOwnerVerificationGasAllowance: ExperimentalSafeFalconVerifier.VERIFICATION_GAS_ALLOWANCE,
	dummyNonOwnerVerificationGasAllowance: ExperimentalSafeFalconVerifier.VERIFICATION_GAS_ALLOWANCE,
	sharedSigner: (overrides) =>
		overrides.falconSharedSigner ?? ExperimentalSafeFalconVerifier.DEFAULT_FALCON_SHARED_SIGNER,
	createSignerAddress: (k, o) => ExperimentalSafeFalconVerifier.createSignerAddress(k, o),
	createDeploySignerMetaTransaction: (k, o) =>
		ExperimentalSafeFalconVerifier.createDeploySignerMetaTransaction(k, o),
	createReplaceSharedSignerMetaTransactions: (a, k, o) =>
		ExperimentalSafeFalconVerifier.createReplaceSharedSignerMetaTransactions(a, k, o),
	createSafeInitializerCallData: (k, p) =>
		ExperimentalSafeFalconVerifier.createSafeInitializerCallData(k, p),
	createSignerSignaturePair: (a, s) =>
		ExperimentalSafeFalconVerifier.createSignerSignaturePair(a, s),
	createDummySignerSignaturePair: (a) =>
		ExperimentalSafeFalconVerifier.createDummySignerSignaturePair(a),
};

const WEBAUTHN_ML_DSA: Scheme<ExperimentalWebAuthnMlDsaPublicKey> = {
	name: "WebAuthn ML-DSA",
	// the dummy signature has no user verification flag: the verifier is not called
	dummyOwnerVerificationGasAllowance:
		ExperimentalSafeWebAuthnMlDsaVerifier.VERIFICATION_GAS_ALLOWANCE,
	dummyNonOwnerVerificationGasAllowance:
		ExperimentalSafeWebAuthnMlDsaVerifier.VERIFICATION_GAS_ALLOWANCE,
	sharedSigner: (overrides) =>
		overrides.webAuthnMlDsaSharedSigner ??
		ExperimentalSafeWebAuthnMlDsaVerifier.DEFAULT_WEBAUTHN_ML_DSA_SHARED_SIGNER,
	createSignerAddress: (k, o) => ExperimentalSafeWebAuthnMlDsaVerifier.createSignerAddress(k, o),
	createDeploySignerMetaTransaction: (k, o) =>
		ExperimentalSafeWebAuthnMlDsaVerifier.createDeploySignerMetaTransaction(k, o),
	createReplaceSharedSignerMetaTransactions: (a, k, o) =>
		ExperimentalSafeWebAuthnMlDsaVerifier.createReplaceSharedSignerMetaTransactions(a, k, o),
	createSafeInitializerCallData: (k, p) =>
		ExperimentalSafeWebAuthnMlDsaVerifier.createSafeInitializerCallData(k, p),
	createSignerSignaturePair: (a, s) =>
		ExperimentalSafeWebAuthnMlDsaVerifier.createSignerSignaturePair(a, s),
	createDummySignerSignaturePair: (a) =>
		ExperimentalSafeWebAuthnMlDsaVerifier.createDummySignerSignaturePair(a),
};

function schemeOf(
	publicKey: ExperimentalPostQuantumPublicKey,
): Scheme<ExperimentalPostQuantumPublicKey> {
	if (isLeanSphincsPublicKey(publicKey)) {
		return LEAN_SPHINCS as Scheme<ExperimentalPostQuantumPublicKey>;
	}
	if (isExperimentalFalconPublicKey(publicKey)) {
		return FALCON as Scheme<ExperimentalPostQuantumPublicKey>;
	}
	if (isExperimentalWebAuthnMlDsaPublicKey(publicKey)) {
		return WEBAUTHN_ML_DSA as Scheme<ExperimentalPostQuantumPublicKey>;
	}
	throw new TypeError("not a post-quantum public key: leanSPHINCS, Falcon or WebAuthn ML-DSA");
}

/**
 * The helpers of the signer contracts of a post-quantum key, whatever its
 * scheme: each call goes to the helper class of the scheme of the key
 * (`ExperimentalSafeLeanSphincsVerifier`, `ExperimentalSafeFalconVerifier`,
 * `ExperimentalSafeWebAuthnMlDsaVerifier`).
 */
export const ExperimentalPostQuantumSigners = {
	/** The name of the scheme of a key, for messages. */
	schemeName(publicKey: ExperimentalPostQuantumPublicKey): string {
		return schemeOf(publicKey).name;
	},

	/** The shared signer of the scheme of a key. */
	sharedSigner(
		publicKey: ExperimentalPostQuantumPublicKey,
		overrides: ExperimentalPostQuantumVerifierOverrides = {},
	): string {
		return schemeOf(publicKey).sharedSigner(overrides);
	},

	/** The address of the signer proxy of a key. */
	createSignerAddress(
		publicKey: ExperimentalPostQuantumPublicKey,
		overrides: ExperimentalPostQuantumVerifierOverrides = {},
	): string {
		return schemeOf(publicKey).createSignerAddress(publicKey, overrides);
	},

	/** A MetaTransaction that creates the signer proxy of a key. */
	createDeploySignerMetaTransaction(
		publicKey: ExperimentalPostQuantumPublicKey,
		overrides: ExperimentalPostQuantumVerifierOverrides = {},
	): MetaTransaction {
		return schemeOf(publicKey).createDeploySignerMetaTransaction(publicKey, overrides);
	},

	/** The MetaTransactions that replace the shared signer of a Safe with the signer proxy of a key. */
	createReplaceSharedSignerMetaTransactions(
		accountAddress: string,
		publicKey: ExperimentalPostQuantumPublicKey,
		overrides: ExperimentalPostQuantumVerifierOverrides & { prevOwner?: string } = {},
	): [MetaTransaction, MetaTransaction] {
		return schemeOf(publicKey).createReplaceSharedSignerMetaTransactions(
			accountAddress,
			publicKey,
			overrides,
		);
	},

	/** The `setup` call data of a Safe owned with a key through the shared signer of its scheme. */
	createSafeInitializerCallData(
		publicKey: ExperimentalPostQuantumPublicKey,
		params: ExperimentalPostQuantumSafeInitializerParams,
	): string {
		return schemeOf(publicKey).createSafeInitializerCallData(publicKey, params);
	},

	/** A signer/signature pair of a signature of a key, for the owner that stands for it. */
	createSignerSignaturePair(
		publicKey: ExperimentalPostQuantumPublicKey,
		signerAddress: string,
		signature: string,
	): SignerSignaturePair {
		return schemeOf(publicKey).createSignerSignaturePair(signerAddress, signature);
	},

	/** A dummy signer/signature pair of the scheme of a key, for gas estimation. */
	createDummySignerSignaturePair(
		publicKey: ExperimentalPostQuantumPublicKey,
		signerAddress: string,
	): SignerSignaturePair {
		return schemeOf(publicKey).createDummySignerSignaturePair(signerAddress);
	},

	/**
	 * The gas to add to a `verificationGasLimit` that was estimated with a
	 * dummy signature of the scheme of a key.
	 * @param isOwner - whether the dummy signature is of an owner of the
	 * Safe (the signer of the key), or of none
	 */
	verificationGasAllowance(publicKey: ExperimentalPostQuantumPublicKey, isOwner: boolean): bigint {
		const scheme = schemeOf(publicKey);
		return isOwner
			? scheme.dummyOwnerVerificationGasAllowance
			: scheme.dummyNonOwnerVerificationGasAllowance;
	},

	/**
	 * A key signer's signature of a hash that a Safe has its owners sign,
	 * as the signer contract of its scheme takes it.
	 * @returns the signature; a promise of it for a signer that signs asynchronously
	 */
	signHash(signer: ExperimentalPostQuantumKeySigner, hash: string): string | Promise<string> {
		if (isExperimentalFalconKeySigner(signer)) {
			return ExperimentalSafeFalconVerifier.signHash(signer, hash);
		}
		if (isExperimentalWebAuthnMlDsaKeySigner(signer)) {
			return ExperimentalSafeWebAuthnMlDsaVerifier.signHash(signer, hash);
		}
		return signer.signHash(hash);
	},

	/** Wrap a key signer as an {@link ExternalSigner}: a contract signer of the owner that stands for its key. */
	toExternalSigner(
		params: {
			signer: ExperimentalPostQuantumKeySigner;
			isInit: boolean;
		} & ExperimentalPostQuantumVerifierOverrides,
	): ExternalSigner<unknown> {
		const { signer, ...rest } = params;
		if (isExperimentalFalconKeySigner(signer)) {
			return fromExperimentalSafeFalcon({ signer, ...rest });
		}
		if (isExperimentalWebAuthnMlDsaKeySigner(signer)) {
			return fromExperimentalSafeWebAuthnMlDsa({ signer, ...rest });
		}
		return fromExperimentalSafeLeanSphincs({ signer, ...rest });
	},
};
