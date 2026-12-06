import { isObject, syncCrawl } from "json-crawl"
import {
  type CloneContext,
  type CloneHook,
  type CloneResult,
  type CloneStep,
  cloneTree,
  type SubClone,
  type WalkBase,
} from "./crawl"
import type { DereferenceContext, DereferenceOptions } from "./dereference"
import { refErrorMessage } from "./errors"
import type { ReferenceGraph, Site, SourceRef, Target } from "./graph"
import { keptRef, parseTokens, splitRef } from "./ref"
import {
  applySiblings,
  type SiblingStrategy,
  selectSiblings,
  siblingStrategyOf,
} from "./siblings"
import { stringifyJson } from "./json"
import type { JsonNode } from "./types"
import { buildPointer, mergeValues, parseRef, setOwn } from "./utils"

type Hooks = NonNullable<DereferenceOptions["hooks"]>
type OutputNode = Record<string | number, unknown>
type State = { document: string; literal?: boolean }
type Ctx = CloneContext<State>

const DONE = { done: true }

interface Entry {
  target: Target
  at: WalkBase // position of the materialisation; its path is the output pointer of a cycle back to it
  pointer: string | undefined // that pointer, built on the first cycle and reused by every later one
  node: OutputNode // output parent holding it
  key: string | number
  done: boolean
  patches: Array<{ node: OutputNode; key: string | number }> // enableCircular: cycle sites with siblings
}

interface Layer {
  siblings: Record<string, unknown> | null
  document: string
}

const isRefNode = (
  value: unknown,
): value is Record<string, unknown> & { $ref: string } =>
  isObject(value) && !Array.isArray(value) && typeof value.$ref === "string"

const startsWith = (tokens: string[], prefix: string[]): boolean =>
  tokens.length >= prefix.length && prefix.every((t, i) => tokens[i] === t)

/**
 * Phase 2b: emits the dereferenced document with one clone of the root. Every `$ref` site is
 * replaced by the memoised materialisation of `(target, sibling signature)`; a target already in
 * progress on the current path is a cycle (JS cycle with `enableCircular`, `{ $ref: "#<output pointer>" }` otherwise).
 */
export const emitDereferenced = (
  graph: ReferenceGraph,
  options: DereferenceOptions,
): JsonNode => {
  const strategy: SiblingStrategy = siblingStrategyOf(options)
  const { enableCircular, fullCrawl } = options
  const hooks: Hooks | undefined = options.hooks
  const root: { "#": unknown } = { "#": undefined }

  const memo = new Map<Target, Map<string, Entry>>()
  const inProgress = new Map<Target, Entry>() // at most one entry per target is on the path
  // a `$ref` node with siblings is a target of its own (`#/a` → `{ $ref, ...siblings }`)
  const ownTargets = new WeakMap<object, Target>()
  for (const target of graph.targets.values()) {
    if (target.canonical && isRefNode(target.node)) {
      ownTargets.set(target.node, target)
    }
  }
  const outputOf = (entry: Entry): unknown => entry.node[entry.key]
  /** Output pointer of an in-progress entry, built once for all the cycles back to it. */
  const pointerOf = (entry: Entry): string =>
    (entry.pointer ??= buildPointer(entry.at.path))
  let rootVisited = false

  const userCtx = (ctx: {
    value: unknown
    key: string | number
    path: unknown
    parent?: unknown
    node?: OutputNode
    state?: State
  }): DereferenceContext =>
    ({
      value: ctx.value,
      key: ctx.key,
      path: ctx.path,
      state: {
        root,
        node: ctx.node,
        parent: ctx.parent ?? null,
        document: ctx.state?.document ?? graph.rootDocument,
        prefix: [],
      },
    }) as unknown as DereferenceContext

  const locate = (ref: SourceRef): string | undefined =>
    ref.document === graph.rootDocument &&
    startsWith(ref.tokens, graph.rootTokens)
      ? `#${buildPointer(ref.tokens.slice(graph.rootTokens.length))}`
      : undefined

  /** fullCrawl: hooks revisit a memoised subtree without re-resolving anything. */
  const revisit = (output: unknown, at: WalkBase) => {
    if (!hooks?.onCrawl && !hooks?.onExit) {
      return
    }
    const seen = new WeakSet<object>()
    const base = at.path
    syncCrawl(
      output,
      (c) => {
        const value = c.value
        if (isObject(value)) {
          if (seen.has(value)) {
            return DONE
          }
          seen.add(value)
        }
        const uctx = userCtx({
          value,
          key: c.key ?? "",
          path: [...base, ...c.path],
          parent: c.parent,
        })
        hooks.onCrawl?.(value as JsonNode, uctx)
        return { exitHook: () => hooks.onExit?.(value as JsonNode, uctx) }
      },
      { lazyPath: true },
    )
  }

  const startEntry = (target: Target, sig: string, ctx: Ctx): Entry => {
    const entry: Entry = {
      target,
      at: ctx,
      pointer: undefined,
      node: ctx.node,
      key: ctx.key,
      done: false,
      patches: [],
    }
    let bySig = memo.get(target)
    if (!bySig) {
      bySig = new Map()
      memo.set(target, bySig)
    }
    bySig.set(sig, entry)
    // never in progress here: a target in progress on the path is a cycle (`handleSite`)
    inProgress.set(target, entry)
    return entry
  }

  /** Takes an entry off the current path (it is no longer an ancestor of what is emitted next). */
  const leavePath = (entry: Entry) => {
    if (inProgress.get(entry.target) === entry) {
      inProgress.delete(entry.target)
    }
  }

  const completeEntries = (entries: Entry[]) => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      entry.done = true
      leavePath(entry)
      for (const patch of entry.patches) {
        setOwn(
          patch.node,
          patch.key,
          mergeValues(outputOf(entry), patch.node[patch.key]),
        )
      }
    }
  }

  const siblingsClone = (layer: Layer, at: Ctx): SubClone<State> => ({
    root: layer.siblings,
    state: { document: layer.document },
    base: at,
  })

  const hook: CloneHook<State> = (ctx) => {
    const { value, key, state } = ctx
    const uctx = hooks ? userCtx(ctx) : undefined
    hooks?.onCrawl?.(value as JsonNode, uctx as DereferenceContext)
    const exit = hooks?.onExit
      ? () => {
          hooks.onExit?.(ctx.node[key] as JsonNode, uctx as DereferenceContext)
        }
      : undefined
    const isRoot = !rootVisited
    rootVisited = true

    if (state.literal) {
      return exit && { exit } // data: copied as is
    }
    if (isObject(value) && graph.isLiteral(value)) {
      return { state: { ...state, literal: true }, exit }
    }
    if (isObject(value)) {
      const site =
        graph.siteOf(value) ??
        (isRefNode(value)
          ? graph.lookupRef(state.document, value.$ref)
          : undefined)
      if (site) {
        return handleSite(site, ctx, uctx, exit)
      }
      if (isRoot && graph.rootTarget && !inProgress.has(graph.rootTarget)) {
        // the root node materialises the root target
        const entry = startEntry(graph.rootTarget, "", ctx)
        return {
          exit: () => {
            completeEntries([entry])
            exit?.()
          },
        }
      }
      return exit && { exit }
    }
    return exit && { exit }
  }

  const handleSite = (
    first: Site,
    ctx: Ctx,
    uctx: DereferenceContext | undefined,
    exit: (() => void) | undefined,
  ) => {
    hooks?.onRef?.(first.normalized, uctx as DereferenceContext)

    const started: Entry[] = []
    const chain: Layer[] = []
    const own =
      first.node && first.siblings ? ownTargets.get(first.node) : undefined
    if (own && !inProgress.has(own)) {
      // the `$ref` node encloses its siblings: a reference back to it is a cycle
      started.push(startEntry(own, "", ctx))
      chain.push({ siblings: null, document: first.document })
    }
    let combined: Record<string, unknown> | null = null
    let cur = first

    /** Applies the siblings of the chain to the emitted target, innermost first (sub-clones). */
    function* applyChain(out: unknown): CloneStep<State, unknown> {
      let result = out
      for (let i = chain.length - 1; i >= 0; i--) {
        const layer = chain[i]
        // the siblings of site i lie outside its target and the targets it aliases to
        for (let j = i; j < started.length; j++) {
          leavePath(started[j])
        }
        if (layer.siblings) {
          const emitted = yield siblingsClone(layer, ctx)
          result = applySiblings(strategy, result, emitted)
        }
      }
      return result
    }

    function* closeWithSiblings(): CloneStep<State, void> {
      setOwn(ctx.node, ctx.key, yield* applyChain(ctx.node[ctx.key]))
      completeEntries(started)
      exit?.()
    }

    const finish = (value: unknown, document: string) => ({
      value,
      state: { document },
      exit: () => {
        if (chain.some((layer) => layer.siblings)) {
          return closeWithSiblings()
        }
        if (chain.length) {
          for (let i = chain.length - 1; i >= 0; i--) {
            for (let j = i; j < started.length; j++) {
              leavePath(started[j])
            }
          }
          setOwn(ctx.node, ctx.key, ctx.node[ctx.key])
        }
        completeEntries(started)
        exit?.()
      },
    })

    const assign = (output: unknown) => {
      setOwn(ctx.node, ctx.key, output)
      completeEntries(started)
      return { value: output, assign: true, exit }
    }

    /** A target materialised without siblings is reused: the chain's siblings are merged into a copy. */
    function* reuseWithSiblings(
      plain: unknown,
    ): CloneStep<State, CloneResult<State>> {
      let out = plain
      for (let i = chain.length - 1; i >= 0; i--) {
        const outer = chain[i]
        for (let j = i; j < started.length; j++) {
          leavePath(started[j])
        }
        if (outer.siblings) {
          const emitted = yield siblingsClone(outer, ctx)
          out =
            strategy === "allOf"
              ? { allOf: [out, emitted] }
              : isObject(out) && !Array.isArray(out)
                ? mergeValues(out, emitted)
                : out
        }
      }
      return assign(out)
    }

    while (true) {
      const siblings = selectSiblings(strategy, cur.siblings)
      const layer: Layer = { siblings, document: cur.document }
      const combinedHere: Record<string, unknown> | null = siblings
        ? combined
          ? (mergeValues(siblings, combined) as Record<string, unknown>)
          : siblings
        : combined

      if (cur.error) {
        const error = cur.error
        hooks?.onError?.(
          refErrorMessage(error),
          uctx as DereferenceContext,
          error,
        )
        let ref = keptRef(graph, cur)
        if (error.type === "cycle-without-content") {
          // a pure loop is made of valid pointers: the written one and its members' keys
          const parsed = parseRef(cur.ref, cur.document)
          const candidates: SourceRef[] = [
            { document: parsed.filePath, tokens: parsed.tokens as string[] },
          ]
          for (const member of error.members as string[]) {
            const [document, pointer] = splitRef(member)
            candidates.push({
              document,
              tokens: parseTokens(pointer) as string[],
            })
          }
          candidates.push({ document: error.document, tokens: error.tokens })
          for (const candidate of candidates) {
            const located = locate(candidate)
            if (located) {
              ref = located
              break
            }
          }
        }
        return finish({ $ref: ref, ...siblings }, cur.document)
      }

      const target = cur.target as Target
      const entry = inProgress.get(target)
      if (entry) {
        if (hooks?.onCycle) {
          const pointer = pointerOf(entry)
          const decision = hooks.onCycle(pointer, userCtx(ctx), {
            kind: "path",
            ref: cur.ref,
            site: cur,
            target,
            pointer,
          })
          if (decision === "keep") {
            const authored = cur.node ?? { $ref: cur.ref }
            setOwn(ctx.node, ctx.key, authored)
            completeEntries(started)
            return { value: authored, assign: true, exit }
          }
          if (decision === "link") {
            if (!combinedHere) {
              return assign(outputOf(entry))
            }
            entry.patches.push({ node: ctx.node, key: ctx.key })
            return finish(combinedHere, cur.document)
          }
          if (isObject(decision) && "value" in decision) {
            setOwn(ctx.node, ctx.key, decision.value)
            completeEntries(started)
            return { value: decision.value, assign: true, exit }
          }
          if (decision === "pointer") {
            return finish({ $ref: `#${pointer}`, ...siblings }, cur.document)
          }
        }
        if (enableCircular) {
          if (!combinedHere) {
            return assign(outputOf(entry))
          }
          entry.patches.push({ node: ctx.node, key: ctx.key })
          return finish(combinedHere, cur.document)
        }
        return finish(
          { $ref: `#${pointerOf(entry)}`, ...siblings },
          cur.document,
        )
      }

      const sig = combinedHere ? (stringifyJson(combinedHere) as string) : ""
      const bySig = memo.get(target)
      const done = bySig?.get(sig)
      if (done?.done) {
        if (fullCrawl) {
          revisit(outputOf(done), ctx)
        }
        return assign(outputOf(done))
      }
      const plain = sig ? bySig?.get("") : undefined
      if (plain?.done) {
        // already materialised without siblings: reuse it, siblings merged into a copy
        if (fullCrawl) {
          revisit(outputOf(plain), ctx)
        }
        chain.push(layer)
        return reuseWithSiblings(outputOf(plain))
      }

      started.push(startEntry(target, sig, ctx))
      chain.push(layer)
      combined = combinedHere

      if (isRefNode(target.node)) {
        // a target node is crawled, so its `$ref` is a site
        cur = graph.siteOf(target.node) as Site
        continue
      }
      return finish(target.node, target.document)
    }
  }

  const output = cloneTree(graph.rootNode, hook, {
    document: graph.rootDocument,
  })
  root["#"] = output
  return output as JsonNode
}
