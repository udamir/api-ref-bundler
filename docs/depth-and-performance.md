# No depth limits, linear resolution: analysis of 1.1.0 and the 1.2.0 design

This note records why 1.1.0 overflowed the call stack or slowed down super-linearly on some inputs, what 1.2.0 changes, and how the change was checked: a differential run against the published 1.1.0, depth and scale fuzzing, and benchmarks. All measurements: Node 26.13, Apple M-series laptop, fresh processes.

## 1. Recursion points in 1.1.0

| # | where | what recursed | depth at which it overflowed |
|---|---|---|---|
| R1 | `graph.ts` `walk` ↔ `resolveRef` | a pointer walk calls `resolveRef` for every `$ref` node it crosses, which calls `walk` again: one pair of frames per hop of a `$ref` chain or of a pointer through references | {{R1}} |
| R2 | `emit-cut.ts` `build` → `resolveRef` → `resolveRefInner` → `atPointer` → `build` | the whole cut-mode emitter: one `build` frame per level of nesting and four or five frames per reference hop | {{R2}} |
| R3 | `emit-bundle.ts` / `emit-dereference.ts` exit hooks → `cloneTree` | the siblings of a `$ref` were cloned by a nested `cloneTree` (a nested json-crawl run) from the exit hook of the site; siblings that hold a `$ref` with siblings nest one crawl per level | {{R3}} |
| R4 | `utils.ts` `mergeValues` | recursive deep merge of sibling content into the target output | {{R4}} |
| R5 | `emit-dereference.ts` `JSON.stringify(combinedHere)` | memo signature of the siblings; V8's `JSON.stringify` is iterative for plain objects but recursive once a value has `toJSON` (YAML dates) | {{R5}} |
| R6 | `resolver.ts` `RefResolver.resolveTokens` | async recursion per `$ref` crossed by a pointer (public utility) | {{R6}} |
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

{{PARITY}}

## 5. Depth and scale fuzz

{{FUZZ}}

## 6. Performance

{{PERF}}

## 7. aspec lint end to end

{{ASPEC}}
