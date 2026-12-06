import { readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { computeContentHash } from "./hash.ts";
import { type BuildOptions, logLine, resolveBuildOptions } from "./utils.ts";

/** A stamped file as read from disk, with its references to the bundle located. */
interface StampTarget {
	/** The file's current text. */
	text: string;
	/** Matches every reference. Groups: quote, path as written, `?v=` value. */
	pattern: RegExp;
	/** One entry per reference: the quoted string as written, and its `?v=` value. */
	references: { quoted: string; stamp: string | undefined }[];
}

/** A stamped file's next text, worked out but not written. See {@link planStamps}. */
export interface StampPlan {
	/** Absolute path of the stamped file. */
	file: string;
	/** The hash every reference carries in `text`. */
	hash: string;
	/** The file's text with every reference at `?v=<hash>`. */
	text: string;
	/** False when the file already reads like that: there is nothing to write. */
	changed: boolean;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isNotFound = (error: unknown): boolean =>
	(error as NodeJS.ErrnoException | null)?.code === "ENOENT";

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/** Absolute paths of the `stamp` files, each once, in the order given. */
export function resolveStampFiles(stamp: string[]): string[] {
	const cwd = process.cwd();
	return [...new Set(stamp.map((file) => resolve(cwd, file)))];
}

/**
 * Reads `file` and finds its references to the bundle at `outPath`.
 *
 * A reference is a single- or double-quoted string holding the path from the
 * file's directory to the bundle (`/` separators), with an optional leading
 * `./` and an optional `?v=<hex>`. Matching the quoted string, not a tag,
 * covers `<script src>`, an `import` in an inline module script and an import
 * map alike.
 *
 * @throws Error when the file does not exist or holds no reference
 */
async function readStampTarget(file: string, outPath: string): Promise<StampTarget> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if (isNotFound(error)) throw new Error(`Stamp file not found: ${file}`);
		throw error;
	}

	const path = relative(dirname(file), outPath).split(sep).join("/");
	const pattern = new RegExp(
		`(["'])((?:\\./)?${escapeRegExp(path)})(?:\\?v=([0-9a-f]*))?\\1`,
		"g",
	);
	const references = Array.from(text.matchAll(pattern), (m) => ({
		quoted: m[0],
		stamp: m[3],
	}));
	if (references.length === 0) {
		throw new Error(
			`No reference to the bundle in ${file}: looked for a quoted "${path}" ` +
				'(a leading "./" and a "?v=<hash>" are allowed)',
		);
	}
	return { text, pattern, references };
}

/**
 * Works out the stamped text of every file, writing nothing: the caller writes
 * the bundle first and the changed files after it. Run before the bundle is
 * written, a file that cannot be stamped then fails the build while the
 * previous bundle and its stamps still agree.
 *
 * @param files - Absolute paths (see {@link resolveStampFiles})
 * @param outPath - Absolute path of the bundle
 * @param code - The bundle's code, as it will be written
 * @throws Error when a file does not exist or holds no reference to the bundle
 */
export async function planStamps(
	files: string[],
	outPath: string,
	code: string,
): Promise<StampPlan[]> {
	if (files.length === 0) return [];
	const hash = await computeContentHash(code);
	const plans: StampPlan[] = [];
	for (const file of files) {
		const { text, pattern } = await readStampTarget(file, outPath);
		const next = text.replace(pattern, `$1$2?v=${hash}$1`);
		plans.push({ file, hash, text: next, changed: next !== text });
	}
	return plans;
}

/** What is wrong with `file`'s stamps, or undefined when all of them carry `hash`. */
async function findStampProblem(
	file: string,
	outPath: string,
	hash: string,
): Promise<string | undefined> {
	let target: StampTarget;
	try {
		target = await readStampTarget(file, outPath);
	} catch (error) {
		return messageOf(error);
	}
	const stale = target.references.filter((r) => r.stamp !== hash);
	if (stale.length === 0) return undefined;
	return (
		`Stamp out of date in ${file}: found ${stale.map((r) => r.quoted).join(", ")}, ` +
		`expected ?v=${hash}`
	);
}

/**
 * Checks that every `stamp` file references the bundle on disk at its current
 * hash, without building or writing anything. For a project that commits both
 * the bundle and the page loading it: a rebuild without `stamp`, or a hand
 * edit, leaves the pair out of step, and this is the guard for it.
 *
 * Reads `outDir/outFile`, hashes its bytes the way {@link build} hashes the
 * code, and requires every reference in every file to carry `?v=<hash>`. Only
 * `outDir`, `outFile` and `stamp` are read from the options. One line per file
 * goes to stderr.
 *
 * @param options - The options the bundle was built with
 * @throws Error if `stamp` is empty, the bundle does not exist, or any file is
 *   missing, holds no reference, or holds one that is not at the current hash.
 *   The message lists every problem found.
 * @example
 * ```ts
 * import { checkStamps } from "@marianmeres/bundle";
 *
 * await checkStamps({ outDir: "example/dist", stamp: ["example/index.html"] });
 * ```
 */
export async function checkStamps(options: BuildOptions = {}): Promise<void> {
	const { outDir, outFile, stamp } = resolveBuildOptions(options);
	const cwd = process.cwd();
	const outPath = resolve(cwd, outDir, outFile);
	const files = resolveStampFiles(stamp);

	// Logged here, like build() logs its own failures: the CLI only sets the exit code.
	const failure = (message: string, summary = message): Error => {
		logLine(`Stamp check failed: ${summary}`, "red");
		return new Error(`Stamp check failed: ${message}`);
	};

	if (files.length === 0) throw failure("no stamp files given");

	let bytes: Uint8Array;
	try {
		bytes = await readFile(outPath);
	} catch (error) {
		throw failure(
			isNotFound(error) ? `bundle not found: ${outPath}` : messageOf(error),
		);
	}
	const hash = await computeContentHash(bytes);
	logLine(`Checking stamps against ${relative(cwd, outPath)} (?v=${hash})...`);

	const problems: string[] = [];
	for (const file of files) {
		const problem = await findStampProblem(file, outPath, hash);
		if (problem === undefined) {
			logLine(`  ✓ ${relative(cwd, file)}`, "green");
		} else {
			logLine(`  ✗ ${problem}`, "red");
			problems.push(problem);
		}
	}
	if (problems.length > 0) {
		// each problem has its own line above; the error carries them all
		throw failure(
			problems.join("; "),
			`${problems.length} of ${files.length} stamped file(s) out of step`,
		);
	}
}
