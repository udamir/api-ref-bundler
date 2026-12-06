# api-ref-bundler
<img alt="npm" src="https://img.shields.io/npm/v/api-ref-bundler"> <img alt="npm" src="https://img.shields.io/npm/dm/api-ref-bundler?label=npm"> ![GitHub Workflow Status (with event)](https://img.shields.io/github/actions/workflow/status/udamir/api-ref-bundler/node.js.yml) <img alt="npm type definitions" src="https://img.shields.io/npm/types/api-ref-bundler"> <img alt="GitHub" src="https://img.shields.io/github/license/udamir/api-ref-bundler">

This package provides utils to resolve all external/internal references in Json based API document and bundle/dereference into single document

## Works perfectly with API specifications

- [JsonSchema](https://json-schema.org/draft/2020-12/json-schema-core.html)
- [Swagger 2.x](https://github.com/swagger-api/swagger-spec/blob/master/versions/2.0.md)
- [OpenApi 3.x](https://github.com/OAI/OpenAPI-Specification/blob/main/versions/3.0.3.md)
- [AsyncApi 2.x](https://www.asyncapi.com/docs/specifications/v2.4.0)
- [AsyncApi 3.x](https://www.asyncapi.com/docs/reference/specification/v3.0.0)

## Features
- bundle all external refs in single document
- converts external references into internal, strictly RFC 6901-resolvable pointers (deterministic layout)
- support full and partial dereference
- support external '.md' references
- support for all kinds of circularity, with a choice of how cycles are emitted and a hook to decide per cycle
- reference graph shared between `bundle` and `dereference` (`createBundler`), synchronous variants over pre-loaded documents
- typed errors (`onError` detail, `RefResolveError`), source map of hoisted definitions
- no concept of resolvers - you are in charge of the whole reading & path parsing process
- no parser included - bring your own!
- Typescript syntax support out of the box
- no depth limits: `$ref` chains, nesting and sibling content of any depth resolve without recursion (tested to 1 000 000 levels)
- No dependencies (apart from `json-crawl`), can be used in nodejs or browser

## Installation
```SH
npm install api-ref-bundler --save
```

## Usage

### Nodejs
```ts
import { promises as fs } from 'fs'
import { bundle, dereference } from 'api-ref-bundler'

const resolver = async (sourcePath) => {
  const data = await fs.readFile(path.join(__dirname, "./", sourcePath), "utf8")
  return sourcePath.slice(-3) === ".md" ? data : JSON.parse(data)      
}

// bundle (convert all external refs to internal)
bundle("schema.json", resolver, { ignoreSibling: true }).then(schema => {
  console.log(schema)
}).catch(errors => {
  console.log(errors)
})

const onErrorHook = (msg: string) => {
  throw new Error(msg)
}

// full dereference (remove all refs)
dereference("schema.json", resolver, { hooks: { onError: onErrorHook }}).then(schema => {
  console.log(schema)
}).catch(errors => {
  console.log(errors)
})

// partial dereference (remove all refs in path '/properties/foo')
dereference("schema.json#/properties/foo", resolver).then(foo => {
  console.log(foo)
}).catch(errors => {
  console.log(errors)
})

```

#### Bundle options
```ts
interface BundleOptions {
  ignoreSibling?: boolean           // ignore $ref sibling content (same as siblingStrategy: "ignore")
  siblingStrategy?: "merge" | "allOf" | "override" | "ignore" // how $ref siblings are combined (default "merge")
  parallelCrawl?: boolean           // load the documents discovered in one wave concurrently
  rules?: RefMapRules               // custom reference rules (where refs are allowed, where definitions go)
  definitions?: {
    container?: `/${string}`        // force the definition container, e.g. "/$defs"
    naming?: (target: { document: string, tokens: string[], node: unknown }) => string // base name of a hoisted definition
  }
  hooks?: {
    onError?: (message: string, ctx: BundleContext, detail?: RefErrorDetail) => void // error hook
    onRef?: (ref: string, ctx: BundleContext) => void       // ref hook
    onCrawl?: (value: any, ctx: BundleContext) => void      // node crawl hook
    onExit?: (value: any, ctx: BundleContext) => void       // node crawl exit hook
  }
}
```

#### Dereference options
```ts
interface DereferenceOptions {
  ignoreSibling?: boolean           // ignore $ref sibling content (same as siblingStrategy: "ignore")
  siblingStrategy?: "merge" | "allOf" | "override" | "ignore" // how $ref siblings are combined (default "merge")
  fullCrawl?: boolean               // hooks revisit shared (memoised) subtrees
  cycles?: "pointer" | "js" | "cut" // how a cycle is emitted (default "pointer"), see Cycles
  enableCircular?: boolean          // same as cycles: "js"
  literals?: boolean                // false: $ref is resolved inside literal values too (default true), see Literal values
  failedTargets?: "keep" | "raw"    // cycles: "cut" only; "raw" keeps a failed $ref as data, see Cut mode
  rules?: RefMapRules               // custom reference rules
  parallelCrawl?: boolean           // load the documents discovered in one wave concurrently
  hooks?: {
    onError?: (message: string, ctx: DereferenceContext, detail?: RefErrorDetail) => void // error hook
    onRef?: (ref: string, ctx: DereferenceContext) => void        // ref hook
    onCrawl?: (value: any, ctx: DereferenceContext) => void       // node crawl hook
    onExit?: (value: any, ctx: DereferenceContext) => void        // node crawl exit hook
    onCycle?: (ref: string, ctx: DereferenceContext, info: CycleInfo) => CycleDecision | void // called once per cycle, see Cycles
  }
}
```

An unknown `cycles` or `failedTargets` value, or `cycles: "cut"` together with `enableCircular: true`, throws a `TypeError`.

#### Cycles

A reference whose substitution would never end is a cycle. `cycles` chooses what is emitted there:

| `cycles` | Emitted at a cycle |
|---|---|
| `"pointer"` (default) | `{ $ref: "#/<output pointer>" }` to the copy being built higher up in the output |
| `"js"` (`enableCircular: true`) | the copy itself, so the output contains JavaScript object cycles |
| `"cut"` | the reference as written, and every target is one shared output object |

In `"pointer"` and `"js"` mode a cycle is a target that is already being copied on the current path, so a group of schemas that reference each other is expanded again inside each of its members. On large specifications with many such groups the output tree becomes very large when it is walked (the Stripe API description: more than 50 million paths). `"cut"` keeps every reference that lies on a cycle, in both directions, and resolves each target once, so the output stays about the size of the input (Stripe: 2.5 million paths). In `"cut"` mode, a reference to the site itself or to one of its ancestors (including `#`) is kept too, and an external reference into a document that is already being resolved is kept with its `$ref` string as written in its own document.

`hooks.onCycle(ref, ctx, info)` is called once per cycle in every mode. Crawling never continues below a cycle, whatever the hook returns. `info` is `{ kind, ref, site, target, pointer? }`: `kind` is `"path"` in `"pointer"` and `"js"` mode, and `"stem"` (the site lies inside a definition its target reaches), `"ancestor"` or `"document"` in `"cut"` mode; `info.ref` is the reference as written and `info.site.node` the input `$ref` node. The first argument `ref` is the output pointer of the copy in progress for kind `"path"` and the reference as written otherwise. The return value replaces the mode's default at that site:

| Return | Emitted |
|---|---|
| nothing / `undefined` | the mode's default |
| `"keep"` | the `$ref` node as written, siblings included |
| `"pointer"` | `{ $ref: "#/<output pointer>" }` (in `"cut"` mode the same as `"keep"`) |
| `"link"` | the target's output object, which makes a JavaScript cycle |
| `{ value }` | `value` as is; it is not crawled, so a `$ref` inside it stays and no hook is called for it |

A hook that throws aborts the call: `dereference` rejects and `dereferenceSync` throws with that error, which is a way to forbid recursive schemas. A pure `$ref` → `$ref` loop with no content and a reference that cannot be resolved are errors, reported through `onError`, not cycles.

#### Cut mode

```ts
const resolved = await dereference("openapi.yaml", resolver, {
  cycles: "cut",
  literals: false,
  siblingStrategy: "ignore",
  failedTargets: "raw",
})

// with a shared graph, pass literals to createBundler: it changes the graph
const bundler = await createBundler("openapi.yaml", resolver, { cycles: "cut", literals: false })
const same = bundler.dereference()
```

- `failedTargets: "raw"`: when a referenced document cannot be loaded or a pointer is missing, the failing `{ $ref, ...siblings }` node stays in the output as data and is reported once through `onError`. A local pointer through that node resolves to its own members (`#/components/x/list` when `x` is `{ $ref: "./missing.yaml", list: [1] }`), and a reference to the node itself resolves to the node without a second report. With the default `"keep"`, every reference that depends on a failed target is kept as written and reported.
- The content of a `$ref` node is not crawled: references among its siblings are not resolved, and a pointer through a `$ref` node returns the raw member.
- The output shares objects with the input: a reference kept on a cycle is the input `$ref` node itself, and a subtree that contains no reference is returned as the input object. Do not change the output in place if the input must stay unchanged; the identity lets you tell kept references apart from resolved content (`onCycle` reports them too).
- A pure `$ref` → `$ref` loop is kept as written and reported as `cycle-without-content`, as in the other modes.

#### Sibling strategies

Content written next to a `$ref` is combined with the referenced value according to `siblingStrategy`:

| Strategy | `dereference` | `bundle` |
|---|---|---|
| `"merge"` (default) | `mergeValues(target, siblings)` — siblings override scalars, arrays are concatenated (0.5.x behaviour) | `{ $ref: "#/...", ...siblings }` |
| `"allOf"` | `{ allOf: [target, siblings] }` — the conjunction JSON Schema 2019-09+ / OpenAPI 3.1 define | `{ allOf: [{ $ref: "#/..." }, siblings] }` |
| `"override"` | only `description` and `summary` are taken from the siblings (OpenAPI 3.0 Reference Object) | `{ $ref: "#/...", description?, summary? }` |
| `"ignore"` | siblings are dropped (`ignoreSibling: true`) | `{ $ref: "#/..." }` |

#### Definitions placement

External targets referenced from a location that allows a reference are hoisted into the container the rules define for that location (`#/components/schemas`, `#/definitions`, …). For plain JSON Schema documents the container is `#/definitions`, or `#/$defs` when the document declares `$schema` draft 2019-09/2020-12 or already has `$defs`; `definitions.container` forces either. Names are taken from `$id` → `id` → file name (or the last pointer segment for `file#/pointer` targets) and de-duplicated with a counter (`Pet`, `Pet1`, …); a root definition that is a pure alias of the external reference (`definitions: { Pet: { $ref: "pet.json" } }`) is reused as the slot. The layout depends only on the documents, not on crawl order; a hoisted document keeps its own `definitions`/`$defs`, and pointers into it are rewritten through its slot (`#/definitions/lib/definitions/Inner`); its `$id` (draft-04 `id`) is dropped, since those pointers resolve against the bundle root. Emitted pointers are strictly RFC 6901-resolvable: they never walk through an intermediate `$ref` and are uniformly percent-encoded.

#### Errors

A base document that cannot be loaded, or an entry pointer that does not exist, rejects the returned promise with a `RefResolveError` (`error.detail: { type, ref, document, tokens }`). Any other unresolvable reference is reported through `hooks.onError(message, ctx, detail)` with `detail.type` one of `"missing"`, `"error"` (the resolver threw), `"invalid-pointer"` or `"cycle-without-content"` (a pure `$ref` → `$ref` loop); the original reference is kept in the output (as written in the entry document; a reference from another file is re-spelled relative to the entry document). `null`, `0`, `""` and `false` are valid targets.

#### Literal values

In OpenAPI, Swagger, AsyncAPI and JSON Schema documents, values that are data rather than document parts are copied as they are, even when they contain a `$ref` member: JSON Schema `const` and `enum`, OpenAPI Example Object `value` and `dataValue`, Link `parameters` and `requestBody`, OAuth flow `scopes` and AsyncAPI message `examples`. Such a `$ref` is not loaded and not reported. Annotations (`example`, `examples`, `default`) are resolved like any other location. Custom rules mark a location the same way with `{ literal: true }`; documents of an unknown type have no literal locations. `literals: false` (in `dereference`, `dereferenceSync` and `createBundler`) turns every literal location off and keeps the rest of the rules: such a `$ref` is then loaded, resolved and reported like any other.

### Shared graph and synchronous variants

```ts
import { createBundler, bundleSync, dereferenceSync } from 'api-ref-bundler'

// load every document once, then emit both outputs from the same reference graph
const bundler = await createBundler("schema.json", resolver, { siblingStrategy: "allOf" })
const bundled = bundler.bundle()                 // same as bundle("schema.json", resolver, options)
const dereferenced = bundler.dereference()       // same as dereference("schema.json", resolver, options)
bundler.errors                                   // typed errors collected while building the graph
bundler.sourceMap.get("#/definitions/Pet")       // { document: "schemas/pet.json", tokens: [] }
bundler.graph                                    // documents, reference sites and targets

// synchronous: every document is already in memory, keyed by its (normalised) path or URL
const documents = new Map([["schema.json", schema], ["schemas/pet.json", pet]])
const bundledSync = bundleSync("schema.json", documents)
const dereferencedSync = dereferenceSync("schema.json#/properties/pet", documents)
```

### Browsers

A browser version of `api-ref-bundler` is also available via CDN:
```html
<script src="https://cdn.jsdelivr.net/npm/api-ref-bundler@latest"></script>
```

Reference `api-ref-bundler` in your HTML and use the global variable `ApiRefBundler`.
```HTML
<script>
  const resolver = async (sourcePath) => {
    const data = await fetch(sourcePath)
    return sourcePath.slice(-3) === ".md" ? data.text() : data.json()
  }

  ApiRefBundler.bundle("http://example.com/schema", resolver).then(schema => {
    console.log(schema)
  }).catch(errors => {
    console.log(errors)
  })  
</script>
```

## Migrating to 1.0.0

The public API is unchanged and additive; the output contract changed in the following ways (see `CHANGELOG.md`):

- the bundle layout is deterministic (sorted discovery order) and no longer depends on crawl order;
- emitted pointers are strictly RFC 6901-resolvable and uniformly encoded (`#/definitions/required%20string`), alias chains are collapsed instead of walking through a `$ref`;
- a hoisted document keeps its `definitions`/`$defs`, pointers into them go through the slot (`#/definitions/lib/definitions/X`) instead of being hoisted a second time under a renamed key;
- JSON Schema 2019-09/2020-12 documents receive their definitions in `#/$defs`;
- a failing base document rejects the promise (`RefResolveError`) instead of resolving to `undefined` / `{}`; falsy targets resolve; primitives and arrays are bundled as what they are;
- `enableCircular` leaves no `Symbol` marker on the output; a pure `$ref` loop is reported (`cycle-without-content`) instead of becoming a self-pointing `$ref`;
- `#/` addresses the member named `""`, percent-decoding happens before `~1`/`~0` unescaping, array indexes must match `0 | [1-9][0-9]*`;
- `bundle` reports unresolvable references of the entry document through `onError` (0.5.x left them silent); a kept unresolvable reference is written as authored, or relative to the entry document when it comes from another file;
- `$ref` members inside literal values (`enum`, `const`, Example `value`/`dataValue`, Link `parameters`/`requestBody`, OAuth `scopes`, AsyncAPI message `examples`) are kept as data;
- content hoisted from another document drops its `$id` (draft-04 `id`);
- `parallelCrawl` now loads documents concurrently.

## Performance

Minimum time in ms, lower is better. Every library resolves the same documents from memory, and every output is checked before it is timed (no external reference left after a bundle, no `$ref` left after a dereference).

| task | api-ref-bundler | api-ref-bundler 0.5.1 | json-schema-ref-parser | @redocly/openapi-core | @stoplight/json-ref-resolver | @scalar/openapi-parser |
|---|---|---|---|---|---|---|
| bundle a 5.1 MB OpenAPI document (9 600 `$ref`s) | 231 | 2 320 | 1 240 | 417 | (no bundling) | 367 |
| dereference it | 227 | 2 130 | 640 | 438 | 1 220 | 798 |
| bundle a spec of 303 files | 13 | 80 | 64 | 17 | (no bundling) | 35 |
| dereference it | 7.9 | 59 | 36 | 21 | 367 | 61 |
| dereference 1 000 mutually recursive schemas (`enableCircular`) | 17 | 3 330 | fails (depth limit) | fails (stack overflow) | leaves the `$ref`s | 59 |

- api-ref-bundler is the fastest of the libraries measured in every task: 1.3–3.6× faster than the next one, and 5–36× faster than 0.5.1 (200× on the cyclic document).
- It does not change the documents it is given; json-schema-ref-parser, @redocly/openapi-core and @scalar/openapi-parser do, so their timings exclude the copy a caller needs to keep the originals.
- Bundles differ in layout: api-ref-bundler and Redocly collect external definitions in `components`, json-schema-ref-parser inlines them at their first reference, Scalar collects them under `x-ext`.

Full tables, more fixtures and the method: [bench/README.md](bench/README.md).

### Compared with 1.1.0

Minimum time in ms of the same call on the same parsed documents, each version in its own fresh processes (Node 26, Apple M5 Pro); the corpus is 79 OpenAPI and AsyncAPI descriptions plus the Stripe, Box and Twilio descriptions split into 747, 180 and 153 files. Outputs are identical.

| task | 1.1.0 | 1.2.0 | change |
|---|---|---|---|
| bundle the corpus | 528 | 437 | −17% |
| dereference the corpus | 460 | 378 | −18% |
| dereference the corpus, `cycles: "cut"` (without the Stripe split, see below) | 402 | 267 | −34% |
| bundle the 11.6 MB GitHub description | 68 | 58 | −15% |
| dereference it, `cycles: "cut"` | 56 | 40 | −30% |
| dereference the 7.7 MB EC2 description, `cycles: "cut"` | 102 | 72 | −30% |
| bundle the Stripe split (747 files) | 29 | 26 | −12% |

Memory allocated per pass over the corpus: bundle 1 065 → 617 MB, dereference 1 306 → 806 MB, cut mode 852 → 461 MB.

### No depth limits

Nothing recurses along `$ref` chains, nesting or `$ref` siblings, so the depth of a document is limited by memory only. Time is linear in the size of the input and the output:

| input | 10 000 | 100 000 | 1 000 000 | 1.1.0 |
|---|---|---|---|---|
| chain of references between definitions, `bundle` | 37 ms | 0.39 s | 5.6 s | stack overflow from 2 300 |
| the same chain, `dereference` `cycles: "cut"` | 62 ms | 0.71 s | 8.9 s | stack overflow from 1 050 |
| chain through as many documents, `bundle` | 23 ms | 0.30 s | 3.4 s | stack overflow from 6 200 |
| nesting with a reference at the bottom, `bundle` | 17 ms | 0.13 s | 1.3 s | 47 s at 100 000 (quadratic) |
| nesting, `dereference` `cycles: "cut"` | 31 ms | 0.23 s | 3.0 s | stack overflow from 1 500 |
| lattice: level i refers to level i+1 twice (2^n paths), `cycles: "cut"` | 0.11 s | 1.2 s | 20 s | stack overflow from 620 levels |

Two shapes are quadratic because their result is: a reference with siblings nested in siblings at every level (each reference site carries its path, so the reference graph holds n²/2 path segments) and a pure `$ref` loop of n aliases without content (each of the n errors lists the n members of the loop). Cut mode across files keeps one output per document stack, as Spectral's resolver does: on documents whose files refer to each other in many ways (the Stripe split) the number of stacks explodes, in 1.1.0 (out of memory) as in 1.2.0.

## Contributing
When contributing, keep in mind that it is an objective of `api-ref-bundler` to have no package dependencies. This may change in the future, but for now, no-dependencies.

Please run the checks and unit tests before submitting your PR: `pnpm lint && pnpm typecheck && pnpm test`. Hopefully your PR includes additional unit tests to illustrate your change/modification!

## License

MIT
