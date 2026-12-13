import { keccak_256, shake256 } from "@noble/hashes/sha3";
import { getBytes, hexlify } from "src/ethereUtils";
import {
	type ExperimentalPasskeyPrfSeedOptions,
	experimentalDeriveSeedFromPasskeyPrf,
} from "../passkeyPrf";
import {
	EXPERIMENTAL_FALCON_PUBLIC_KEY_LENGTH,
	EXPERIMENTAL_FALCON_RAW_SIGNATURE_LENGTH,
	type ExperimentalFalconKeySigner,
	type ExperimentalFalconPublicKey,
	experimentalFalconPublicKeyBytes,
} from "./types";

// An ETHFALCON signer: Falcon-512 with the Keccak-based hash-to-point of
// ZKNOX's ETHFALCON (https://github.com/ZKNoxHQ/ETHFALCON), ported from its
// Python reference (pythonref/: falcon.py, ffsampling.py, fft.py,
// samplerz.py, ntrugen.py). Its signatures are verified by `ZKNOX_ethfalcon`.
//
// What is the reference's: the scheme, its parameters, and the algorithms
// (the fast Fourier sampling, the sampler over the integers, the NTRU key
// generation). What is not: where the randomness comes from (here SHAKE256
// streams, of the seed for a key and of the key, the message and fresh
// entropy for a signature), so a seed does not give the key that the
// reference derives from it.

const N = 512;
const Q = 12289;
/** The standard deviation of the signatures, and the minimal one of the sampler over the integers. */
const SIGMA = 165.7366171829776;
const SIGMIN = 1.2778336969128337;
/** The bound on the squared norm of a signature. */
const SIGNATURE_BOUND = 34034726;
const SALT_LENGTH = 40;
/** The bits that the compressed `s2` of a signature of 666 bytes has: what a standard encoding leaves it. */
const COMPRESSED_BITS = 8 * (666 - 1 - SALT_LENGTH);
const MAX_COMPRESSED_COEFFICIENT = 2047;

type RandomBytes = (length: number) => Uint8Array;

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(arrays.reduce((sum, a) => sum + a.length, 0));
	let at = 0;
	for (const a of arrays) {
		out.set(a, at);
		at += a.length;
	}
	return out;
}

const utf8 = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));

/** A stream of bytes: SHAKE256 of what is given. */
function stream(...input: Uint8Array[]): RandomBytes {
	const xof = shake256.create({}).update(concatBytes(...input));
	return (length) => xof.xof(length);
}

// --------------------------------------------------------------------
// complex vectors, and the FFT over the roots of x^n + 1
// --------------------------------------------------------------------

/** A vector of complex numbers. */
interface Complex {
	re: Float64Array;
	im: Float64Array;
}

const complex = (n: number): Complex => ({ re: new Float64Array(n), im: new Float64Array(n) });

const ROOTS = new Map<number, Complex>();

/**
 * The roots of x^n + 1, ordered so that the roots 2i and 2i+1 are the two
 * square roots of the root i of x^(n/2) + 1.
 */
function roots(n: number): Complex {
	let w = ROOTS.get(n);
	if (w != null) {
		return w;
	}
	w = complex(n);
	if (n === 2) {
		w.im[0] = 1;
		w.im[1] = -1;
	} else {
		const half = roots(n / 2);
		for (let i = 0; i < n / 2; i++) {
			// the principal square root of a number of modulus 1
			const angle = Math.atan2(half.im[i], half.re[i]) / 2;
			w.re[2 * i] = Math.cos(angle);
			w.im[2 * i] = Math.sin(angle);
			w.re[2 * i + 1] = -w.re[2 * i];
			w.im[2 * i + 1] = -w.im[2 * i];
		}
	}
	ROOTS.set(n, w);
	return w;
}

function splitFft(f: Complex): [Complex, Complex] {
	const n = f.re.length;
	const w = roots(n);
	const f0 = complex(n / 2);
	const f1 = complex(n / 2);
	for (let i = 0; i < n / 2; i++) {
		f0.re[i] = 0.5 * (f.re[2 * i] + f.re[2 * i + 1]);
		f0.im[i] = 0.5 * (f.im[2 * i] + f.im[2 * i + 1]);
		// times the conjugate of the root
		const re = 0.5 * (f.re[2 * i] - f.re[2 * i + 1]);
		const im = 0.5 * (f.im[2 * i] - f.im[2 * i + 1]);
		f1.re[i] = re * w.re[2 * i] + im * w.im[2 * i];
		f1.im[i] = im * w.re[2 * i] - re * w.im[2 * i];
	}
	return [f0, f1];
}

function mergeFft(f0: Complex, f1: Complex): Complex {
	const n = 2 * f0.re.length;
	const w = roots(n);
	const f = complex(n);
	for (let i = 0; i < n / 2; i++) {
		const re = w.re[2 * i] * f1.re[i] - w.im[2 * i] * f1.im[i];
		const im = w.re[2 * i] * f1.im[i] + w.im[2 * i] * f1.re[i];
		f.re[2 * i] = f0.re[i] + re;
		f.im[2 * i] = f0.im[i] + im;
		f.re[2 * i + 1] = f0.re[i] - re;
		f.im[2 * i + 1] = f0.im[i] - im;
	}
	return f;
}

/** The FFT of a real polynomial. */
function fft(f: ArrayLike<number>): Complex {
	const n = f.length;
	if (n === 2) {
		const out = complex(2);
		out.re[0] = f[0];
		out.im[0] = f[1];
		out.re[1] = f[0];
		out.im[1] = -f[1];
		return out;
	}
	const f0 = new Float64Array(n / 2);
	const f1 = new Float64Array(n / 2);
	for (let i = 0; i < n / 2; i++) {
		f0[i] = f[2 * i];
		f1[i] = f[2 * i + 1];
	}
	return mergeFft(fft(f0), fft(f1));
}

/** The real polynomial of an FFT. */
function ifft(f: Complex): Float64Array {
	const n = f.re.length;
	const out = new Float64Array(n);
	if (n === 2) {
		out[0] = f.re[0];
		out[1] = f.im[0];
		return out;
	}
	const [f0, f1] = splitFft(f);
	const a = ifft(f0);
	const b = ifft(f1);
	for (let i = 0; i < n / 2; i++) {
		out[2 * i] = a[i];
		out[2 * i + 1] = b[i];
	}
	return out;
}

function add(f: Complex, g: Complex): Complex {
	const out = complex(f.re.length);
	for (let i = 0; i < out.re.length; i++) {
		out.re[i] = f.re[i] + g.re[i];
		out.im[i] = f.im[i] + g.im[i];
	}
	return out;
}

function sub(f: Complex, g: Complex): Complex {
	const out = complex(f.re.length);
	for (let i = 0; i < out.re.length; i++) {
		out.re[i] = f.re[i] - g.re[i];
		out.im[i] = f.im[i] - g.im[i];
	}
	return out;
}

function mul(f: Complex, g: Complex): Complex {
	const out = complex(f.re.length);
	for (let i = 0; i < out.re.length; i++) {
		out.re[i] = f.re[i] * g.re[i] - f.im[i] * g.im[i];
		out.im[i] = f.re[i] * g.im[i] + f.im[i] * g.re[i];
	}
	return out;
}

function div(f: Complex, g: Complex): Complex {
	const out = complex(f.re.length);
	for (let i = 0; i < out.re.length; i++) {
		const d = g.re[i] * g.re[i] + g.im[i] * g.im[i];
		out.re[i] = (f.re[i] * g.re[i] + f.im[i] * g.im[i]) / d;
		out.im[i] = (f.im[i] * g.re[i] - f.re[i] * g.im[i]) / d;
	}
	return out;
}

function adj(f: Complex): Complex {
	const out = complex(f.re.length);
	for (let i = 0; i < out.re.length; i++) {
		out.re[i] = f.re[i];
		out.im[i] = -f.im[i];
	}
	return out;
}

// --------------------------------------------------------------------
// the sampler over the integers
// --------------------------------------------------------------------

const MAX_SIGMA = 1.8205;
const INV_2SIGMA2 = 1 / (2 * MAX_SIGMA ** 2);
// ln 2 and its inverse to the digits of the Falcon reference, which the sampler is specified with
// biome-ignore lint/suspicious/noApproximativeNumericConstant: the constant of the reference, not Math.LN2
const LN2 = 0.69314718056;
// biome-ignore lint/suspicious/noApproximativeNumericConstant: the constant of the reference, not Math.LOG2E
const ILN2 = 1.44269504089;
const RCDT = [
	3024686241123004913666n,
	1564742784480091954050n,
	636254429462080897535n,
	199560484645026482916n,
	47667343854657281903n,
	8595902006365044063n,
	1163297957344668388n,
	117656387352093658n,
	8867391802663976n,
	496969357462633n,
	20680885154299n,
	638331848991n,
	14602316184n,
	247426747n,
	3104126n,
	28824n,
	198n,
	1n,
];
const C = [
	0x00000004741183a3n,
	0x00000036548cfc06n,
	0x0000024fdcbf140an,
	0x0000171d939de045n,
	0x0000d00cf58f6f84n,
	0x000680681cf796e3n,
	0x002d82d8305b0fean,
	0x011111110e066fd0n,
	0x0555555555070f00n,
	0x155555555581ff00n,
	0x400000000002b400n,
	0x7fffffffffff4800n,
	0x8000000000000000n,
];
const TWO_63 = 2 ** 63;

/** A sample of a half Gaussian of standard deviation MAX_SIGMA. */
function baseSampler(randomBytes: RandomBytes): number {
	const bytes = randomBytes(9);
	let u = 0n;
	for (let i = 8; i >= 0; i--) {
		u = (u << 8n) | BigInt(bytes[i]);
	}
	let z0 = 0;
	for (const threshold of RCDT) {
		if (u < threshold) {
			z0++;
		}
	}
	return z0;
}

/** An approximation of 2^63 * ccs * exp(-x). */
function approxExp(x: number, ccs: number): bigint {
	let y = C[0];
	const z = BigInt(Math.trunc(x * TWO_63));
	for (let i = 1; i < C.length; i++) {
		y = C[i] - ((z * y) >> 63n);
	}
	return ((BigInt(Math.trunc(ccs * TWO_63)) << 1n) * y) >> 63n;
}

/** A bit that is 1 with probability about ccs * exp(-x). */
function berExp(x: number, ccs: number, randomBytes: RandomBytes): boolean {
	let s = Math.trunc(x * ILN2);
	const r = x - s * LN2;
	s = Math.min(s, 63);
	const z = (approxExp(r, ccs) - 1n) >> BigInt(s);
	let w = 0;
	for (let i = 56; i >= 0; i -= 8) {
		w = randomBytes(1)[0] - Number((z >> BigInt(i)) & 0xffn);
		if (w !== 0) {
			break;
		}
	}
	return w < 0;
}

/** A sample of the Gaussian over the integers of center mu and standard deviation sigma. */
function samplerZ(mu: number, sigma: number, sigmin: number, randomBytes: RandomBytes): number {
	const s = Math.floor(mu);
	const r = mu - s;
	const dss = 1 / (2 * sigma * sigma);
	const ccs = sigmin / sigma;
	for (;;) {
		const z0 = baseSampler(randomBytes);
		const b = randomBytes(1)[0] & 1;
		const z = b + (2 * b - 1) * z0;
		const x = (z - r) ** 2 * dss - z0 ** 2 * INV_2SIGMA2;
		if (berExp(x, ccs, randomBytes)) {
			return z + s;
		}
	}
}

// --------------------------------------------------------------------
// the LDL tree of a key, and the fast Fourier sampling
// --------------------------------------------------------------------

/** A node of the tree, or a leaf: the standard deviation to sample with. */
type Tree = { l10: Complex; child0: Tree; child1: Tree } | { sigma: number };

/** The tree of the Gram matrix [[g00, g01], [adj(g01), g11]], in the FFT domain. */
function ffLdl(g00: Complex, g01: Complex, g11: Complex): Tree {
	const n = g00.re.length;
	const l10 = div(adj(g01), g00);
	const d11 = sub(g11, mul(mul(l10, adj(l10)), g00));
	if (n === 2) {
		return {
			l10,
			child0: { sigma: SIGMA / Math.sqrt(g00.re[0]) },
			child1: { sigma: SIGMA / Math.sqrt(d11.re[0]) },
		};
	}
	const [d00a, d00b] = splitFft(g00);
	const [d11a, d11b] = splitFft(d11);
	return { l10, child0: ffLdl(d00a, d00b, d00a), child1: ffLdl(d11a, d11b, d11a) };
}

/** A lattice point close to the target (t0, t1), in the FFT domain. */
function ffSampling(
	t0: Complex,
	t1: Complex,
	tree: Tree,
	randomBytes: RandomBytes,
): [Complex, Complex] {
	if ("sigma" in tree) {
		const z0 = complex(1);
		const z1 = complex(1);
		z0.re[0] = samplerZ(t0.re[0], tree.sigma, SIGMIN, randomBytes);
		z1.re[0] = samplerZ(t1.re[0], tree.sigma, SIGMIN, randomBytes);
		return [z0, z1];
	}
	const z1 = mergeFft(...ffSampling(...splitFft(t1), tree.child1, randomBytes));
	const t0b = add(t0, mul(sub(t1, z1), tree.l10));
	const z0 = mergeFft(...ffSampling(...splitFft(t0b), tree.child0, randomBytes));
	return [z0, z1];
}

// --------------------------------------------------------------------
// arithmetic modulo q, and the NTT that the verifier takes public keys in
// --------------------------------------------------------------------

function powmod(base: number, exponent: number): number {
	let result = 1;
	let b = base % Q;
	for (let e = exponent; e > 0; e >>= 1) {
		if (e & 1) {
			result = (result * b) % Q;
		}
		b = (b * b) % Q;
	}
	return result;
}

/** The 2n-th root of unity of the verifier's NTT. */
const PSI = 49;
/**
 * The points that the NTT evaluates a polynomial at, in its order: the odd
 * powers of PSI, the exponent of the point i being twice the bit reversal
 * of i, plus one.
 */
const NTT_POINTS: number[] = (() => {
	const points: number[] = [];
	for (let i = 0; i < N; i++) {
		let reversed = 0;
		for (let bit = 0; bit < 9; bit++) {
			reversed |= ((i >> bit) & 1) << (8 - bit);
		}
		points.push(powmod(PSI, 2 * reversed + 1));
	}
	return points;
})();

/** The NTT of a polynomial modulo q: its values at {@link NTT_POINTS}. */
function ntt(f: ArrayLike<number>): number[] {
	const a = Array.from(f, (c) => ((c % Q) + Q) % Q);
	let k = 1;
	for (let length = N / 2; length >= 1; length >>= 1) {
		for (let start = 0; start < N; start += 2 * length) {
			// the square root that this block splits on: PSI to the bit reversal of k
			let reversed = 0;
			for (let bit = 0; bit < 9; bit++) {
				reversed |= ((k >> bit) & 1) << (8 - bit);
			}
			const zeta = powmod(PSI, reversed);
			k++;
			for (let j = start; j < start + length; j++) {
				const t = (zeta * a[j + length]) % Q;
				a[j + length] = (a[j] - t + Q) % Q;
				a[j] = (a[j] + t) % Q;
			}
		}
	}
	return a;
}

/** The polynomial modulo q of an NTT. */
function intt(a: ArrayLike<number>): number[] {
	const nInverse = powmod(N, Q - 2);
	const out: number[] = new Array(N).fill(0);
	for (let i = 0; i < N; i++) {
		const inversePoint = powmod(NTT_POINTS[i], Q - 2);
		let power = (a[i] * nInverse) % Q;
		for (let j = 0; j < N; j++) {
			out[j] = (out[j] + power) % Q;
			power = (power * inversePoint) % Q;
		}
	}
	return out;
}

const centered = (c: number): number => ((c + (Q >> 1)) % Q) - (Q >> 1);

/** The hash of a message and a salt to a polynomial modulo q, with the Keccak-based generator of ETHFALCON. */
function hashToPoint(message: Uint8Array, salt: Uint8Array): number[] {
	const state = keccak_256(concatBytes(salt, message));
	const k = Math.floor((1 << 16) / Q);
	const block = new Uint8Array(40);
	block.set(state);
	const hashed: number[] = [];
	let buffer = new Uint8Array(0);
	let at = 0;
	let counter = 0n;
	const next = (): number => {
		if (at === buffer.length) {
			new DataView(block.buffer).setBigUint64(32, counter++);
			buffer = keccak_256(block);
			at = 0;
		}
		return buffer[at++];
	};
	while (hashed.length < N) {
		const value = (next() << 8) + next();
		if (value < k * Q) {
			hashed.push(value % Q);
		}
	}
	return hashed;
}

/** 512 coefficients modulo q as the verifier takes them: 32 words of 16 coefficients of 16 bits, the first in the low bits. */
function compact(coefficients: ArrayLike<number>): Uint8Array {
	const out = new Uint8Array(1024);
	for (let i = 0; i < N; i++) {
		const word = i >> 4;
		const at = 32 * word + 30 - 2 * (i & 15);
		out[at] = coefficients[i] >> 8;
		out[at + 1] = coefficients[i] & 0xff;
	}
	return out;
}

function uncompact(bytes: Uint8Array): number[] {
	const coefficients: number[] = [];
	for (let i = 0; i < N; i++) {
		const at = 32 * (i >> 4) + 30 - 2 * (i & 15);
		coefficients.push((bytes[at] << 8) | bytes[at + 1]);
	}
	return coefficients;
}

// --------------------------------------------------------------------
// the generation of a key: the NTRU equation f G - g F = q
// --------------------------------------------------------------------

function karatsuba(a: bigint[], b: bigint[], n: number): bigint[] {
	if (n === 1) {
		return [a[0] * b[0], 0n];
	}
	const n2 = n / 2;
	const a0 = a.slice(0, n2);
	const a1 = a.slice(n2);
	const b0 = b.slice(0, n2);
	const b1 = b.slice(n2);
	const a0b0 = karatsuba(a0, b0, n2);
	const a1b1 = karatsuba(a1, b1, n2);
	const axbx = karatsuba(
		a0.map((c, i) => c + a1[i]),
		b0.map((c, i) => c + b1[i]),
		n2,
	);
	const ab: bigint[] = new Array(2 * n).fill(0n);
	for (let i = 0; i < n; i++) {
		ab[i] += a0b0[i];
		ab[i + n] += a1b1[i];
		ab[i + n2] += axbx[i] - a0b0[i] - a1b1[i];
	}
	return ab;
}

/** The product of two polynomials modulo x^n + 1. */
function karamul(a: bigint[], b: bigint[]): bigint[] {
	const n = a.length;
	const ab = karatsuba(a, b, n);
	return a.map((_, i) => ab[i] - ab[i + n]);
}

const galoisConjugate = (a: bigint[]): bigint[] => a.map((c, i) => (i % 2 === 0 ? c : -c));

/** The norm of a polynomial to the ring of half the degree. */
function fieldNorm(a: bigint[]): bigint[] {
	const n2 = a.length / 2;
	const even = a.filter((_, i) => i % 2 === 0);
	const odd = a.filter((_, i) => i % 2 === 1);
	const evenSquared = karamul(even, even);
	const oddSquared = karamul(odd, odd);
	const result = evenSquared.slice();
	for (let i = 0; i < n2 - 1; i++) {
		result[i + 1] -= oddSquared[i];
	}
	result[0] += oddSquared[n2 - 1];
	return result;
}

function lift(a: bigint[]): bigint[] {
	const result: bigint[] = new Array(2 * a.length).fill(0n);
	a.forEach((c, i) => {
		result[2 * i] = c;
	});
	return result;
}

/** The bits of an integer, rounded up to a byte. */
function bitSize(a: bigint): number {
	let value = a < 0n ? -a : a;
	let bits = 0;
	while (value > 0n) {
		bits += 8;
		value >>= 8n;
	}
	return bits;
}

function size(...polynomials: bigint[][]): number {
	let result = 53;
	for (const polynomial of polynomials) {
		for (const c of polynomial) {
			result = Math.max(result, bitSize(c));
		}
	}
	return result;
}

const adjusted = (polynomial: bigint[], shift: number): number[] =>
	polynomial.map((c) => Number(c >> BigInt(shift)));

/** Reduces (F, G) against (f, g), by Babai's algorithm on their high bits. */
function reduce(f: bigint[], g: bigint[], F: bigint[], G: bigint[]): void {
	const n = f.length;
	const sizeFg = size(f, g);
	const fFft = fft(adjusted(f, sizeFg - 53));
	const gFft = fft(adjusted(g, sizeFg - 53));
	const denominator = add(mul(fFft, adj(fFft)), mul(gFft, adj(gFft)));
	for (;;) {
		const sizeFG = size(F, G);
		if (sizeFG < sizeFg) {
			break;
		}
		const FFft = fft(adjusted(F, sizeFG - 53));
		const GFft = fft(adjusted(G, sizeFG - 53));
		const numerator = add(mul(FFft, adj(fFft)), mul(GFft, adj(gFft)));
		const k = Array.from(ifft(div(numerator, denominator)), (c) => BigInt(Math.round(c)));
		if (k.every((c) => c === 0n)) {
			break;
		}
		const fk = karamul(f, k);
		const gk = karamul(g, k);
		const shift = BigInt(sizeFG - sizeFg);
		for (let i = 0; i < n; i++) {
			F[i] -= fk[i] << shift;
			G[i] -= gk[i] << shift;
		}
	}
}

function xgcd(a: bigint, b: bigint): [bigint, bigint, bigint] {
	let [x0, x1, y0, y1] = [1n, 0n, 0n, 1n];
	while (b !== 0n) {
		// floored division, as the remainder has the sign of the divisor
		let quotient = a / b;
		if (a % b !== 0n && a < 0n !== b < 0n) {
			quotient -= 1n;
		}
		[a, b] = [b, a - quotient * b];
		[x0, x1] = [x1, x0 - quotient * x1];
		[y0, y1] = [y1, y0 - quotient * y1];
	}
	return [a, x0, y0];
}

/** F and G with f G - g F = q, or null when f and g do not have them. */
function ntruSolve(f: bigint[], g: bigint[]): [bigint[], bigint[]] | null {
	const n = f.length;
	if (n === 1) {
		const [d, u, v] = xgcd(f[0], g[0]);
		if (d !== 1n && d !== -1n) {
			return null;
		}
		return [[-BigInt(Q) * v * d], [BigInt(Q) * u * d]];
	}
	const solved = ntruSolve(fieldNorm(f), fieldNorm(g));
	if (solved == null) {
		return null;
	}
	const F = karamul(lift(solved[0]), galoisConjugate(g));
	const G = karamul(lift(solved[1]), galoisConjugate(f));
	reduce(f, g, F, G);
	return [F, G];
}

/** The squared Gram-Schmidt norm of the basis of f and g. */
function gsNorm(f: number[], g: number[]): number {
	const squaredNorm = (...polynomials: ArrayLike<number>[]): number =>
		polynomials.reduce((sum, p) => sum + Array.from(p).reduce((s, c) => s + c * c, 0), 0);
	const fFft = fft(f);
	const gFft = fft(g);
	const ffgg = add(mul(fFft, adj(fFft)), mul(gFft, adj(gFft)));
	const Ft = ifft(div(adj(gFft), ffgg));
	const Gt = ifft(div(adj(fFft), ffgg));
	return Math.max(squaredNorm(f, g), Q ** 2 * squaredNorm(Ft, Gt));
}

/** A polynomial of small Gaussian coefficients. */
function generatePolynomial(randomBytes: RandomBytes): number[] {
	const sigma = 1.43300980528773;
	const samples = Array.from({ length: 4096 }, () =>
		samplerZ(0, sigma, sigma - 0.001, randomBytes),
	);
	const k = 4096 / N;
	return Array.from({ length: N }, (_, i) =>
		samples.slice(i * k, (i + 1) * k).reduce((sum, c) => sum + c, 0),
	);
}

/** The four polynomials of a key. */
function ntruGenerate(randomBytes: RandomBytes): [number[], number[], number[], number[]] {
	for (;;) {
		const f = generatePolynomial(randomBytes);
		const g = generatePolynomial(randomBytes);
		if (gsNorm(f, g) > 1.17 ** 2 * Q) {
			continue;
		}
		if (ntt(f).some((c) => c === 0)) {
			continue;
		}
		const solved = ntruSolve(f.map(BigInt), g.map(BigInt));
		if (solved != null) {
			return [f, g, solved[0].map(Number), solved[1].map(Number)];
		}
	}
}

// --------------------------------------------------------------------
// the signer
// --------------------------------------------------------------------

function toBytes(value: string | Uint8Array, what: string): Uint8Array {
	try {
		return getBytes(value);
	} catch {
		throw new TypeError(`${what} must be a 0x-prefixed hex string or bytes`);
	}
}

/**
 * **EXPERIMENTAL — not ready for production.** A Falcon-512 signer for
 * ZKNOX's ETHFALCON verifier: Falcon with a Keccak-based hash-to-point,
 * which is not the Falcon of NIST. A port of the Python reference of
 * ETHFALCON, for the experimental Falcon accounts of this SDK
 * (`ExperimentalSimpleFalconAccount`, and `ExperimentalSafeLeanSphincsAccount`
 * with a Falcon owner): it is an {@link ExperimentalFalconKeySigner}.
 *
 * What makes this unfit for production:
 * - it is not audited, and Falcon is hard to sign with safely: its sampler
 *   works in floating point, and this one is **not constant time**, so the
 *   time that a signature takes says something of the key;
 * - it keeps the secret key in memory, in the clear;
 * - a seed gives a key of this signer only: other Falcon software derives
 *   another key from the same seed.
 *
 * Making a key takes a few seconds, a signature some tens of milliseconds.
 *
 * @example
 * const signer = ExperimentalFalconSigner.fromSeed(seed);
 * const account = ExperimentalSimpleFalconAccount.initializeNewAccount(signer.publicKey);
 * userOperation.signature = account.signUserOperation(userOperation, signer, chainId);
 */
export class ExperimentalFalconSigner implements ExperimentalFalconKeySigner {
	/** The length of a public key, in bytes. */
	static readonly PUBLIC_KEY_LENGTH = EXPERIMENTAL_FALCON_PUBLIC_KEY_LENGTH;
	/** The length of a signature, in bytes: the 40-byte salt, then the 32 words of `s2`. */
	static readonly SIGNATURE_LENGTH = EXPERIMENTAL_FALCON_RAW_SIGNATURE_LENGTH;

	/** The public key: the 1024 bytes that the verifier takes. */
	readonly publicKey: ExperimentalFalconPublicKey;

	private readonly secret: [number[], number[], number[], number[]];
	/** The basis of the key in the FFT domain: g, -f, G, -F. */
	private readonly basis: [Complex, Complex, Complex, Complex];
	private readonly tree: Tree;

	private constructor(polynomials: [number[], number[], number[], number[]]) {
		const [f, g, F, G] = polynomials;
		this.secret = polynomials;
		const negative = (p: number[]): number[] => p.map((c) => -c);
		const [a, b, c, d] = [fft(g), fft(negative(f)), fft(G), fft(negative(F))];
		this.basis = [a, b, c, d];
		// the Gram matrix of the basis [[g, -f], [G, -F]]
		this.tree = ffLdl(
			add(mul(a, adj(a)), mul(b, adj(b))),
			add(mul(a, adj(c)), mul(b, adj(d))),
			add(mul(c, adj(c)), mul(d, adj(d))),
		);
		// h = g / f modulo q, in the NTT domain
		const fNtt = ntt(f);
		const hNtt = ntt(g).map((value, i) => (value * powmod(fNtt[i], Q - 2)) % Q);
		this.publicKey = { falconPublicKey: hexlify(compact(hNtt)) };
	}

	/**
	 * Make the signer of the key of a seed. The same seed gives the same
	 * key, with this signer.
	 * @param seed - the secret seed, at least 32 bytes: a 0x-prefixed hex string or bytes
	 * @returns the signer
	 */
	public static fromSeed(seed: string | Uint8Array): ExperimentalFalconSigner {
		const bytes = toBytes(seed, "a seed");
		if (bytes.length < 32) {
			throw new RangeError(`a seed is at least 32 bytes, got ${bytes.length}`);
		}
		return new ExperimentalFalconSigner(
			ntruGenerate(stream(utf8("abstractionkit/ExperimentalFalconSigner/key/v1"), bytes)),
		);
	}

	/**
	 * Make the signer of the key that a passkey gives through the PRF
	 * extension of WebAuthn: the key of the seed derived from the PRF output
	 * (`experimentalDeriveSeedFromPasskeyPrf`).
	 * @param prfOutput - the 32 bytes of the PRF output
	 * @param options - the index of the key: another index is another key of the same passkey
	 * @returns the signer
	 */
	public static fromPasskeyPrf(
		prfOutput: string | Uint8Array,
		options: ExperimentalPasskeyPrfSeedOptions = {},
	): ExperimentalFalconSigner {
		return ExperimentalFalconSigner.fromSeed(
			experimentalDeriveSeedFromPasskeyPrf(prfOutput, "falcon", options),
		);
	}

	/**
	 * Make a signer from the four polynomials of a secret key, f, g, F and
	 * G, of 512 integer coefficients each, with f G - g F = q modulo
	 * x^512 + 1.
	 * @param polynomials - the polynomials f, g, F and G
	 * @returns the signer
	 */
	public static fromSecretKey(
		polynomials: [number[], number[], number[], number[]],
	): ExperimentalFalconSigner {
		if (polynomials.length !== 4 || polynomials.some((p) => p.length !== N)) {
			throw new RangeError("a secret key is four polynomials of 512 coefficients");
		}
		const [f, g, F, G] = polynomials.map((p) => p.map(BigInt));
		const fG = karamul(f, G);
		const gF = karamul(g, F);
		if (!fG.every((c, i) => c - gF[i] === (i === 0 ? BigInt(Q) : 0n))) {
			throw new RangeError("not a secret key: f G - g F is not q");
		}
		return new ExperimentalFalconSigner([
			polynomials[0].slice(),
			polynomials[1].slice(),
			polynomials[2].slice(),
			polynomials[3].slice(),
		]);
	}

	/** The randomness of a signature: of the key, the message, and fresh entropy where there is some. */
	private signingRandomBytes(message: Uint8Array): RandomBytes {
		const entropy = new Uint8Array(32);
		globalThis.crypto?.getRandomValues?.(entropy);
		const secret = new Uint8Array(4 * N * 4);
		const view = new DataView(secret.buffer);
		this.secret.forEach((polynomial, p) => {
			polynomial.forEach((c, i) => {
				view.setInt32(4 * (p * N + i), c);
			});
		});
		return stream(
			utf8("abstractionkit/ExperimentalFalconSigner/sign/v1"),
			secret,
			entropy,
			message,
		);
	}

	/**
	 * Sign a message with ETHFALCON.
	 * @param message - the bytes to sign, of any length: a 0x-prefixed hex string or bytes
	 * @returns the signature as ZKNOX's verifier takes it, 1064 bytes, a
	 * 0x-prefixed hex string: the 40-byte salt, then the 32 words of `s2`
	 */
	public signMessage(message: string | Uint8Array): string {
		const bytes = toBytes(message, "a message");
		const randomBytes = this.signingRandomBytes(bytes);
		const salt = randomBytes(SALT_LENGTH);
		const point = hashToPoint(bytes, salt);
		const [a, b, c, d] = this.basis;
		const pointFft = fft(point);
		const t0 = mul(pointFft, d);
		const t1 = mul(pointFft, b);
		for (let i = 0; i < N; i++) {
			t0.re[i] /= Q;
			t0.im[i] /= Q;
			t1.re[i] /= -Q;
			t1.im[i] /= -Q;
		}
		for (;;) {
			const [z0, z1] = ffSampling(t0, t1, this.tree, randomBytes);
			const v0 = ifft(add(mul(z0, a), mul(z1, c)));
			const v1 = ifft(add(mul(z0, b), mul(z1, d)));
			const s1 = point.map((value, i) => value - Math.round(v0[i]));
			const s2 = Array.from(v1, (value) => -Math.round(value));

			// short enough, and of coefficients that a standard encoding has room for
			const norm = [...s1, ...s2].reduce((sum, value) => sum + value * value, 0);
			const bits = s2.reduce((sum, value) => sum + 9 + (Math.abs(value) >> 7), 0);
			if (
				norm <= SIGNATURE_BOUND &&
				bits <= COMPRESSED_BITS &&
				s2.every((value) => Math.abs(value) <= MAX_COMPRESSED_COEFFICIENT)
			) {
				return hexlify(concatBytes(salt, compact(s2.map((value) => ((value % Q) + Q) % Q))));
			}
		}
	}

	/**
	 * Verify an ETHFALCON signature, as ZKNOX's verifier does.
	 * @param publicKey - the public key
	 * @param message - the signed bytes: a 0x-prefixed hex string or bytes
	 * @param signature - the signature, 1064 bytes
	 * @returns whether the signature is valid
	 */
	public static verifyMessage(
		publicKey: ExperimentalFalconPublicKey,
		message: string | Uint8Array,
		signature: string | Uint8Array,
	): boolean {
		const hNtt = uncompact(getBytes(experimentalFalconPublicKeyBytes(publicKey)));
		let signatureBytes: Uint8Array;
		try {
			signatureBytes = getBytes(signature);
		} catch {
			return false;
		}
		if (signatureBytes.length !== ExperimentalFalconSigner.SIGNATURE_LENGTH) {
			return false;
		}
		const s2 = uncompact(signatureBytes.slice(SALT_LENGTH));
		if (s2.some((value) => value >= Q) || hNtt.some((value) => value >= Q)) {
			return false;
		}
		const point = hashToPoint(toBytes(message, "a message"), signatureBytes.slice(0, SALT_LENGTH));
		// s1 = point - s2 h
		const s2Ntt = ntt(s2);
		const product = intt(s2Ntt.map((value, i) => (value * hNtt[i]) % Q));
		const s1 = point.map((value, i) => centered((value - product[i] + Q) % Q));
		const norm = [...s1, ...s2.map(centered)].reduce((sum, value) => sum + value * value, 0);
		return norm <= SIGNATURE_BOUND;
	}
}
