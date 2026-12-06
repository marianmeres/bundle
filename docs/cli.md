# CLI Specification

Normative behaviour of `src/cli.ts` and the build it drives. Entry point:
[AGENTS.md](../AGENTS.md).

## Invocation

```bash
npx @marianmeres/bundle [options]     # npm `bundle` bin -> dist/bin.js
bundle [options]                      # installed as a dependency, from package.json scripts
node src/bin.ts [options]             # this repo, from source
```

`src/bin.ts` calls `main()` unconditionally. `main(argv)` is exported from `src/cli.ts`.

## Flags

Parsed by `node:util` `parseArgs` with `strict: true`, `allowPositionals: false`.

| Flag            | Alias | Type     | Default                   |
| --------------- | ----- | -------- | ------------------------- |
| `--root`        | `-r`  | string   | `src`                     |
| `--entry`       | `-e`  | string   | `mod.ts`                  |
| `--outfile`     | `-f`  | string   | `bundle.js`               |
| `--outdir`      | `-o`  | string   | `./dist`                  |
| `--watch`       | `-w`  | boolean  | `false`                   |
| `--watch-dir`   | `-d`  | string[] | `[]` (repeatable)         |
| `--strict`      | `-s`  | boolean  | `false`                   |
| `--minify`      | `-m`  | boolean  | `false`                   |
| `--hash`        |       | boolean  | `false`                   |
| `--manifest`    |       | string   | `<outfile>.manifest.json` |
| `--stamp`       |       | string[] | `[]` (repeatable)         |
| `--stamp-check` |       | boolean  | `false`                   |
| `--skip-write`  | `-k`  | boolean  | `false`                   |
| `--help`        | `-h`  | boolean  | `false`                   |
| `--esbuild`     | `-b`  | retired  | always an error           |

`--opt=value` and grouped short booleans (`-wm`) work.

## Validation (exit 2, nothing built)

| Condition                                        | Message                                               |
| ------------------------------------------------ | ----------------------------------------------------- |
| Unknown option                                   | `Unknown option '--x'`                                |
| Positional argument                              | `Unexpected argument 'x'`                             |
| `--esbuild` / `-b`                               | `--esbuild was removed: ...`                          |
| `--skip-write` with `--watch`                    | `... cannot be used together`                         |
| `--stamp-check` without `--stamp`                | `--stamp-check needs at least one --stamp <file> ...` |
| `--stamp-check` with `--watch` or `--skip-write` | `... cannot be used together`                         |

`--skip-write` with `--hash`: warning on stderr, hash disabled, exit 0. The same for
`--skip-write` with `--stamp`: warning, nothing stamped, exit 0.

## Streams

- **stdout**: `--help` text, or the bundle with `--skip-write` (`console.log(code)`, one
  trailing newline). Nothing else, ever.
- **stderr**: version banner (first line), progress, warnings, errors, esbuild
  diagnostics, tsc diagnostics (tsc's stdout is redirected to fd 2), watch notices.
- Colors via `util.styleText` against stderr: dropped when stderr is not a TTY or
  `NO_COLOR` is set.

## Exit codes

| Code | Meaning                                                                                                   |
| ---- | --------------------------------------------------------------------------------------------------------- |
| 0    | Success; `--help`; a passed `--stamp-check`                                                               |
| 1    | Build failed: missing entry, type errors, `--strict` setup, bundling, `--stamp`; a failed `--stamp-check` |
| 2    | Invalid arguments (table above)                                                                           |

`main()` sets `process.exitCode`; it never calls `process.exit`, so piped stdout is
flushed.

## Build pipeline (`build()`)

1. Resolve `entry = cwd/root/entry`, `outDir = cwd/outdir`, `outPath = outDir/outfile`.
2. Entry not a regular file → `EntryNotFoundError` (not logged by `build()`; the CLI
   prints `Error: Entry point not found: <path>`).
3. `strict` → `typeCheck()` (below). Failure → `Error("Type checking failed")`.
4. `esbuild.build({ entryPoints: [entry], bundle: true, format: "esm", minify, write:
   false })`; code = `outputFiles[0].text`. Platform/target are esbuild defaults
   (browser, esnext).
5. Unless `skipWrite`: with `stamp`, read every stamp file and work out its stamped text
   (`planStamps()`; a missing file or one without a reference throws here, before any
   write). Then `mkdir -p outDir`, write `outPath`; with `hash`, `emitHashedOutputs()`;
   last, write each stamp file whose text changed.
6. Any error in 3–5: logged as `[HH:MM:SS] Build failed: <message>`, rethrown.

## `--strict`

- Config: nearest `tsconfig.json` walking up from the entry's directory. None → error.
- TypeScript: `typescript/package.json` resolved with `createRequire` from the config's
  directory; `bin.tsc` is run as `process.execPath <tsc> -p <temp config>`. Not
  resolvable → error. This package never supplies TypeScript (optional peer dependency).
- Temp config `.tsconfig.bundle-check-<pid>-<n>.json`, written next to the real config:
  `{ extends: "./tsconfig.json", compilerOptions: { noEmit: true, emitDeclarationOnly:
  false, incremental: false, composite: false }, files: [entry], include: [] }`.
  `include: []` stops the base config's `include` from being inherited.
- Cleanup: `finally`, plus SIGINT / SIGTERM / SIGHUP handlers for the duration of the
  check, which remove the file and re-raise the signal when no other listener exists.
- Pass = tsc exit code 0.

## `--watch`

- Initial `build()` runs first; if it fails the CLI exits 1 without watching.
- `fs.watch(dir, { recursive: true })` on `root` and each `--watch-dir`; a missing one is
  an error (exit 1).
- Trigger: changed path ends in `.ts`, `.tsx`, `.js`, `.jsx`, is not under `outDir` and
  is not a `--stamp` file. A `null` filename (platform-dependent) triggers.
- 100 ms debounce; serialized rebuilds; changes during a rebuild queue exactly one more.
- A failed rebuild is logged and watching continues; a missing entry is logged as
  `Error: Entry point not found: ...`.
- After every rebuild: `Watching for changes...` on stderr. Runs until killed.

## `--hash`

- Hash: SHA-256 of the final code (post-minify), first 8 lowercase hex chars.
- Writes `outDir/<name>.<hash><ext>` and the manifest `{ "<outfile>": "<hashed>" }`
  (2-space JSON + newline). The stable `outfile` is written too.
- Ledger: the previous manifest's entry is deleted when it differs from the new name and
  matches `^<name>\.[0-9a-f]{8}<ext>$`. Missing or malformed manifest = no previous build.

## `--stamp`

Implemented in `src/stamp.ts`. Each `--stamp <file>` (resolved against cwd, duplicates
dropped) is a text file that loads the bundle. After a build every reference to the
bundle in it carries `?v=<hash>`.

- Hash: `computeContentHash(code)`, the `--hash` hash. Independent of `--hash`; with
  both, the stamp equals the hash in the hashed file name.
- Reference: a string in `"` or `'` (the same quote on both ends) holding `P`, `./P`, or
  either followed by `?v=` and zero or more lowercase hex chars, where `P` is the path
  from the stamp file's directory to `outPath` with `/` separators (`dist/bundle.js`,
  `bundle.js`, `../dist/bundle.js`). Nothing else may sit inside the quotes. The match is
  textual: tags and attributes are not parsed, so `<script src>`, `<link href>`, an
  inline `import` and an import map all match, and so does a quoted mention in displayed
  text.
- Rewrite: every reference becomes `<quote><path as written>?v=<hash><quote>`. The rest
  of the file is untouched.
- A stamp file that does not exist (`Stamp file not found: <path>`) or holds no reference
  (`No reference to the bundle in <path>: looked for a quoted "<P>" ...`) fails the
  build, exit 1. Every stamp file is read before the bundle is written, so a failed
  build writes nothing: not the bundle, not the hashed copy, not another stamp file.
- A file whose text does not change is not written (its mtime stays).
- Log: `  ✓ <file> ?v=<hash>` per file, with ` (unchanged)` when it was not written.
- `--watch`: every rebuild restamps. Stamp files never trigger a rebuild.
- Not matched, by design: an absolute URL path, another query string or a fragment, an
  unquoted attribute value, a backtick string. `<base href>` is not taken into account.
- Unsupported: a stamp file that is an input of the bundle (the hash would depend on the
  stamp it holds).

## `--stamp-check`

The one mode that builds nothing (`checkStamps()`). Needs `--stamp`; rejects `--watch`
and `--skip-write` (exit 2). Reads only `--outdir`, `--outfile` and `--stamp`; the other
build flags are accepted and ignored, so the check is the build command plus this flag.

1. Read `outPath` from disk and hash its bytes (same scheme). Missing →
   `Stamp check failed: bundle not found: <path>`, exit 1.
2. Per stamp file: locate the references as `--stamp` does. In step = at least one
   reference, and every one at `?v=<hash>`. Log `  ✓ <file>` or `  ✗ <problem>`, the
   problem being `Stamp file not found: ...`, `No reference to the bundle in ...`, or
   `Stamp out of date in <path>: found <references as written>, expected ?v=<hash>`.
3. Any problem → `Stamp check failed: <n> of <m> stamped file(s) out of step`, exit 1.
   Otherwise exit 0. Every file is checked before exiting; nothing is written.

It compares the page with the bundle on disk. Whether that bundle is current with its
sources is outside its scope.
