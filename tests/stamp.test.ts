import assert from "node:assert/strict";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "../src/build.ts";
import { checkStamps } from "../src/stamp.ts";
import {
	buildOpts,
	ENTRY,
	fileHash,
	makeProject,
	read,
	removeProject,
} from "./_helpers.ts";

// build() and checkStamps() report progress on stderr; keep the test output readable.
beforeEach(() => {
	mock.method(console, "error", () => {});
});

const script = (ref: string) => `<script type="module" src=${ref}></script>\n`;
const mtime = async (path: string) => (await stat(path)).mtimeMs;

test("stamp writes the bundle's hash into every reference, keeping quote and prefix", async () => {
	const dir = await makeProject({
		"src/mod.ts": ENTRY,
		"index.html": [
			'<link rel="modulepreload" href="./dist/bundle.js">',
			"<script type='module' src='dist/bundle.js'></script>",
			'<script type="module">import { x } from "./dist/bundle.js";</script>',
			// not references to the bundle: left as they are
			'<a href="/dist/bundle.js">absolute</a>',
			'<a href="./dist/bundle.js?lang=en">another query string</a>',
			'<a href="./dist/bundle.js.map">another file</a>',
			'<a href="x/dist/bundle.js">another directory</a>',
			"<p>./dist/bundle.js, not quoted</p>",
			"",
		].join("\n"),
	});
	const page = join(dir, "index.html");
	try {
		await build(buildOpts(dir, { stamp: [page] }));
		const v = `?v=${await fileHash(join(dir, "dist", "bundle.js"))}`;
		assert.equal(
			await read(page),
			[
				`<link rel="modulepreload" href="./dist/bundle.js${v}">`,
				`<script type='module' src='dist/bundle.js${v}'></script>`,
				`<script type="module">import { x } from "./dist/bundle.js${v}";</script>`,
				'<a href="/dist/bundle.js">absolute</a>',
				'<a href="./dist/bundle.js?lang=en">another query string</a>',
				'<a href="./dist/bundle.js.map">another file</a>',
				'<a href="x/dist/bundle.js">another directory</a>',
				"<p>./dist/bundle.js, not quoted</p>",
				"",
			].join("\n"),
		);
	} finally {
		await removeProject(dir);
	}
});

test("stamp replaces an existing stamp and leaves an up-to-date file alone", async () => {
	const dir = await makeProject({
		"src/mod.ts": ENTRY,
		"index.html": script('"./dist/bundle.js?v=0000aaaa"'),
	});
	const page = join(dir, "index.html");
	const bundle = join(dir, "dist", "bundle.js");
	const opts = buildOpts(dir, { stamp: [page] });
	try {
		await build(opts);
		const first = await fileHash(bundle);
		assert.notEqual(first, "0000aaaa");
		assert.equal(await read(page), script(`"./dist/bundle.js?v=${first}"`));

		// same sources, same hash: the page is not written again
		const written = await mtime(page);
		await delay(20);
		await build(opts);
		assert.equal(await mtime(page), written);

		await writeFile(join(dir, "src", "mod.ts"), "export const x = 2;\n");
		await build(opts);
		const second = await fileHash(bundle);
		assert.notEqual(second, first);
		assert.equal(await read(page), script(`"./dist/bundle.js?v=${second}"`));
	} finally {
		await removeProject(dir);
	}
});

test("stamp resolves the reference from each stamped file's own directory", async () => {
	const importMap = (ref: string) =>
		`<script type="importmap">{ "imports": { "lib": ${ref} } }</script>\n`;
	const dir = await makeProject({
		"src/mod.ts": ENTRY,
		"index.html": script('"./dist/bundle.js"'), // one level above outDir
		"dist/inner.html": script('"bundle.js"') + script("'./bundle.js'"), // next to it
		"pages/deep/index.html": importMap('"../../dist/bundle.js"'),
	});
	const above = join(dir, "index.html");
	const inner = join(dir, "dist", "inner.html");
	const deep = join(dir, "pages", "deep", "index.html");
	try {
		// listing a file twice stamps it once
		await build(buildOpts(dir, { stamp: [above, inner, deep, above] }));
		const v = `?v=${await fileHash(join(dir, "dist", "bundle.js"))}`;
		assert.equal(await read(above), script(`"./dist/bundle.js${v}"`));
		assert.equal(
			await read(inner),
			script(`"bundle.js${v}"`) + script(`'./bundle.js${v}'`),
		);
		assert.equal(await read(deep), importMap(`"../../dist/bundle.js${v}"`));
	} finally {
		await removeProject(dir);
	}
});

test("a stamp file without a reference, or a missing one, fails before anything is written", async () => {
	const stamped = script('"./dist/bundle.js?v=0000aaaa"');
	const dir = await makeProject({
		"src/mod.ts": ENTRY,
		"index.html": stamped,
		"other.html": script('"./elsewhere/bundle.js"'),
	});
	const good = join(dir, "index.html");
	const other = join(dir, "other.html");
	const missing = join(dir, "nope.html");
	try {
		await assert.rejects(
			() => build(buildOpts(dir, { stamp: [good, other] })),
			(e: Error) =>
				e.message.includes("No reference to the bundle") &&
				e.message.includes(other) &&
				e.message.includes('"dist/bundle.js"'),
		);
		await assert.rejects(
			() => build(buildOpts(dir, { stamp: [good, missing] })),
			(e: Error) => e.message === `Stamp file not found: ${missing}`,
		);
		// neither the bundle nor the stampable page was touched
		await assert.rejects(() => stat(join(dir, "dist")), { code: "ENOENT" });
		assert.equal(await read(good), stamped);
	} finally {
		await removeProject(dir);
	}
});

test("stamp with hash: the stamp equals the hash in the hashed file name", async () => {
	const dir = await makeProject({
		"src/mod.ts": ENTRY,
		"index.html": script('"./dist/bundle.js"'),
	});
	const page = join(dir, "index.html");
	try {
		await build(buildOpts(dir, { stamp: [page], hash: true, minify: true }));
		const manifest = JSON.parse(
			await read(join(dir, "dist", "bundle.js.manifest.json")),
		);
		const hash = /^bundle\.([0-9a-f]{8})\.js$/.exec(manifest["bundle.js"])?.[1];
		assert.ok(hash, "hashed name in the manifest");
		assert.equal(await read(page), script(`"./dist/bundle.js?v=${hash}"`));
	} finally {
		await removeProject(dir);
	}
});

test("skipWrite does not stamp, and does not look at the stamp files", async () => {
	const dir = await makeProject({
		"src/mod.ts": ENTRY,
		"index.html": script('"./dist/bundle.js"'),
	});
	const page = join(dir, "index.html");
	try {
		const stamp = [page, join(dir, "nope.html")];
		await build(buildOpts(dir, { stamp, skipWrite: true }));
		assert.equal(await read(page), script('"./dist/bundle.js"'));
	} finally {
		await removeProject(dir);
	}
});

// ── checkStamps ─────────────────────────────────────────────────────────────

test("checkStamps passes on a bundle and pages built together, and touches neither", async () => {
	const dir = await makeProject({
		"src/mod.ts": ENTRY,
		"index.html": script('"./dist/bundle.js"'),
		"dist/inner.html": script('"bundle.js"'),
	});
	const bundle = join(dir, "dist", "bundle.js");
	const pages = [join(dir, "index.html"), join(dir, "dist", "inner.html")];
	try {
		await build(buildOpts(dir, { stamp: pages }));
		const before = await Promise.all([bundle, ...pages].map(mtime));
		await delay(20);

		// checks the bundle on disk: no entry is read, so a missing one is fine
		await checkStamps(buildOpts(dir, { stamp: pages, entry: "nope.ts" }));
		assert.deepEqual(await Promise.all([bundle, ...pages].map(mtime)), before);
	} finally {
		await removeProject(dir);
	}
});

test("checkStamps rejects a stale, a missing and a partial stamp, naming every file", async () => {
	const dir = await makeProject({
		"src/mod.ts": ENTRY,
		"ok.html": script('"./dist/bundle.js"'),
		"stale.html": script('"./dist/bundle.js"'),
		"bare.html": script('"./dist/bundle.js"'),
		"partial.html": script('"./dist/bundle.js"') + script("'dist/bundle.js'"),
	});
	const at = (name: string) => join(dir, name);
	const names = ["ok.html", "stale.html", "bare.html", "partial.html"];
	try {
		await build(buildOpts(dir, { stamp: names.map(at) }));
		const hash = await fileHash(at("dist/bundle.js"));

		// what a rebuild without --stamp, or a hand edit, leaves behind
		await writeFile(at("stale.html"), script('"./dist/bundle.js?v=0000aaaa"'));
		await writeFile(at("bare.html"), script('"./dist/bundle.js"'));
		await writeFile(
			at("partial.html"),
			script(`"./dist/bundle.js?v=${hash}"`) + script("'dist/bundle.js'"),
		);
		const before = await Promise.all(names.map((n) => read(at(n))));

		await assert.rejects(
			() => checkStamps(buildOpts(dir, { stamp: names.map(at) })),
			(e: Error) => {
				assert.match(e.message, /^Stamp check failed: /);
				assert.ok(!e.message.includes(at("ok.html")), "ok.html is in step");
				for (const [name, found] of [
					["stale.html", '"./dist/bundle.js?v=0000aaaa"'],
					["bare.html", '"./dist/bundle.js"'],
					["partial.html", "'dist/bundle.js'"],
				] as const) {
					const problem = `Stamp out of date in ${at(name)}: found ${found}, expected ?v=${hash}`;
					assert.ok(e.message.includes(problem), `${name}: ${e.message}`);
				}
				return true;
			},
		);
		assert.deepEqual(await Promise.all(names.map((n) => read(at(n)))), before);

		// the single file in step still passes on its own
		await checkStamps(buildOpts(dir, { stamp: [at("ok.html")] }));
	} finally {
		await removeProject(dir);
	}
});

test("checkStamps rejects when there is nothing to compare", async () => {
	const dir = await makeProject({
		"src/mod.ts": ENTRY,
		"index.html": script('"./dist/bundle.js"'),
		"other.html": script('"./elsewhere/bundle.js"'),
	});
	const page = join(dir, "index.html");
	try {
		// no bundle on disk yet
		await assert.rejects(
			() => checkStamps(buildOpts(dir, { stamp: [page] })),
			/Stamp check failed: bundle not found: .*bundle\.js$/,
		);
		await build(buildOpts(dir, { stamp: [page] }));

		await assert.rejects(
			() => checkStamps(buildOpts(dir)),
			/Stamp check failed: no stamp files given/,
		);
		await assert.rejects(
			() => checkStamps(buildOpts(dir, { stamp: [join(dir, "nope.html")] })),
			/Stamp check failed: Stamp file not found: .*nope\.html$/,
		);
		await assert.rejects(
			() => checkStamps(buildOpts(dir, { stamp: [join(dir, "other.html")] })),
			/Stamp check failed: No reference to the bundle in .*other\.html/,
		);
	} finally {
		await removeProject(dir);
	}
});
