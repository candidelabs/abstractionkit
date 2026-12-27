import type { LeanSphincsPublicKey } from "./LeanSphincsSigner";

/**
 * Where the number of signing attempts of leanSPHINCS keys is kept. A key
 * may sign a limited number of times, and every attempt counts: also one
 * that is repeated, and one that gives no signature.
 *
 * One store for a key, wherever the key signs, and one that is not set back:
 * a store that is restored from a copy counts too few.
 */
export interface SignatureCountStore {
	/**
	 * Adds one to the count of a key, saves it, and returns it. One step: two
	 * callers at once do not get the same number. The count is saved before
	 * this returns.
	 *
	 * @param publicKey - `PK.seed || PK.root`, 40 bytes, as lower-case hex
	 */
	increment(publicKey: string): Promise<number>;
	/** The count of a key, or undefined for a key that the store has not seen. */
	get(publicKey: string): Promise<number | undefined>;
	/** Sets the count of a key that the store has not seen. Does nothing for a key that it has. */
	start(publicKey: string, count: number): Promise<void>;
}

/** What a signer is told of its count. */
export type SignatureCountOptions = {
	/**
	 * The count of a key that the store has not seen: 0 for a new key, and
	 * the number of attempts so far for a key that signed elsewhere. Without
	 * it such a key does not sign. Not read for a key that the store has.
	 */
	startAt?: number;
};

/** A leanSPHINCS public key as a store names it: `PK.seed || PK.root`, as lower-case hex. */
export function signatureCountKey(publicKey: LeanSphincsPublicKey): string {
	return `${publicKey.seed}${publicKey.root.slice(2)}`.toLowerCase();
}

/**
 * Throws unless `store` is a store and `options` are those of a count: what a
 * signer checks before the work of making its key.
 */
export function assertSignatureCount(
	store: SignatureCountStore,
	options: SignatureCountOptions = {},
): void {
	assertStore(store);
	if (options.startAt !== undefined) {
		assertCount(options.startAt, "startAt");
	}
}

function assertStore(store: SignatureCountStore): void {
	if (
		typeof store?.increment !== "function" ||
		typeof store?.get !== "function" ||
		typeof store?.start !== "function"
	) {
		throw new TypeError(
			"a leanSPHINCS signer needs a signature count store: memorySignatureCountStore(), fileSignatureCountStore(path, fs), or one of your own",
		);
	}
}

function assertCount(count: unknown, what: string): asserts count is number {
	if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
		throw new RangeError(`${what} is a whole number, 0 or more`);
	}
}

/**
 * The count of one key in a store: what the signers of this package count
 * their attempts with.
 */
export class SignatureCounter {
	readonly #store: SignatureCountStore;
	readonly #key: string;
	readonly #maxSignatures: number;
	readonly #startAt: number | undefined;
	#started: Promise<void> | undefined;

	constructor(
		store: SignatureCountStore,
		publicKey: LeanSphincsPublicKey,
		maxSignatures: number,
		options: SignatureCountOptions = {},
	) {
		assertSignatureCount(store, options);
		assertCount(maxSignatures, "the number of signatures of a key");
		this.#store = store;
		this.#key = signatureCountKey(publicKey);
		this.#maxSignatures = maxSignatures;
		this.#startAt = options.startAt;
	}

	/** A key that the store has not seen starts at `startAt`, or does not sign. */
	#start(): Promise<void> {
		this.#started ??= (async () => {
			if ((await this.#store.get(this.#key)) !== undefined) {
				return;
			}
			if (this.#startAt === undefined) {
				throw new Error(
					"the signature count store has not seen this leanSPHINCS key: give startAt, 0 for a new key, or the number of signing attempts so far",
				);
			}
			await this.#store.start(this.#key, this.#startAt);
		})();
		// a failure is not kept: the next attempt asks the store again
		this.#started.catch(() => {
			this.#started = undefined;
		});
		return this.#started;
	}

	/**
	 * Tells the store of the key, if a start was given: so that the store has
	 * the key from when its signer is made, and not only from its first
	 * attempt. A store that fails here is asked again at the first attempt.
	 */
	async register(): Promise<void> {
		if (this.#startAt !== undefined) {
			await this.#start().catch(() => {});
		}
	}

	/**
	 * Counts a signing attempt, before the key is used: adds one to the count
	 * and saves it. An attempt that then fails stays counted.
	 *
	 * @throws if the key has made all of its signatures
	 */
	async attempt(): Promise<number> {
		await this.#start();
		// asked first, so that a key at its limit does not count on for ever
		const before = await this.#store.get(this.#key);
		if (before !== undefined && before >= this.#maxSignatures) {
			throw new Error(
				`the leanSPHINCS key has made all of its ${this.#maxSignatures} signatures: it must not sign again`,
			);
		}
		const count = await this.#store.increment(this.#key);
		assertCount(count, "the count of a signature count store");
		if (count > this.#maxSignatures) {
			throw new Error(
				`the leanSPHINCS key has made all of its ${this.#maxSignatures} signatures: it must not sign again`,
			);
		}
		return count;
	}

	/** The number of signing attempts of the key so far. */
	async count(): Promise<number> {
		await this.#start();
		return (await this.#store.get(this.#key)) as number;
	}
}

/**
 * A store in memory: for tests, and for a key that is made, used and
 * forgotten in one run. Its counts are lost when the program ends.
 */
export function memorySignatureCountStore(): SignatureCountStore {
	const counts = new Map<string, number>();
	return {
		async increment(publicKey) {
			const count = (counts.get(publicKey) ?? 0) + 1;
			counts.set(publicKey, count);
			return count;
		},
		async get(publicKey) {
			return counts.get(publicKey);
		},
		async start(publicKey, count) {
			if (!counts.has(publicKey)) {
				counts.set(publicKey, count);
			}
		},
	};
}

/** What {@link fileSignatureCountStore} uses of `node:fs/promises`. */
export interface SignatureCountFileSystem {
	readFile(path: string, encoding: "utf8"): Promise<string>;
	open(
		path: string,
		flags: string,
	): Promise<{
		writeFile(data: string): Promise<void>;
		sync(): Promise<void>;
		close(): Promise<void>;
	}>;
	rename(from: string, to: string): Promise<void>;
	unlink(path: string): Promise<void>;
}

/**
 * A store in a file, for Node.js: JSON, a count for each public key.
 *
 * A change takes a lock (the file `path + ".lock"`), writes the counts to a
 * new file, has it written to the disk, and puts it in the place of the old
 * one. So a program that stops in the middle leaves the old counts or the new
 * ones, and two programs with the same file do not give the same number.
 *
 * @param path - the file. It is made at the first count.
 * @param fs - `require("node:fs/promises")`: given, so that this package
 * does not name a module that a browser does not have
 * @example
 * const store = fileSignatureCountStore("lean-sphincs-counts.json", require("node:fs/promises"));
 */
export function fileSignatureCountStore(
	path: string,
	fs: SignatureCountFileSystem,
): SignatureCountStore {
	if (typeof path !== "string" || path === "" || typeof fs?.open !== "function") {
		throw new TypeError(
			'fileSignatureCountStore(path, fs): a path, and require("node:fs/promises")',
		);
	}
	const lock = `${path}.lock`;
	const code = (error: unknown) => (error as { code?: string } | null)?.code;

	const read = async (): Promise<Record<string, number>> => {
		let text: string;
		try {
			text = await fs.readFile(path, "utf8");
		} catch (error) {
			if (code(error) === "ENOENT") {
				return {};
			}
			throw error;
		}
		// a file that does not read as counts is not taken for no counts
		const counts: unknown = JSON.parse(text);
		if (typeof counts !== "object" || counts === null || Array.isArray(counts)) {
			throw new Error(`${path} is not a file of signature counts`);
		}
		for (const count of Object.values(counts)) {
			assertCount(count, `a count in ${path}`);
		}
		return counts as Record<string, number>;
	};

	const locked = async <T>(change: (counts: Record<string, number>) => T): Promise<T> => {
		for (let waited = 0; ; waited += 20) {
			try {
				await (await fs.open(lock, "wx")).close();
				break;
			} catch (error) {
				if (code(error) !== "EEXIST") {
					throw error;
				}
				if (waited >= 10_000) {
					throw new Error(
						`${lock} is held: if no program is signing, one stopped in the middle, and the file can be deleted`,
					);
				}
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		}
		try {
			const counts = await read();
			const before = JSON.stringify(counts);
			const result = change(counts);
			if (JSON.stringify(counts) !== before) {
				const next = `${path}.${Date.now().toString(36)}${Math.random().toString(36).slice(2)}.tmp`;
				const file = await fs.open(next, "w");
				try {
					await file.writeFile(`${JSON.stringify(counts, null, "\t")}\n`);
					await file.sync();
				} finally {
					await file.close();
				}
				await fs.rename(next, path);
			}
			return result;
		} finally {
			await fs.unlink(lock);
		}
	};

	// one change at a time in this program: the lock is for the other ones
	let last: Promise<unknown> = Promise.resolve();
	const inTurn = <T>(change: (counts: Record<string, number>) => T): Promise<T> => {
		const next = last.then(
			() => locked(change),
			() => locked(change),
		);
		last = next;
		return next;
	};

	return {
		increment: (publicKey) =>
			inTurn((counts) => {
				counts[publicKey] = (counts[publicKey] ?? 0) + 1;
				return counts[publicKey];
			}),
		get: (publicKey) => inTurn((counts) => counts[publicKey]),
		start: (publicKey, count) =>
			inTurn((counts) => {
				counts[publicKey] ??= count;
			}),
	};
}

/** A holder of a leanSPHINCS key, as {@link withSignatureCount} takes it. */
export interface UncountedLeanSphincsSigner {
	readonly publicKey: LeanSphincsPublicKey;
	readonly maxSignatures?: number;
	signHash?(hash: `0x${string}`): `0x${string}` | Promise<`0x${string}`>;
	signMessage?(message: `0x${string}`): string | Promise<string>;
}

/** The signer of {@link withSignatureCount}. */
export interface CountedLeanSphincsSigner {
	readonly publicKey: LeanSphincsPublicKey;
	readonly maxSignatures: number;
	signHash(hash: `0x${string}`): Promise<`0x${string}`>;
	signMessage(message: `0x${string}`): Promise<string>;
	/** The number of signing attempts of the key so far. */
	signatureCount(): Promise<number>;
}

/**
 * Counts the signing attempts of a signer that does not count them: one that
 * holds its key elsewhere, in a worker or behind a service. The signers of
 * this package count theirs already.
 *
 * @param signer - the signer. Each call of the result is one attempt.
 * @param options.maxSignatures - the number of signatures of the key, if the signer does not say
 * @throws if neither the signer nor the options tell the number of signatures of the key
 */
export function withSignatureCount(
	signer: UncountedLeanSphincsSigner,
	store: SignatureCountStore,
	options: SignatureCountOptions & { maxSignatures?: number } = {},
): CountedLeanSphincsSigner {
	const maxSignatures = options.maxSignatures ?? signer.maxSignatures;
	if (maxSignatures === undefined) {
		throw new RangeError(
			"the number of signatures of the key is not known: give maxSignatures, 130,687 for a standard key",
		);
	}
	const counter = new SignatureCounter(store, signer.publicKey, maxSignatures, options);
	const counted = async <T>(sign: (() => T | Promise<T>) | undefined, name: string): Promise<T> => {
		if (sign === undefined) {
			throw new Error(`the signer has no ${name}`);
		}
		await counter.attempt();
		return sign();
	};
	return {
		publicKey: signer.publicKey,
		maxSignatures,
		signHash: (hash) =>
			counted(
				signer.signHash && (() => signer.signHash?.(hash)),
				"signHash",
			) as Promise<`0x${string}`>,
		signMessage: (message) =>
			counted(
				signer.signMessage && (() => signer.signMessage?.(message)),
				"signMessage",
			) as Promise<string>,
		signatureCount: () => counter.count(),
	};
}
