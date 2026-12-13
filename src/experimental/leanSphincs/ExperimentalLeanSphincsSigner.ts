import { keccak_256, shake256 } from "@noble/hashes/sha3";
import { getBytes, hexlify } from "src/ethereUtils";
import {
	type ExperimentalPasskeyPrfSeedOptions,
	experimentalDeriveSeedFromPasskeyPrf,
} from "../passkeyPrf";

// ---------------------------------------------------------------------------
// leanSPHINCS, after its reference signer (evm/sphincs.py of
// ethereum/lean-sphincs), definition by definition: the same seed gives the
// same key, and the same key and message the same signature.
//
// Hash values of 18 bytes, FORS of 16 trees of height 10, three layers of trees
// of heights 5, 5 and 18 (bottom first) of WOTS+C keys of 36 chains of 16
// positions whose digits sum to 340, messages of 36 bytes, signatures of
// 5646 bytes.
// ---------------------------------------------------------------------------

const N = 18; // bytes of a hash value
const LAYERS = [5, 5, 18]; // tree heights, bottom layer first
const K = 16; // FORS trees
const A = 10; // height of a FORS tree
const V = 36; // WOTS+C chains
const W = 16; // positions of a chain
const T = 340; // target sum of the digits
const MESSAGE_LENGTH = 36;
const SIGNATURE_LENGTH =
	N + K * (A + 1) * N + LAYERS.reduce((sum, h) => sum + 4 + V * N + h * N, 0);
/** The height of the subtree of the top tree that a key of the standard profile keeps. */
const STANDARD = 10;

const TAG = asciiBytes("leanSPHINCS");
const CONTEXT = asciiBytes("leanSPHINCS:n18:h5.5.18:k16a10w16v36T340");
/** FIPS 205's framing of a message under a context: 0x00 || len(CONTEXT) || CONTEXT. */
const FRAME = concatBytes(Uint8Array.of(0x00, CONTEXT.length), CONTEXT);

// Address types. 0 to 6 are FIPS 205's.
const CHAIN = 0;
const WOTS_PK = 1;
const TREE = 2;
const FORS_TREE = 3;
const FORS_ROOTS = 4;
const WOTS_PRF = 5;
const FORS_PRF = 6;
const ENCODING = 7;
const SURROGATE = 8;
const KEYS = 9;

function asciiBytes(text: string): Uint8Array {
	return Uint8Array.from(text, (character) => character.charCodeAt(0));
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let difference = 0;
	for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
	return difference === 0;
}

function chunks(data: Uint8Array, size: number): Uint8Array[] {
	const out: Uint8Array[] = [];
	for (let at = 0; at < data.length; at += size) out.push(data.slice(at, at + size));
	return out;
}

function be32(value: number): Uint8Array {
	return Uint8Array.of(value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

/**
 * The 22-byte compressed address of FIPS 205 (ADRSc): layer (1 byte),
 * tree (8), type (1), then the key pair and the two words (4 each),
 * big-endian. A tree index is below 2^23 here, so a number holds it.
 */
function adrs(
	layer: number,
	tree: number,
	type: number,
	keypair = 0,
	word2 = 0,
	word3 = 0,
): Uint8Array {
	const out = new Uint8Array(22);
	out[0] = layer;
	out.set(be32(Math.floor(tree / 2 ** 32)), 1);
	out.set(be32(tree >>> 0), 5);
	out[9] = type;
	out.set(be32(keypair), 10);
	out.set(be32(word2), 14);
	out.set(be32(word3), 18);
	return out;
}

/** The tweakable hash: the first N bytes of Keccak-256(P || address || x). */
function th(P: Uint8Array, address: Uint8Array, x: Uint8Array): Uint8Array {
	return keccak_256(concatBytes(P, address, x)).slice(0, N);
}

/** `count` secrets from one SHAKE256 call, N bytes each, in order. */
function secrets(P: Uint8Array, S: Uint8Array, count: number, address: Uint8Array): Uint8Array[] {
	return chunks(shake256(concatBytes(P, address, S), { dkLen: count * N }), N);
}

type NodeHash = (z: number, i: number, x: Uint8Array) => Uint8Array;

/** The levels of a tree, leaves first; `node(z, i, x)` hashes the two children x of node i at height z. */
function merkle(leaves: Uint8Array[], node: NodeHash): Uint8Array[][] {
	const levels = [leaves];
	while (levels[levels.length - 1].length > 1) {
		const low = levels[levels.length - 1];
		const z = levels.length;
		const level: Uint8Array[] = [];
		for (let i = 0; i < low.length / 2; i++) {
			level.push(node(z, i, concatBytes(low[2 * i], low[2 * i + 1])));
		}
		levels.push(level);
	}
	return levels;
}

/** The root from a leaf and its siblings. */
function climb(value: Uint8Array, index: number, path: Uint8Array[], node: NodeHash): Uint8Array {
	path.forEach((sibling, at) => {
		const z = at + 1;
		const isLeft = (Math.floor(index / 2 ** (z - 1)) & 1) === 0;
		value = node(
			z,
			Math.floor(index / 2 ** z),
			isLeft ? concatBytes(value, sibling) : concatBytes(sibling, value),
		);
	});
	return value;
}

// WOTS+C: a one-time key of V chains, at (layer, tree, leaf)

function chain(
	P: Uint8Array,
	layer: number,
	tree: number,
	leaf: number,
	i: number,
	value: Uint8Array,
	start: number,
	end: number,
): Uint8Array {
	for (let j = start; j < end; j++) {
		value = th(P, adrs(layer, tree, CHAIN, leaf, i, j), value);
	}
	return value;
}

/** The V digits of what a one-time key signs, 4 bits each, most significant first. */
function digits(
	P: Uint8Array,
	layer: number,
	tree: number,
	leaf: number,
	M: Uint8Array,
	counter: Uint8Array,
): number[] {
	const h = keccak_256(concatBytes(P, adrs(layer, tree, ENCODING, leaf), M, counter));
	const out: number[] = [];
	for (let i = 0; i < V; i++) {
		out.push(i % 2 === 0 ? h[i >> 1] >> 4 : h[i >> 1] & 15);
	}
	return out;
}

function sum(values: number[]): number {
	return values.reduce((total, value) => total + value, 0);
}

function wotsSecrets(P: Uint8Array, S: Uint8Array, layer: number, tree: number, leaf: number) {
	return secrets(P, S, V, adrs(layer, tree, WOTS_PRF, leaf));
}

function wotsPk(P: Uint8Array, S: Uint8Array, layer: number, tree: number, leaf: number) {
	const ends = wotsSecrets(P, S, layer, tree, leaf).map((x, i) =>
		chain(P, layer, tree, leaf, i, x, 0, W - 1),
	);
	return th(P, adrs(layer, tree, WOTS_PK, leaf), concatBytes(...ends));
}

function wotsSign(
	P: Uint8Array,
	S: Uint8Array,
	layer: number,
	tree: number,
	leaf: number,
	M: Uint8Array,
): Uint8Array {
	// the least counter whose digits sum to T
	let counter = 0;
	let x = digits(P, layer, tree, leaf, M, be32(counter));
	while (sum(x) !== T) {
		counter++;
		x = digits(P, layer, tree, leaf, M, be32(counter));
	}
	const starts = wotsSecrets(P, S, layer, tree, leaf);
	return concatBytes(
		be32(counter),
		...starts.map((start, i) => chain(P, layer, tree, leaf, i, start, 0, x[i])),
	);
}

function wotsPkFromSig(
	P: Uint8Array,
	layer: number,
	tree: number,
	leaf: number,
	M: Uint8Array,
	sig: Uint8Array,
): Uint8Array | null {
	const x = digits(P, layer, tree, leaf, M, sig.slice(0, 4));
	if (sum(x) !== T) return null;
	const ends = chunks(sig.slice(4), N).map((value, i) =>
		chain(P, layer, tree, leaf, i, value, x[i], W - 1),
	);
	return th(P, adrs(layer, tree, WOTS_PK, leaf), concatBytes(...ends));
}

function treeNode(P: Uint8Array, layer: number, tree: number): NodeHash {
	return (z, i, x) => th(P, adrs(layer, tree, TREE, 0, z, i), x);
}

// FORS: K trees of 2^A secrets under the leaf (tree, leaf) of the bottom layer;
// tree c opens its secret `indices[c]`

function forsNode(P: Uint8Array, tree: number, leaf: number, c: number): NodeHash {
	return (z, i, x) => th(P, adrs(0, tree, FORS_TREE, leaf, z, c * 2 ** (A - z) + i), x);
}

function forsSign(
	P: Uint8Array,
	S: Uint8Array,
	tree: number,
	leaf: number,
	indices: number[],
): [Uint8Array, Uint8Array] {
	const roots: Uint8Array[] = [];
	const sig: Uint8Array[] = [];
	indices.forEach((s, c) => {
		const node = forsNode(P, tree, leaf, c);
		// the address of the tree's first leaf
		const sk = secrets(P, S, 1 << A, adrs(0, tree, FORS_PRF, leaf, 0, c << A));
		const levels = merkle(
			sk.map((x, j) => node(0, j, x)),
			node,
		);
		roots.push(levels[A][0]);
		sig.push(sk[s]);
		for (let z = 0; z < A; z++) sig.push(levels[z][(s >> z) ^ 1]);
	});
	return [th(P, adrs(0, tree, FORS_ROOTS, leaf), concatBytes(...roots)), concatBytes(...sig)];
}

function forsPkFromSig(
	P: Uint8Array,
	tree: number,
	leaf: number,
	indices: number[],
	sig: Uint8Array,
): Uint8Array {
	const openings = chunks(sig, (A + 1) * N);
	const roots = indices.map((s, c) => {
		const node = forsNode(P, tree, leaf, c);
		const opening = openings[c];
		return climb(node(0, s, opening.slice(0, N)), s, chunks(opening.slice(N), N), node);
	});
	return th(P, adrs(0, tree, FORS_ROOTS, leaf), concatBytes(...roots));
}

/**
 * The digest of a message: FIPS 205's H_msg. It picks the leaf of the
 * hypertree (an index of 28 bits, the bottom layer lowest) and the K FORS
 * secrets (A bits each, from the first 160 bits).
 */
function digest(R: Uint8Array, P: Uint8Array, root: Uint8Array, m: Uint8Array): [number, number[]] {
	const d = keccak_256(concatBytes(R, P, root, FRAME, m));
	const high = ((d[20] << 16) | (d[21] << 8) | d[22]) & 0x7fffff;
	const index = high * 32 + (d[23] & 31);
	const indices: number[] = [];
	for (let c = 0; c < K; c++) {
		// the A bits from the bit A * c of the digest
		let value = 0;
		for (let bit = A * c; bit < A * (c + 1); bit++) {
			value = (value << 1) | ((d[bit >> 3] >> (7 - (bit & 7))) & 1);
		}
		indices.push(value);
	}
	return [index, indices];
}

/** (tree, leaf) of the index at a layer. */
function position(index: number, layer: number): [number, number] {
	const below = LAYERS.slice(0, layer).reduce((total, h) => total + h, 0);
	const e = Math.floor(index / 2 ** below);
	return [Math.floor(e / 2 ** LAYERS[layer]), e % 2 ** LAYERS[layer]];
}

interface SecretKey {
	S: Uint8Array;
	P: Uint8Array;
	prf: Uint8Array;
	root: Uint8Array;
	b: number;
	kept: Uint8Array[][];
	surrogates: Uint8Array[];
}

/**
 * The key of the seed S whose signer keeps the first 2^b leaves of the top
 * tree; the nodes of the rest of the top tree are replaced by surrogates, so
 * b changes the public key.
 */
function keygen(S: Uint8Array, b: number): SecretKey {
	// the profile b in P's place: a key per profile
	const o = shake256(concatBytes(TAG, new Uint8Array(6), Uint8Array.of(b), adrs(0, 0, KEYS), S), {
		dkLen: N + 32,
	});
	const P = o.slice(0, N);
	const prf = o.slice(N);
	const node = treeNode(P, 2, 0);
	const leaves: Uint8Array[] = [];
	for (let j = 0; j < 2 ** b; j++) leaves.push(wotsPk(P, S, 2, 0, j));
	const kept = merkle(leaves, node);
	// the surrogates of the top tree, from height b up, are the blocks of one
	// SHAKE256 call: S never enters Keccak-256
	const surrogates = b < LAYERS[2] ? secrets(P, S, LAYERS[2] - b, adrs(2, 0, SURROGATE)) : [];
	let root = kept[b][0];
	surrogates.forEach((surrogate, at) => {
		root = node(b + 1 + at, 0, concatBytes(root, surrogate));
	});
	return { S, P, prf, root, b, kept, surrogates };
}

function sign(sk: SecretKey, m: Uint8Array): Uint8Array {
	const { S, P, prf, root, b, kept, surrogates } = sk;
	// the randomizer: the first of R0, R0 + 1, R0 + 2, ... whose index lands in the kept leaves
	const R = keccak_256(concatBytes(prf, P, FRAME, m)).slice(0, N);
	let index: number;
	let indices: number[];
	for (;;) {
		[index, indices] = digest(R, P, root, m);
		if (position(index, 2)[1] < 2 ** b) break;
		// R + 1, modulo 2^(8 N)
		for (let at = N - 1; at >= 0; at--) {
			R[at] = (R[at] + 1) & 0xff;
			if (R[at] !== 0) break;
		}
	}
	const [bottomTree, bottomLeaf] = position(index, 0);
	let [M, fors] = forsSign(P, S, bottomTree, bottomLeaf, indices);
	const parts: Uint8Array[] = [R.slice(), fors];
	for (let layer = 0; layer < 3; layer++) {
		const [tree, leaf] = position(index, layer);
		parts.push(wotsSign(P, S, layer, tree, leaf, M));
		let path: Uint8Array[];
		if (layer < 2) {
			// a lower tree is rebuilt
			const leaves: Uint8Array[] = [];
			for (let j = 0; j < 2 ** LAYERS[layer]; j++) leaves.push(wotsPk(P, S, layer, tree, j));
			const levels = merkle(leaves, treeNode(P, layer, tree));
			path = [];
			for (let z = 0; z < LAYERS[layer]; z++) path.push(levels[z][(leaf >> z) ^ 1]);
			M = levels[levels.length - 1][0];
		} else {
			path = [];
			for (let z = 0; z < b; z++) path.push(kept[z][(leaf >> z) ^ 1]);
			path.push(...surrogates);
		}
		parts.push(...path);
	}
	return concatBytes(...parts);
}

function verify(pk: Uint8Array, m: Uint8Array, sig: Uint8Array): boolean {
	if (pk.length !== 2 * N || m.length !== MESSAGE_LENGTH || sig.length !== SIGNATURE_LENGTH) {
		return false;
	}
	const P = pk.slice(0, N);
	const root = pk.slice(N);
	let at = N + K * (A + 1) * N;
	const [index, indices] = digest(sig.slice(0, N), P, root, m);
	const [bottomTree, bottomLeaf] = position(index, 0);
	let M: Uint8Array | null = forsPkFromSig(P, bottomTree, bottomLeaf, indices, sig.slice(N, at));
	for (let layer = 0; layer < LAYERS.length; layer++) {
		const height = LAYERS[layer];
		const [tree, leaf] = position(index, layer);
		M = wotsPkFromSig(P, layer, tree, leaf, M, sig.slice(at, at + 4 + V * N));
		if (M === null) return false;
		at += 4 + V * N;
		M = climb(M, leaf, chunks(sig.slice(at, at + height * N), N), treeNode(P, layer, tree));
		at += height * N;
	}
	return M !== null && equalBytes(M, root);
}

/**
 * A leanSPHINCS public key: the two 18-byte halves of its 36 bytes, as
 * 0x-prefixed hex strings.
 */
export interface ExperimentalLeanSphincsPublicKey {
	/** The public seed `P`, the first half of the public key (18 bytes). */
	publicSeed: string;
	/** The root of the top tree, the second half of the public key (18 bytes). */
	root: string;
}

/**
 * **EXPERIMENTAL — not ready for production.** A leanSPHINCS
 * (post-quantum, hash-based) key and signer, in TypeScript.
 *
 * leanSPHINCS is the stateless hash-based signature scheme over Keccak-256 of
 * https://github.com/ethereum/lean-sphincs, which is still under audit and may
 * change. This is a port of its reference signer: for a seed it gives the
 * key and the signatures that the reference signer gives.
 *
 * What makes it unfit for production, beyond the scheme's own status:
 * - it is not audited, and not constant time;
 * - it holds the secret seed in the memory of the JavaScript runtime;
 * - a key must not sign more than 340,000 messages (the limit of the
 *   "standard" profile, the only one here), and nothing here counts them.
 *
 * Making a key takes a second or two (about 550,000 hashes); a signature is
 * faster.
 *
 * @example
 * const signer = ExperimentalLeanSphincsSigner.fromSeed(seed); // 32 bytes
 * const signature = signer.signHash(safeOperationHash);
 */
export class ExperimentalLeanSphincsSigner {
	/** The length of a signature, in bytes. */
	static readonly SIGNATURE_LENGTH = SIGNATURE_LENGTH;
	/** The length of a message, in bytes. */
	static readonly MESSAGE_LENGTH = MESSAGE_LENGTH;
	/** The number of signatures a key may make. */
	static readonly MAX_SIGNATURES = 340_000;
	/**
	 * The 4 bytes that complete a 32-byte hash to the 36-byte message that a
	 * Safe leanSPHINCS signer contract verifies: `hash || MESSAGE_DOMAIN`
	 * (`bytes4(keccak256("SafeLeanSphincsSigner"))`).
	 */
	static readonly SAFE_MESSAGE_DOMAIN = "0x2ee407d5";

	private readonly secretKey: SecretKey;
	/** The public key of this signer. */
	readonly publicKey: ExperimentalLeanSphincsPublicKey;

	private constructor(secretKey: SecretKey) {
		this.secretKey = secretKey;
		this.publicKey = {
			publicSeed: hexlify(secretKey.P),
			root: hexlify(secretKey.root),
		};
	}

	/**
	 * Makes the key of a secret seed (the "standard" profile of leanSPHINCS).
	 * @param seed - the secret seed: 32 bytes, as bytes or a 0x-prefixed hex string
	 * @returns the signer of the key
	 */
	static fromSeed(seed: string | Uint8Array): ExperimentalLeanSphincsSigner {
		const S = typeof seed === "string" ? getBytes(seed) : Uint8Array.from(seed);
		if (S.length !== 32) {
			throw new RangeError("ExperimentalLeanSphincsSigner: the seed must be 32 bytes");
		}
		return new ExperimentalLeanSphincsSigner(keygen(S, STANDARD));
	}

	/**
	 * Makes the key that a passkey gives through the PRF extension of
	 * WebAuthn: the key of the seed derived from the PRF output
	 * (`experimentalDeriveSeedFromPasskeyPrf`). The same passkey, asked with
	 * the same PRF input, gives the same key, on any device that has it.
	 * @param prfOutput - the 32 bytes of the PRF output
	 * (`experimentalGetPasskeyPrfOutput`, `experimentalRequestPasskeyPrfOutput`)
	 * @param options - the index of the key: another index is another key of the same passkey
	 * @returns the signer of the key
	 */
	static fromPasskeyPrf(
		prfOutput: string | Uint8Array,
		options: ExperimentalPasskeyPrfSeedOptions = {},
	): ExperimentalLeanSphincsSigner {
		return ExperimentalLeanSphincsSigner.fromSeed(
			experimentalDeriveSeedFromPasskeyPrf(prfOutput, "leanSPHINCS", options),
		);
	}

	/**
	 * Signs a 36-byte message.
	 * @param message - the message, 36 bytes
	 * @returns the signature, 5646 bytes
	 */
	signMessage(message: Uint8Array): Uint8Array {
		if (message.length !== MESSAGE_LENGTH) {
			throw new RangeError("ExperimentalLeanSphincsSigner: the message must be 36 bytes");
		}
		return sign(this.secretKey, message);
	}

	/**
	 * Signs a 32-byte hash as a Safe leanSPHINCS signer contract verifies it:
	 * the message is `hash || messageDomain`.
	 * @param hash - the hash to sign (for example of a Safe operation), 32 bytes
	 * @param messageDomain - the 4 bytes that complete the message
	 * @returns the signature, a 0x-prefixed hex string of 5646 bytes
	 */
	signHash(
		hash: string,
		messageDomain: string = ExperimentalLeanSphincsSigner.SAFE_MESSAGE_DOMAIN,
	): `0x${string}` {
		return hexlify(
			this.signMessage(ExperimentalLeanSphincsSigner.messageOfHash(hash, messageDomain)),
		) as `0x${string}`;
	}

	/**
	 * Verifies a signature of a 36-byte message.
	 * @returns whether the signature is valid
	 */
	static verifyMessage(
		publicKey: ExperimentalLeanSphincsPublicKey,
		message: Uint8Array,
		signature: string | Uint8Array,
	): boolean {
		const P = getBytes(publicKey.publicSeed);
		const root = getBytes(publicKey.root);
		if (P.length !== N || root.length !== N) return false;
		const sig = typeof signature === "string" ? getBytes(signature) : signature;
		return verify(concatBytes(P, root), message, sig);
	}

	/**
	 * Verifies a signature of a 32-byte hash, as a Safe leanSPHINCS signer
	 * contract does.
	 * @returns whether the signature is valid
	 */
	static verifyHash(
		publicKey: ExperimentalLeanSphincsPublicKey,
		hash: string,
		signature: string | Uint8Array,
		messageDomain: string = ExperimentalLeanSphincsSigner.SAFE_MESSAGE_DOMAIN,
	): boolean {
		return ExperimentalLeanSphincsSigner.verifyMessage(
			publicKey,
			ExperimentalLeanSphincsSigner.messageOfHash(hash, messageDomain),
			signature,
		);
	}

	private static messageOfHash(hash: string, messageDomain: string): Uint8Array {
		const h = getBytes(hash);
		const domain = getBytes(messageDomain);
		if (h.length !== 32 || domain.length !== 4) {
			throw new RangeError(
				"ExperimentalLeanSphincsSigner: the hash must be 32 bytes and the message domain 4",
			);
		}
		return concatBytes(h, domain);
	}
}
