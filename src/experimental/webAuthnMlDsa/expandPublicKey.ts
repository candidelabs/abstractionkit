import { shake128, shake256 } from "@noble/hashes/sha3";
import { encodeAbiParameters, getBytes, hexlify } from "src/ethereUtils";

// The expansion of an ML-DSA-44 public key (FIPS 204) into what ZKNOX's
// ML-DSA verifier reads, after the Python reference of ETHDILITHIUM
// (pythonref/prepare_pk_for_deployment.py): the verifier does on chain
// neither the expansion of the matrix A from its seed, which takes SHAKE128,
// nor the transform of t1.

const Q = 8380417;
const N = 256;
/** The rows and the columns of the matrix A of ML-DSA-44. */
const K = 4;
const L = 4;
/** The bits dropped from t: t1 is scaled back by 2^D. */
const D = 13;
/** The length of an ML-DSA-44 public key: the seed rho, then K polynomials of 10-bit coefficients. */
const PUBLIC_KEY_LENGTH = 32 + K * 320;

/** The powers of the root of unity 1753, in bit-reversed order: the zetas of the transform of FIPS 204. */
const ZETAS: number[] = (() => {
	const zetas: number[] = [];
	for (let i = 0; i < N; i++) {
		let reversed = 0;
		for (let bit = 0; bit < 8; bit++) {
			reversed |= ((i >> bit) & 1) << (7 - bit);
		}
		let power = 1n;
		for (let e = 0; e < reversed; e++) {
			power = (power * 1753n) % BigInt(Q);
		}
		zetas.push(Number(power));
	}
	return zetas;
})();

const mulmod = (a: number, b: number): number => Number((BigInt(a) * BigInt(b)) % BigInt(Q));

/** The number-theoretic transform of FIPS 204 (Algorithm 41), on a copy. */
function ntt(polynomial: number[]): number[] {
	const w = polynomial.slice();
	let m = 0;
	for (let length = N / 2; length >= 1; length >>= 1) {
		for (let start = 0; start < N; start += 2 * length) {
			const zeta = ZETAS[++m];
			for (let j = start; j < start + length; j++) {
				const t = mulmod(zeta, w[j + length]);
				w[j + length] = (w[j] - t + Q) % Q;
				w[j] = (w[j] + t) % Q;
			}
		}
	}
	return w;
}

/** A polynomial of the matrix A, sampled in the transform domain from the seed (RejNTTPoly). */
function sampleMatrixPolynomial(rho: Uint8Array, row: number, column: number): number[] {
	const seed = new Uint8Array(34);
	seed.set(rho);
	seed[32] = column;
	seed[33] = row;
	const xof = shake128.create({}).update(seed);
	const coefficients: number[] = [];
	while (coefficients.length < N) {
		const block = xof.xof(168);
		for (let i = 0; i + 3 <= block.length && coefficients.length < N; i += 3) {
			const value = (block[i] | (block[i + 1] << 8) | (block[i + 2] << 16)) & 0x7fffff;
			if (value < Q) {
				coefficients.push(value);
			}
		}
	}
	return coefficients;
}

/** The 256 coefficients of 10 bits of a polynomial of t1, little-endian. */
function unpackT1(bytes: Uint8Array): number[] {
	const coefficients: number[] = [];
	for (let i = 0; i < N; i++) {
		const bit = 10 * i;
		const at = bit >> 3;
		const word = bytes[at] | (bytes[at + 1] << 8);
		coefficients.push((word >> (bit & 7)) & 0x3ff);
	}
	return coefficients;
}

/** A polynomial as the verifier reads it: 32 words of 8 coefficients of 32 bits, the first in the low bits. */
function compact(polynomial: number[]): bigint[] {
	const words: bigint[] = new Array(N / 8).fill(0n);
	for (let i = 0; i < N; i++) {
		words[i >> 3] |= BigInt(polynomial[i]) << BigInt((i & 7) * 32);
	}
	return words;
}

/**
 * Expand an ML-DSA-44 public key into the form that ZKNOX's ML-DSA
 * verifier reads: `abi.encode(bytes aHat, bytes tr, bytes t1)`, where
 * `aHat` is the matrix A in the transform domain, `tr` the 64-byte hash of
 * the key, and `t1` its vector scaled by 2^13 in the transform domain.
 * @param publicKey - the public key as FIPS 204 encodes it (and as a
 * WebAuthn authenticator gives it): 1312 bytes, a 0x-prefixed hex string
 * or bytes
 * @returns the expanded public key, a 0x-prefixed hex string of 22,400 bytes
 */
export function expandMlDsa44PublicKey(publicKey: string | Uint8Array): string {
	let bytes: Uint8Array;
	try {
		bytes = getBytes(publicKey);
	} catch {
		throw new TypeError("an ML-DSA-44 public key must be a 0x-prefixed hex string or bytes");
	}
	if (bytes.length !== PUBLIC_KEY_LENGTH) {
		throw new RangeError(
			`an ML-DSA-44 public key is ${PUBLIC_KEY_LENGTH} bytes, got ${bytes.length}`,
		);
	}
	const rho = bytes.slice(0, 32);

	const aHat: bigint[][][] = [];
	for (let row = 0; row < K; row++) {
		const columns: bigint[][] = [];
		for (let column = 0; column < L; column++) {
			columns.push(compact(sampleMatrixPolynomial(rho, row, column)));
		}
		aHat.push(columns);
	}
	const tr = shake256(bytes, { dkLen: 64 });
	const t1: bigint[][] = [];
	for (let row = 0; row < K; row++) {
		const coefficients = unpackT1(bytes.slice(32 + 320 * row, 32 + 320 * (row + 1)));
		t1.push(compact(ntt(coefficients.map((c) => (c << D) % Q))));
	}

	return encodeAbiParameters(
		["bytes", "bytes", "bytes"],
		[
			encodeAbiParameters(["uint256[][][]"], [aHat]),
			hexlify(tr),
			encodeAbiParameters(["uint256[][]"], [t1]),
		],
	);
}
