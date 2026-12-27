import { keccak_256, shake256 } from "@noble/hashes/sha3";

// ---------------------------------------------------------------------------
// leanSPHINCS: a stateless, hash-based (post-quantum) signature scheme.
//
// A port of the reference signer of https://github.com/ethereum/lean-sphincs
// (evm/sphincs.py, MIT OR Apache-2.0), definition by definition: the same seed
// gives the same key, and the same key and message the same signature. Its
// signatures are the ones that the `LeanSphincs` verifier of Safe accepts
// (vendor/lean-sphincs in safe-fndn/safe-smart-account).
// ---------------------------------------------------------------------------

/** The numbers that define one parameter set of leanSPHINCS. */
export interface SchemeParameters {
	/** Bytes of a hash value. */
	N: number;
	/** Tree heights, bottom layer first. */
	LAYERS: readonly [number, number, number];
	/** Number of FORS trees. */
	K: number;
	/** Number of WOTS+C chains. */
	V: number;
	/** Target sum of the digits of a WOTS+C key. */
	T: number;
	/** Bytes of a message. */
	MESSAGE_LENGTH: number;
	/** Names the parameter set inside the hash of a message. */
	CONTEXT: string;
}

/** A secret key, with the part of the top tree that the signer keeps. */
export interface SecretKey {
	S: Uint8Array;
	P: Uint8Array;
	prf: Uint8Array;
	root: Uint8Array;
	kept: Uint8Array[][];
	surrogates: Uint8Array[];
}

export interface Scheme {
	signatureLength: number;
	keygen(seed: Uint8Array): SecretKey;
	sign(secretKey: SecretKey, message: Uint8Array): Uint8Array;
	verify(P: Uint8Array, root: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
}

type NodeHash = (z: number, i: number, x: Uint8Array) => Uint8Array;

/** Height of a FORS tree. */
const A = 10;
/** Positions of a WOTS+C chain. */
const W = 16;
/**
 * The signer keeps the first 2^B leaves of the top tree (the "standard"
 * profile). The profile is part of the key: another one gives another key.
 */
const B = 10;
/** Attempts of each search of the signer, as in the specification. */
const MAX_ATTEMPTS = 2 ** 32;

const TAG = asciiBytes("leanSPHINCS");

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

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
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
 * big-endian. A tree index is below 2^25 here, so its high word is zero.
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
	out.set(be32(tree), 5);
	out[9] = type;
	out.set(be32(keypair), 10);
	out.set(be32(word2), 14);
	out.set(be32(word3), 18);
	return out;
}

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

/** The siblings of a leaf, from the bottom up, for `height` levels. */
function siblings(levels: Uint8Array[][], leaf: number, height: number): Uint8Array[] {
	const path: Uint8Array[] = [];
	for (let z = 0; z < height; z++) path.push(levels[z][(leaf >> z) ^ 1]);
	return path;
}

/** The root from a leaf and its siblings. */
function climb(leaf: Uint8Array, index: number, path: Uint8Array[], node: NodeHash): Uint8Array {
	return path.reduce((value, sibling, at) => {
		const isLeft = ((index >> at) & 1) === 0;
		return node(
			at + 1,
			index >> (at + 1),
			isLeft ? concatBytes(value, sibling) : concatBytes(sibling, value),
		);
	}, leaf);
}

export function createScheme(parameters: SchemeParameters): Scheme {
	const { N, LAYERS, K, V, T, MESSAGE_LENGTH } = parameters;
	const context = asciiBytes(parameters.CONTEXT);
	/** FIPS 205's framing of a message under a context: 0x00 || len(context) || context. */
	const FRAME = concatBytes(Uint8Array.of(0x00, context.length), context);
	const FORS_LENGTH = K * (A + 1) * N;
	const WOTS_LENGTH = 4 + V * N;
	const signatureLength =
		N + FORS_LENGTH + LAYERS.reduce((total, height) => total + WOTS_LENGTH + height * N, 0);
	/** Bits of the tree index of the bottom layer. */
	const TREE_BITS = LAYERS[1] + LAYERS[2];

	/** The tweakable hash: the first N bytes of Keccak-256(P || address || x). */
	function th(P: Uint8Array, address: Uint8Array, x: Uint8Array): Uint8Array {
		return keccak_256(concatBytes(P, address, x)).slice(0, N);
	}

	/** `count` secrets from one SHAKE256 call, N bytes each, in order. */
	function secrets(P: Uint8Array, S: Uint8Array, count: number, address: Uint8Array): Uint8Array[] {
		return chunks(shake256(concatBytes(P, address, S), { dkLen: count * N }), N);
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

	/**
	 * The V digits of what a one-time key signs, 4 bits each, most significant
	 * first, or null if they do not sum to T.
	 */
	function digits(
		P: Uint8Array,
		layer: number,
		tree: number,
		leaf: number,
		M: Uint8Array,
		counter: Uint8Array,
	): number[] | null {
		const h = keccak_256(concatBytes(P, adrs(layer, tree, ENCODING, leaf), M, counter));
		const out: number[] = [];
		let sum = 0;
		for (let i = 0; i < V; i++) {
			const digit = i % 2 === 0 ? h[i >> 1] >> 4 : h[i >> 1] & 15;
			out.push(digit);
			sum += digit;
		}
		return sum === T ? out : null;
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
		for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
			const counter = be32(attempt);
			const x = digits(P, layer, tree, leaf, M, counter);
			if (x === null) continue;
			const starts = wotsSecrets(P, S, layer, tree, leaf);
			return concatBytes(
				counter,
				...starts.map((start, i) => chain(P, layer, tree, leaf, i, start, 0, x[i])),
			);
		}
		throw new Error("leanSPHINCS: no WOTS+C counter found");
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
		if (x === null) return null;
		const ends = chunks(sig.slice(4), N).map((value, i) =>
			chain(P, layer, tree, leaf, i, value, x[i], W - 1),
		);
		return th(P, adrs(layer, tree, WOTS_PK, leaf), concatBytes(...ends));
	}

	function treeNode(P: Uint8Array, layer: number, tree: number): NodeHash {
		return (z, i, x) => th(P, adrs(layer, tree, TREE, 0, z, i), x);
	}

	// FORS: K trees of 2^A secrets under the leaf (tree, leaf) of the bottom
	// layer; tree c opens its secret `indices[c]`

	function forsNode(P: Uint8Array, tree: number, leaf: number, c: number): NodeHash {
		return (z, i, x) => th(P, adrs(0, tree, FORS_TREE, leaf, z, (c << (A - z)) + i), x);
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
			sig.push(sk[s], ...siblings(levels, s, A));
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
			const [secret, ...path] = chunks(openings[c], N);
			return climb(node(0, s, secret), s, path, node);
		});
		return th(P, adrs(0, tree, FORS_ROOTS, leaf), concatBytes(...roots));
	}

	/**
	 * The digest of a message: FIPS 205's H_msg. Its first bytes give the K
	 * FORS indices (A bits each, most significant first), the next ones the
	 * leaf of the hypertree, the bottom layer lowest.
	 */
	function digest(
		R: Uint8Array,
		P: Uint8Array,
		root: Uint8Array,
		message: Uint8Array,
	): [number, number[]] {
		const d = keccak_256(concatBytes(R, P, root, FRAME, message));
		const indices: number[] = [];
		for (let c = 0; c < K; c++) {
			let value = 0;
			for (let bit = A * c; bit < A * (c + 1); bit++) {
				value = (value << 1) | ((d[bit >> 3] >> (7 - (bit & 7))) & 1);
			}
			indices.push(value);
		}
		let at = Math.ceil((K * A) / 8);
		let tree = 0;
		for (let i = 0; i < Math.ceil(TREE_BITS / 8); i++) tree = tree * 256 + d[at++];
		tree %= 2 ** TREE_BITS;
		return [tree * 2 ** LAYERS[0] + (d[at] % 2 ** LAYERS[0]), indices];
	}

	/** (tree, leaf) of the index at a layer. An index has at most 30 bits. */
	function position(index: number, layer: number): [number, number] {
		const below = LAYERS.slice(0, layer).reduce((total, height) => total + height, 0);
		const e = index >> below;
		return [e >> LAYERS[layer], e % 2 ** LAYERS[layer]];
	}

	/** The nodes of the top tree outside the kept leaves are replaced by surrogates. */
	function keygen(S: Uint8Array): SecretKey {
		// the profile in P's place: a key per profile
		const o = shake256(
			concatBytes(TAG, new Uint8Array(N - 12), Uint8Array.of(B), adrs(0, 0, KEYS), S),
			{ dkLen: N + 32 },
		);
		const P = o.slice(0, N);
		const prf = o.slice(N);
		const node = treeNode(P, 2, 0);
		const leaves: Uint8Array[] = [];
		for (let j = 0; j < 2 ** B; j++) leaves.push(wotsPk(P, S, 2, 0, j));
		const kept = merkle(leaves, node);
		const surrogates = secrets(P, S, LAYERS[2] - B, adrs(2, 0, SURROGATE));
		const root = surrogates.reduce(
			(value, surrogate, at) => node(B + 1 + at, 0, concatBytes(value, surrogate)),
			kept[B][0],
		);
		return { S, P, prf, root, kept, surrogates };
	}

	/**
	 * The randomizer: the first of R0, R0 + 1, R0 + 2, ... (modulo 2^(8 N))
	 * whose index lands in the kept leaves.
	 */
	function randomizer(
		secretKey: SecretKey,
		message: Uint8Array,
	): { R: Uint8Array; index: number; indices: number[] } {
		const { P, prf, root } = secretKey;
		const R = keccak_256(concatBytes(prf, P, FRAME, message)).slice(0, N);
		for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
			const [index, indices] = digest(R, P, root, message);
			if (position(index, 2)[1] < 2 ** B) return { R, index, indices };
			for (let at = N - 1; at >= 0; at--) {
				R[at] = (R[at] + 1) & 0xff;
				if (R[at] !== 0) break;
			}
		}
		throw new Error("leanSPHINCS: no randomizer found");
	}

	function sign(secretKey: SecretKey, message: Uint8Array): Uint8Array {
		const { S, P, kept, surrogates } = secretKey;
		const { R, index, indices } = randomizer(secretKey, message);
		const [bottomTree, bottomLeaf] = position(index, 0);
		const [forsPk, fors] = forsSign(P, S, bottomTree, bottomLeaf, indices);
		const parts: Uint8Array[] = [R, fors];
		let M = forsPk;
		for (let layer = 0; layer < LAYERS.length; layer++) {
			const [tree, leaf] = position(index, layer);
			parts.push(wotsSign(P, S, layer, tree, leaf, M));
			if (layer < 2) {
				// a lower tree is rebuilt
				const leaves: Uint8Array[] = [];
				for (let j = 0; j < 2 ** LAYERS[layer]; j++) leaves.push(wotsPk(P, S, layer, tree, j));
				const levels = merkle(leaves, treeNode(P, layer, tree));
				parts.push(...siblings(levels, leaf, LAYERS[layer]));
				M = levels[LAYERS[layer]][0];
			} else {
				parts.push(...siblings(kept, leaf, B), ...surrogates);
			}
		}
		return concatBytes(...parts);
	}

	function verify(
		P: Uint8Array,
		root: Uint8Array,
		message: Uint8Array,
		signature: Uint8Array,
	): boolean {
		if (
			P.length !== N ||
			root.length !== N ||
			message.length !== MESSAGE_LENGTH ||
			signature.length !== signatureLength
		) {
			return false;
		}
		let at = N + FORS_LENGTH;
		const [index, indices] = digest(signature.slice(0, N), P, root, message);
		const [bottomTree, bottomLeaf] = position(index, 0);
		let M = forsPkFromSig(P, bottomTree, bottomLeaf, indices, signature.slice(N, at));
		for (let layer = 0; layer < LAYERS.length; layer++) {
			const [tree, leaf] = position(index, layer);
			const pk = wotsPkFromSig(P, layer, tree, leaf, M, signature.slice(at, at + WOTS_LENGTH));
			if (pk === null) return false;
			at += WOTS_LENGTH;
			const end = at + LAYERS[layer] * N;
			M = climb(pk, leaf, chunks(signature.slice(at, end), N), treeNode(P, layer, tree));
			at = end;
		}
		return equalBytes(M, root);
	}

	return { signatureLength, keygen, sign, verify };
}
