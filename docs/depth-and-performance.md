# No depth limits, linear resolution: analysis of 1.1.0 and the 1.2.0 design

This note records why 1.1.0 overflowed the call stack or slowed down super-linearly on some inputs, what 1.2.0 changes, and how the change was checked: a differential run against the published 1.1.0, depth and scale fuzzing, and benchmarks. All measurements: Node 26.13, Apple M5 Pro (shared with other work, so timings carry a few percent of noise), fresh processes. The harness (differential oracle, generator, fuzz shapes, benchmark cases) lives outside the repository; the generator, the serializer and the option matrix are copied into `test/differential/`, which replays 108 generated documents against the digests of 1.1.0 on every test run.

## 1. Recursion points in 1.1.0

| # | where | what recursed | depth at which it overflowed |
|---|---|---|---|
| R1 | `graph.ts` `walk` ↔ `resolveRef` | a pointer walk calls `resolveRef` for every `$ref` node it crosses, which calls `walk` again: one pair of frames per hop of a `$ref` chain or of a pointer through references | about 2 300 hops (a chain of definitions); 6 200 documents in a chain across files |
| R2 | `emit-cut.ts` `build` → `resolveRef` → `resolveRefInner` → `atPointer` → `build` | the whole cut-mode emitter: one `build` frame per level of nesting and four or five frames per reference hop | 1 050 hops of a chain, 1 500 levels of nesting, 620 levels of a reference lattice |
| R3 | `emit-bundle.ts` / `emit-dereference.ts` exit hooks → `cloneTree` | the siblings of a `$ref` were cloned by a nested `cloneTree` (a nested json-crawl run) from the exit hook of the site; siblings that hold a `$ref` with siblings nest one crawl per level | 740 levels of `$ref` siblings nested in siblings (pointer and js modes) |
| R4 | `utils.ts` `mergeValues` | recursive deep merge of sibling content into the target output | 4 100 levels of sibling content merged into a target (and any JS-cyclic merge in js mode) |
| R5 | `emit-dereference.ts` `JSON.stringify(combinedHere)` | memo signature of the siblings; V8's `JSON.stringify` is iterative for plain objects but recursive once a value has `toJSON` (YAML dates) | only for values with `toJSON` (YAML dates) nested a few thousand levels |
| R6 | `resolver.ts` `RefResolver.resolveTokens` | async recursion per `$ref` crossed by a pointer (public utility) | a pointer that meets a reference at every level, a few thousand levels |
| R7 | `utils.ts` `setValueByPath` | recursion per path segment (definition slots) | short paths in practice |

The tree traversal itself (json-crawl) was already iterative, so a deep document without references never overflowed; the overflows came from references, siblings and the cut emitter.

## 2. Super-linear costs in 1.1.0

| # | where | cost | shape that exposes it |
|---|---|---|---|
| S1 | every site resolved its whole `$ref` chain again (`resolveSite` with a fresh guard, no memo) | n sites × chain length | a chain of n aliases: n²/2 hops |
| S2 | a site waiting for a document was resolved from scratch after every load wave | n waves × chain length | a chain through n documents loaded one per wave |
| S3 | `walk` built `location = [...location, token]` per token | L² per pointer | long pointers |
| S4 | cut mode re-resolved every occurrence of a reference (no memo for `$ref` nodes) | n × chain length | a chain of definitions (`definitions.a_i → a_{i+1}`) |
| S5 | cut mode document stacks were arrays copied per context and joined into a string key per lookup | Σ stack length² | a chain through n documents |
| S6 | `StemGraph.addSite`/`isCircular` built prefix keys by string concatenation and hashed each in a `Map` | L² per site | sites deep in a document |
| S7 | planner `ancestorOf` / `locateRef` called `toKey(document, tokens.slice(0, k))` for every prefix | L² per lookup | deep pointers, many sites |
| S8 | `compareSlots` built both pointers on every comparison | n log n × L | many hoisted definitions |
| S9 | cut mode `parseRef` and `rawAt` (two walks from the document root) per reference occurrence | per occurrence | every document |
| S10 | per node: a `WalkNode` wrapper per crawled node (graph), two `Loc`/`Out` objects per child in cut mode, an exit closure per node | allocation | every document |

## 3. Design of 1.2.0

- **Resolution on an explicit stack (R1, S1–S3).** A pointer walk is a frame; meeting a `$ref` node pushes the frame of its resolution instead of calling it. A reference whose resolution met no guard hit anywhere below it is memoised by key. Such a result equals the result of a fresh resolution (with fewer keys in the guard every check fails as well), and every key on the stack is one without a memoised result, so a memoised result is valid under any guard the graph builds; callers that pass their own non-empty guard do not use the memo. Merged (non-canonical) results are new objects per resolution and are not memoised; memoised results are handed out as copies (location array, error detail), and an error raised by the walk of the reference itself is re-spelled as the reference that reaches it wrote it, so the graph is identical to 1.1.0's, object identity included. A site whose resolution waits for a document keeps its stack and resumes after the load (unless a key on that stack was memoised meanwhile).
- **One clone engine with sub-clones (R3).** `cloneTree` is an explicit stack (containers, clone roots, hook steps, exit steps). A hook or an exit may be a generator that yields sub-clone requests (the siblings of each layer of an alias chain) and receives their output; the sub-clone runs on the same stack with paths continuing the outer node's path. Children are visited exactly as json-crawl visits them (own keys when the container is entered, values read when visited, holes skipped and kept).
- **Cut mode as a frame machine (R2, S4–S6, S9).** Containers, reference resolutions and sibling emission are frames; the order of every side effect (memo entries, the in-progress sets, reported errors, `onCycle` calls, graph sites created for unknown references) is the one of 1.1.0's recursion. A reference reached through a target pointer is memoised per context when its resolution saw no state-dependent event (a cycle decision, a pure loop, a reference unknown to the graph) and its value is not a new object (no siblings on the chain); it is reused while the raw value at the end of its chain is not being built and no siblings or links are being emitted, the only states in which resolving it again could give another result. Document stacks are interned in a trie with jump pointers (membership in O(log n)); the stem graph interns pointer prefixes in a trie; parsed references and raw lookups are memoised.
- **Planner indexes (S7, S8).** Canonical targets are indexed per document in a pointer trie kept in step with the graph's target map; slot pointers and container tokens are built once.
- **Iterative utilities (R4–R7).** `mergeValues` is iterative and merges a pair met again inside its own merge into the result being built (1.1.0 overflowed the stack on such JS-cyclic merges); the dereference signature calls `JSON.stringify` and falls back to an iterative equivalent on `RangeError`; `RefResolver` pointer walks and `setValueByPath` are loops.
- **json-crawl 1.3.0.** The graph crawl uses `reuseContext` (one context for the whole crawl, no wrapper per node). `prune` does not apply (references are sites wherever they are, also outside the rule tree), and `follow` does not fit sibling emission (it visits the target before the node's children), so the clone engine is our own.

## 4. Parity with 1.1.0

The oracle serialises each output with object identity: the first occurrence of an object gets an id, a repeat (shared object or JS cycle) is written as a reference to it, and an object that is one of the input objects is written as its input location (structural sharing with the input is part of the contract in cut mode). It also hashes the sequence of hook calls (`onError` with its detail, `onRef`, `onCycle` with `info`, and `onCrawl`/`onExit` with paths for documents under 1.5 MB), thrown errors, and for `createBundler` the whole reference graph (every site and target with all fields, `errors`, `sourceMap`). Each input runs through 120 option combinations: `bundle` with 4 sibling strategies × 3 definition settings, hooks on and off, `bundleSync`, `parallelCrawl`; `dereference` with 3 cycle modes × 4 sibling strategies × `literals` × `failedTargets`, every `onCycle` decision (`keep`, `pointer`, `link`, `{ value }`, mixed), `fullCrawl`, `enableCircular`, `dereferenceSync`, `createBundler().dereference()`/`.bundle()`, and the graph with and without literals.

| inputs | cases | identical | differences |
|---|---|---|---|
| reference corpus: 79 single-file descriptions, the Stripe, Box and Twilio splits, the repository's 25 fixtures | 12 630 | 12 630 | 0 (29 more cases: cut mode on the Stripe split, where 1.1.0 runs out of a 6 GB heap; 1.2.0 does not finish them either, see section 5) |
| 800 generated multi-file documents (cycles, alias chains, pointers through `$ref`, siblings with references, missing, failing and invalid targets, literals, text documents, hoisting, shared input objects) | 96 000 | 94 588 | 1 337 + 75, all where 1.1.0 does not return a result |

The two classes of differences, each a decision:

- **1 337 cases on 68 documents: 1.1.0 never finishes `bundle`.** A target inlined at its first reference (no definition container) can contain that same reference again, for example an external document that refers back into the part that inlines it; 1.1.0 inlined the content inside itself until the heap was exhausted. 1.2.0 emits the inner occurrence as a reference to the location where the target was inlined. Decision: fix (any output is better than a crash, and the reference points at an existing node).
- **75 cases on 8 documents: 1.1.0 throws `RangeError` in `dereference` with `cycles: "js"` or a `"link"` decision.** When the siblings of references on a cycle are merged into the cyclic output, the recursive `mergeValues` met the same pair of objects again inside its own merge and overflowed the stack. 1.2.0 links the repeated pair to the result being built. Decision: fix.

The shapes of the depth fuzz below at 10, 200 and 500 levels, where 1.1.0 still finishes, give identical outputs too (210 cases: bundle, three cycle modes, `allOf` siblings, aspec's options, graph errors).

aspec lint (the consumer that depends on exact cut decisions) gives identical results with 1.2.0 linked in place of 1.1.0: 82 documents of the corpus with `aspec:recommended` and 63 with `spectral:oas`, every result (rule, message, path, range) byte-identical.

## 5. Depth and scale fuzz

Generated shapes, one fresh process per cell, every cycle mode (`bundle`, `dereference` with `pointer`, `js`, `cut`); time of the call, input built outside it:

| shape | op | 10 000 | 100 000 | 1 000 000 | 1.1.0 |
|---|---|---|---|---|---|
| chain of n definitions (`a_i → a_(i+1)`) | bundle / pointer / js / cut | 37 / 32 / 35 / 62 ms | 0.39 / 0.37 / 0.40 / 0.71 s | 5.6 / 5.3 / 4.9 / 8.9 s | stack overflow from 2 300 (cut: 1 050) |
| chain through n documents | bundle / pointer / js / cut | 23 / 22 / 22 / 44 ms | 0.30 / 0.21 / 0.22 / 0.51 s | 3.4 / 3.0 / 3.0 / 7.9 s | stack overflow from 6 200 |
| n levels of nesting, a reference at the bottom and a pointer of 2n tokens | bundle / pointer / js / cut | 17 / 14 / 15 / 31 ms | 0.13 / 0.10 / 0.12 / 0.23 s | 1.3 / 1.2 / 1.2 / 3.0 s | 47–50 s at 100 000 (quadratic); cut: stack overflow from 1 500 |
| n levels of nesting closed by a reference to the top | bundle / pointer / js / cut | 10 / 14 / 14 / 15 ms | 67 / 86 / 87 / 138 ms | 0.8 / 1.0 / 1.2 / 1.9 s | cut: stack overflow below 10 000 |
| n sites pointing through an alias chain of n hops | bundle / pointer / js / cut | 53 / 45 / 52 / 81 ms | 0.60 / 0.50 / 0.51 / 0.81 s | 7.8 / 6.5 / 6.3 / 11.0 s | stack overflow below 10 000 |
| lattice of n levels, 2^n paths | bundle / pointer / js / cut | 68 / 78 / 88 / 109 ms | 0.71 / 0.90 / 1.10 / 1.23 s | 9.4 / 14.1 / 14.5 / 19.5 s | cut: stack overflow from 620 |
| ring of n schemas with content | bundle / pointer / js / cut | 48 / 101 / 89 / 110 ms | 0.51 / 1.03 / 0.99 / 1.12 s | 7.6 / 13.2 / 13.4 / 13.3 s | finishes |
| sibling content n levels deep, merged and signed | bundle / pointer / js / cut | 13 / 32 / 18 / 29 ms | 0.11 / 0.19 / 0.19 / 0.20 s | 1.3 / 2.9 / 2.9 / 2.6 s | stack overflow from 4 100 (dereference) |

Growth from 100 000 to 1 000 000 is 10–15× (the rest is garbage collection of the larger heap); no cell overflows the stack. Two shapes are quadratic because their result is, not because of the algorithm: `$ref` siblings nested in siblings at every level (10 000 levels: 2.2 s bundle, 5.5 s pointer, 16 s cut; each site carries its path in the graph, n²/2 path segments; 1.1.0 overflows from 740 levels in pointer mode) and a pure loop of n aliases without content (10 000: 24–39 s; each of the n errors lists the n members of the loop). Cut mode across many files that refer to each other keeps one output per document stack, as Spectral's resolver does, and the number of stacks can grow exponentially: on the Stripe split neither version finishes. Changing that would change cut-mode output; it is left as found.

## 6. Performance

Interleaved A/B in fresh processes (`compare.mjs` of the performance skill: 4 rounds × 10 iterations, 3 warm-up iterations dropped per process), minimum / median in ms; allocation with `alloc.mjs` (`total_allocated_bytes` per call).

| case | 1.1.0 | 1.2.0 | change |
|---|---|---|---|
| corpus, `bundle` | 528 / 581 | 437 / 490 | −17% |
| corpus, `dereference` | 460 / 642 | 378 / 518 | −18% |
| corpus, `cycles: "cut"` (without the Stripe split) | 402 / 463 | 267 / 348 | −34% |
| corpus, `dereferenceSync` cut, `literals: false` (aspec's call) | 356 / 378 | 249 / 270 | −30% |
| GitHub 11.6 MB, bundle / dereference / cut | 68.3 / 97.9 / 56.3 | 58.4 / 82.0 / 39.5 | −15% / −16% / −30% |
| EC2 7.7 MB, bundle / cut | 61.2 / 102 | 52.4 / 72.0 | −14% / −30% |
| Stripe 3.6 MB, bundle / dereference / cut | 25.6 / 41.1 / 26.3 | 19.9 / 27.5 / 20.7 | −22% / −33% / −21% |
| Stripe split (747 files), bundle / dereference | 29.3 / 26.5 | 25.9 / 24.9 | −12% / −6% |
| Box split, cut; Twilio split, bundle | 8.60; 5.59 | 6.99; 4.52 | −19%; −19% |

Allocation per pass over the corpus: `bundle` 1 065 → 617 MB (−42%), `dereference` 1 306 → 806 MB (−38%), cut 852 → 461 MB (−46%). Where the time went in 1.1.0 and what removed it: repeated chain walks per site and per occurrence (memo), recursive frames with closures (stack machines), a wrapper object per crawled node (json-crawl `reuseContext`), and in cut mode string keys per prefix and per context. Measured and not kept as a separate gain (within the ±4% A/A noise): the clone context doubling as path node and hooks returning no result object (kept for the lower allocation).

What remains: the per-node graph crawl hook (about 10% of a bundle), keyed stores into output objects (`setOwn`, 13–15% in bundle and pointer mode: the output is built key by key) and garbage collection (9%).

## 7. aspec lint end to end

A copy of aspec lint's built `dist` with `api-ref-bundler` linked to 1.1.0 or to this build (the aspec repository untouched), every document of the corpus linted once cold and three times warm, three interleaved fresh processes per version, medians of the per-process totals:

| ruleset | 1.1.0 cold / warm | 1.2.0 cold / warm |
|---|---|---|
| `aspec:recommended` (82 documents) | 2 373 / 2 022 ms | 2 342 / 1 963 ms |
| `spectral:oas` (63 documents) | 3 080 / 3 117 ms | 2 888 / 2 502 ms |

Results are identical (section 4). In CPU profiles of a cold and two warm rounds, api-ref-bundler and the json-crawl calls under it take 11.6% of the `aspec:recommended` run with 1.1.0 and 10.3% with 1.2.0, and 19.7% → 15.6% of the `spectral:oas` run (1.71 → 1.34 s); end to end the change is within the noise of a shared machine for `aspec:recommended` and a few percent for `spectral:oas`.
