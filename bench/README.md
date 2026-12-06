# api-ref-bundler benchmark

api-ref-bundler 1.2.0 (this repository) compared with its releases api-ref-bundler 1.1.0 and api-ref-bundler 0.5.1 and with popular libraries that bundle or dereference `$ref` documents. Everything below is produced by the scripts in this directory.

## Run it

```sh
pnpm install --ignore-workspace
pnpm run all        # builds the library (pnpm build in the repository root), generates the fixtures, runs every cell and rewrites this file
BENCH_MAX_LOAD=2 pnpm run bench   # runs the cells again; before each one waits until the 1-minute load average is at most 2
```

## Environment

| item | value |
|---|---|
| Node | v26.13.1 |
| CPU | Apple M5 Pro, 15 logical cores, 24 GB RAM |
| OS | Darwin 25.3.0 (darwin arm64) |
| Date | 2026-12-06T10:47:09.802Z |
| Load average (1 min) at the start of the cells | 2.66–2.97 |

| library | version |
|---|---|
| api-ref-bundler 1.2.0 (this repository) | `dist/index.mjs` built by `vp pack` |
| api-ref-bundler 1.1.0 | npm release |
| api-ref-bundler 0.5.1 | npm release |
| @apidevtools/json-schema-ref-parser | 16.0.8 |
| @redocly/openapi-core | 2.82.0 |
| @stoplight/json-ref-resolver | 3.1.6 |
| @scalar/json-magic | 0.21.0 |
| @scalar/openapi-parser | 0.29.25 |

## Method

Fixtures are OpenAPI 3 documents generated deterministically by `fixtures/generate.mjs`: `openapi` is the Swagger petstore replicated into a 5.1 MB document with internal `$ref`s only; `multi-file` is a spec of 303 files (200 paths, 300 schema files, parameters and shared definitions) with relative references between files, acyclic; `shared-definitions` has 2 000 references into one file of 1 000 definitions; `cyclic` has 1 000 mutually recursive schemas. Every library resolves the files from memory through its own resolver or loader API, so no file I/O and no parsing is measured. Every cell (one library on one fixture) runs in its own fresh Node process that loads only that fixture. Before it is timed, every output is checked: a bundle must contain no external reference and every internal reference must resolve; a dereferenced document must contain no `$ref`; a dereferenced cyclic document must contain no `$ref` and must be circular. Then every cell is warmed up for 20 iterations and timed for 7 runs; tables show the median and the minimum. Cells marked † took more than 0.5 s per iteration and ran with a shortened warm-up. Libraries that change the documents they are given get a fresh copy for every run, made outside the timing (api-ref-bundler and @stoplight/json-ref-resolver leave their input unchanged). Bundles differ in layout between libraries; only what a bundle must guarantee is checked, not its shape. @stoplight/json-ref-resolver only dereferences, so it appears in the dereference tables only. Every cell starts in a fresh process, as a one-off run such as a CLI call does: on the cyclic fixture, libraries that recurse through the document overflow the stack there, although in a process where their code is already optimized (smaller stack frames) the same call can finish.

## Results

### Bundle

median / min ms (lower is better)

| fixture | api-ref-bundler 1.2.0 (this repository) | api-ref-bundler 1.1.0 | api-ref-bundler 0.5.1 | json-schema-ref-parser [1] | @redocly/openapi-core [2] | @scalar/openapi-parser [3] |
|---|---|---|---|---|---|---|
| openapi (1 file, 9,600 $refs) | 64.6 / 62.5 | 83.3 / 77.0 | 648.9 / 646.5 † | 544.4 / 521.0 | 166.8 / 165.2 | 190.7 / 184.2 |
| multi-file (303 files, 1,492 $refs) | 3.5 / 3.4 | 3.9 / 3.8 | 23.5 / 23.3 | 18.7 / 18.1 | 5.9 / 5.4 | 11.2 / 10.9 |
| shared-definitions (2 files, 2,800 $refs) | 9.1 / 8.3 | 10.4 / 10.1 | 515.9 / 496.1 | 39.0 / 38.6 | 15.1 / 13.2 | 14.4 / 14.3 |
| cyclic (1 file, 3,000 $refs) | 6.1 / 4.8 | 6.3 / 5.4 | 30.9 / 28.1 | — [4] | — [5] | 10.2 / 10.0 |

[1] json-schema-ref-parser: inlines external files at their first reference instead of collecting them in components; changes the documents it is given: every run gets a fresh copy of the files, made outside the timing  
[2] @redocly/openapi-core: changes the documents it is given: every run gets a fresh copy of the files, made outside the timing  
[3] @scalar/openapi-parser: @scalar/json-magic bundle: external files are collected under x-ext; changes the documents it is given: every run gets a fresh copy of the files, made outside the timing  
[4] json-schema-ref-parser on cyclic: RangeError: Maximum call stack size exceeded  
[5] @redocly/openapi-core on cyclic: RangeError: Maximum call stack size exceeded

### Dereference

median / min ms (lower is better)

| fixture | api-ref-bundler 1.2.0 (this repository) | api-ref-bundler 1.1.0 | api-ref-bundler 0.5.1 | json-schema-ref-parser [1] | @redocly/openapi-core [2] | @stoplight/json-ref-resolver | @scalar/openapi-parser [3] |
|---|---|---|---|---|---|---|---|
| openapi (1 file, 9,600 $refs) | 68.6 / 66.7 | 82.9 / 82.1 | 672.9 / 654.1 † | 212.1 / 207.7 | 153.5 / 151.8 | 378.5 / 357.6 | 334.6 / 298.0 |
| multi-file (303 files, 1,492 $refs) | 3.1 / 2.6 | 4.0 / 2.9 | 19.8 / 18.4 | 9.9 / 9.4 | 6.6 / 5.6 | 120.1 / 116.6 | 15.6 / 15.3 |
| shared-definitions (2 files, 2,800 $refs) | 6.4 / 5.3 | 6.9 / 6.0 | 32.1 / 31.9 | 19.7 / 18.5 | 18.3 / 15.6 | 2.30 s / 1.91 s † | 25.8 / 25.5 |

[1] json-schema-ref-parser: changes the documents it is given: every run gets a fresh copy of the files, made outside the timing  
[2] @redocly/openapi-core: changes the documents it is given: every run gets a fresh copy of the files, made outside the timing  
[3] @scalar/openapi-parser: bundled with @scalar/json-magic, then dereferenced with @scalar/openapi-parser; changes the documents it is given: every run gets a fresh copy of the files, made outside the timing

### Dereference with circular references

median / min ms (lower is better)

| fixture | api-ref-bundler 1.2.0 (this repository) | api-ref-bundler 1.1.0 | api-ref-bundler 0.5.1 | json-schema-ref-parser [1] | @redocly/openapi-core [2] | @stoplight/json-ref-resolver | @scalar/openapi-parser [3] |
|---|---|---|---|---|---|---|---|
| cyclic (1 file, 3,000 $refs) | 6.4 / 4.8 | 6.7 / 6.0 | 916.5 / 913.3 † | — [4] | — [5] | — [6] | 19.5 / 18.4 |

[1] json-schema-ref-parser: changes the documents it is given: every run gets a fresh copy of the files, made outside the timing  
[2] @redocly/openapi-core: changes the documents it is given: every run gets a fresh copy of the files, made outside the timing  
[3] @scalar/openapi-parser: changes the documents it is given: every run gets a fresh copy of the files, made outside the timing  
[4] json-schema-ref-parser on cyclic: RangeError: Maximum dereference depth (500) exceeded at #/components/schemas/C0/properties/a/properties/a/properties/a/properties/a/properties/a/properties/a…  
[5] @redocly/openapi-core on cyclic: RangeError: Maximum call stack size exceeded  
[6] @stoplight/json-ref-resolver on cyclic: Error: dereference left 3000 references
