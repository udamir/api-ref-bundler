import { isObject } from "json-crawl"
import type {
  CycleDecision,
  CycleInfo,
  CycleKind,
  DereferenceContext,
  DereferenceOptions,
} from "./dereference"
import { refErrorMessage } from "./errors"
import type { ReferenceGraph, Site, Target } from "./graph"
import { walkTokens } from "./resolver"
import { selectSiblings, siblingStrategyOf } from "./siblings"
import type { JsonNode } from "./types"
import { mergeValues, parseRef, setOwn } from "./utils"

type RefNode = Record<string, unknown> & { $ref: string }

const isRefNode = (value: unknown): value is RefNode =>
  isObject(value) &&
  !Array.isArray(value) &&
  typeof (value as RefNode).$ref === "string" &&
  Object.hasOwn(value, "$ref")

const SEP = "\u0000"
const keyOf = (tokens: readonly string[]) => tokens.join(SEP)

/** `prefix` is a non-empty proper-or-equal prefix of `tokens`. */
const isPrefix = (prefix: readonly string[], tokens: readonly string[]) =>
  prefix.length > 0 &&
  prefix.length <= tokens.length &&
  prefix.every((t, i) => t === tokens[i])

/**
 * Stem graph for one document: for a local site at
 * `L` with target `T`, every container of the site below the common prefix of `L` and `T` depends
 * on `T`. A site is circular when its location lies under a pointer reachable from its target.
 */
class StemGraph {
  private ids = new Map<string, number>()
  private edges: number[][] = []
  private comp: Int32Array = new Int32Array(0)
  private cyclic: Uint8Array = new Uint8Array(0)
  private ready = false

  private id(key: string): number {
    let id = this.ids.get(key)
    if (id === undefined) {
      id = this.edges.length
      this.ids.set(key, id)
      this.edges.push([])
    }
    return id
  }

  addSite(location: readonly string[], target: readonly string[]): void {
    let common = 0
    while (
      common < location.length &&
      common < target.length &&
      location[common] === target[common]
    ) {
      common++
    }
    const targetKey = keyOf(target)
    const t = this.id(targetKey)
    let key = ""
    for (let k = 1; k < location.length; k++) {
      key = k === 1 ? location[0] : key + SEP + location[k - 1]
      if (k > common && key !== targetKey) {
        this.edges[this.id(key)].push(t)
      }
    }
  }

  /** Strongly connected components (iterative Tarjan). */
  private prepare(): void {
    this.ready = true
    const n = this.edges.length
    const index = new Int32Array(n).fill(-1)
    const low = new Int32Array(n)
    const onStack = new Uint8Array(n)
    const comp = new Int32Array(n).fill(-1)
    const stack: number[] = []
    const sizes: number[] = []
    let idx = 0
    let comps = 0
    for (let s = 0; s < n; s++) {
      if (index[s] !== -1) continue
      const work: [number, number][] = [[s, 0]]
      index[s] = low[s] = idx++
      stack.push(s)
      onStack[s] = 1
      while (work.length) {
        const top = work[work.length - 1]
        const v = top[0]
        if (top[1] < this.edges[v].length) {
          const w = this.edges[v][top[1]++]
          if (index[w] === -1) {
            index[w] = low[w] = idx++
            stack.push(w)
            onStack[w] = 1
            work.push([w, 0])
          } else if (onStack[w]) {
            low[v] = Math.min(low[v], index[w])
          }
          continue
        }
        work.pop()
        if (work.length) {
          const u = work[work.length - 1][0]
          low[u] = Math.min(low[u], low[v])
        }
        if (low[v] === index[v]) {
          let size = 0
          let w: number
          do {
            w = stack.pop() as number
            onStack[w] = 0
            comp[w] = comps
            size++
          } while (w !== v)
          sizes.push(size)
          comps++
        }
      }
    }
    const cyclic = new Uint8Array(comps)
    for (let c = 0; c < comps; c++) if (sizes[c] > 1) cyclic[c] = 1
    for (let v = 0; v < n; v++)
      for (const w of this.edges[v]) if (w === v) cyclic[comp[v]] = 1
    this.comp = comp
    this.cyclic = cyclic
  }

  private slowReach = new Map<number, Set<number>>()
  /** Nodes reachable from `from` (excluding `from` unless on a cycle): only for rare queries. */
  private reachFrom(from: number): Set<number> {
    let set = this.slowReach.get(from)
    if (set) return set
    set = new Set()
    const todo = [...this.edges[from]]
    while (todo.length) {
      const v = todo.pop() as number
      if (set.has(v)) continue
      set.add(v)
      for (const w of this.edges[v]) todo.push(w)
    }
    this.slowReach.set(from, set)
    return set
  }

  /**
   * The site at `location` is circular for `target`: some prefix of the location is reachable from the
   * target in the stem graph. A container strictly below the common prefix has an edge to the target
   * (added for this very site), so reachability there is "same strongly connected component"; the
   * other prefixes (ancestors shared with the target, the site itself) take the slow path.
   */
  isCircular(location: readonly string[], target: readonly string[]): boolean {
    if (!this.ready) this.prepare()
    const t = this.ids.get(keyOf(target))
    if (t === undefined) return false
    let common = 0
    while (
      common < location.length &&
      common < target.length &&
      location[common] === target[common]
    )
      common++
    const ct = this.comp[t]
    let key = ""
    for (let k = 1; k <= location.length; k++) {
      key = k === 1 ? location[0] : key + SEP + location[k - 1]
      const c = this.ids.get(key)
      if (c === undefined) continue
      if (k > common && k < location.length) {
        if (this.comp[c] === ct && this.cyclic[ct]) return true
      } else if (this.reachFrom(t).has(c)) {
        return true
      }
    }
    return false
  }
}

interface Ctx {
  document: string
  /** External documents being resolved: the entry document is never on it. */
  stack: readonly string[]
  stackKey: string
}

/** Location in the current document (linked; materialised only at reference sites). */
interface Loc {
  parent: Loc | null
  tok: string
  depth: number
}

/** Output path (linked; materialised only for hooks). */
interface Out {
  parent: Out | null
  tok: string | number
}

/**
 * Emits the dereferenced document for `cycles: "cut"`:
 * one output object per (context, target pointer), references on cycles kept as authored (the input
 * node itself), local cycles by the stem rule, cross-document cycles by the document stack.
 */
export const emitCut = (
  graph: ReferenceGraph,
  options: DereferenceOptions,
): JsonNode => {
  const strategy = siblingStrategyOf(options)
  const failedRaw = options.failedTargets === "raw"
  const hooks = options.hooks
  const entryDocument = graph.rootDocument

  // site locations per document (the raw node is crawled once, so one location per node)
  const stems = new Map<string, StemGraph>()
  const stemOf = (document: string) => {
    let s = stems.get(document)
    if (!s) {
      s = new StemGraph()
      stems.set(document, s)
    }
    return s
  }
  // raw ancestors of every reference site: a subtree outside them has no `$ref` and is shared with the
  // input as is (structural sharing); identity, no string keys
  const dirty = new WeakSet<object>()
  let complete = true
  const markDirty = (document: string, location: readonly string[]) => {
    let cur: unknown = graph.documentOf(document)
    for (let i = 0; ; i++) {
      if (!isObject(cur)) return
      dirty.add(cur)
      if (i === location.length) return
      const t = location[i]
      if (!Object.hasOwn(cur, t)) {
        complete = false // not addressable structurally: disable sharing for safety
        return
      }
      cur = (cur as Record<string, unknown>)[t]
    }
  }
  for (const site of graph.sites) {
    if (site.kind !== "ref" || !site.node) continue
    const owner = site.owner
    if (owner && !owner.canonical) {
      complete = false
      continue
    }
    const base = owner ? owner.tokens : graph.rootTokens
    const location = [...base, ...site.tokens]
    markDirty(site.document, location)
    const parsed = parseRef(site.ref, site.document)
    if (!parsed.tokens || parsed.filePath !== site.document) continue
    if (isPrefix(parsed.tokens, location) || parsed.tokens.length === 0)
      continue
    stemOf(site.document).addSite(location, parsed.tokens)
  }

  // memo and in-progress sets per context, keyed by the raw node (a raw node has one location)
  const memos = new Map<Ctx, WeakMap<object, unknown>>()
  const memoOf = (ctx: Ctx) => {
    let m = memos.get(ctx)
    if (!m) {
      m = new WeakMap()
      memos.set(ctx, m)
    }
    return m
  }
  const active = new Map<Ctx, Set<object>>()
  const activeOf = (ctx: Ctx) => {
    let a = active.get(ctx)
    if (!a) {
      a = new Set()
      active.set(ctx, a)
    }
    return a
  }
  /** Raw node at `tokens` in the document of `ctx`; `crossed` when the walk passes through a `$ref` node. */
  const rawAt = (
    ctx: Ctx,
    tokens: readonly string[],
  ): { found: boolean; value?: unknown; crossed: boolean } => {
    let cur: unknown = graph.documentOf(ctx.document)
    let crossed = false
    for (const t of tokens) {
      if (isRefNode(cur)) crossed = true
      const walked = walkTokens(cur, [t])
      if (walked.kind !== "found") return { found: false, crossed }
      cur = walked.value
    }
    return { found: true, value: cur, crossed }
  }
  /** `$ref` nodes being resolved (alias chains): a repeat is a pure reference loop. */
  const resolving = new Set<object>()
  const reported = new WeakSet<object>()
  const contexts = new Map<string, Ctx>()
  const ctxFor = (document: string, stack: readonly string[]): Ctx => {
    const stackKey = stack.join("\n")
    const key = `${document}\n\n${stackKey}`
    let c = contexts.get(key)
    if (!c) {
      c = { document, stack, stackKey }
      contexts.set(key, c)
    }
    return c
  }

  // Locations and output paths are linked chains: no array per node.
  const ROOT_LOC: Loc = { parent: null, tok: "", depth: 0 }
  const childLoc = (loc: Loc, tok: string): Loc => ({
    parent: loc,
    tok,
    depth: loc.depth + 1,
  })
  const locAt = (tokens: readonly string[]): Loc => {
    let loc = ROOT_LOC
    for (const t of tokens) loc = childLoc(loc, t)
    return loc
  }
  const tokensOf = (loc: Loc): string[] => {
    const out: string[] = []
    for (let l: Loc | null = loc; l && l.depth > 0; l = l.parent)
      out.push(l.tok)
    return out.reverse()
  }
  const pathOf = (out: Out | null): (string | number)[] => {
    const arr: (string | number)[] = []
    for (let o = out; o; o = o.parent) arr.push(o.tok)
    return arr.reverse()
  }

  const userCtx = (
    out: Out | null,
    value: unknown,
    document: string,
  ): DereferenceContext => {
    const path = pathOf(out)
    return {
      value,
      key: path[path.length - 1],
      path,
      state: { document, parent: null, prefix: [] },
    } as unknown as DereferenceContext
  }

  const reportError = (
    site: Site | undefined,
    node: object,
    out: Out | null,
    document: string,
  ) => {
    if (!site?.error || !hooks?.onError || reported.has(node)) return
    reported.add(node)
    hooks.onError(
      refErrorMessage(site.error),
      userCtx(out, node, document),
      site.error,
    )
  }

  const siteOf = (node: RefNode, document: string): Site | undefined =>
    graph.siteOf(node) ?? graph.lookupRef(document, node.$ref)

  /** Calls `onCycle` and applies its decision. Crawling never continues below the site. */
  const cycle = (
    kind: CycleKind,
    node: RefNode,
    site: Site | undefined,
    out: Out | null,
    ctx: Ctx,
    link: () => unknown,
  ): unknown => {
    if (!hooks?.onCycle) return node
    const info: CycleInfo = {
      kind,
      ref: node.$ref,
      site: site as Site,
      target: site?.target as Target,
    }
    const decision: CycleDecision | void = hooks.onCycle(
      node.$ref,
      userCtx(out, node, ctx.document),
      info,
    )
    if (decision === undefined || decision === "keep" || decision === "pointer")
      return node
    if (decision === "link") return link()
    return decision.value
  }

  const isActive = (ctx: Ctx, tokens: readonly string[]) => {
    const raw = rawAt(ctx, tokens)
    return (
      raw.found && isObject(raw.value) && activeOf(ctx).has(raw.value as object)
    )
  }

  /**
   * Output for `tokens` in the document of `ctx`, shared by every reference to it in that context.
   * A pointer that crosses a `$ref` node addresses its raw members (the content of a `$ref` node is
   * never crawled), so the value is returned raw.
   */
  const atPointer = (
    ctx: Ctx,
    tokens: readonly string[],
    out: Out | null,
  ): { found: boolean; value?: unknown } => {
    const raw = rawAt(ctx, tokens)
    if (!raw.found) return { found: false }
    if (raw.crossed) return { found: true, value: raw.value }
    return { found: true, value: build(raw.value, locAt(tokens), out, ctx) }
  }

  const build = (
    node: unknown,
    loc: Loc,
    out: Out | null,
    ctx: Ctx,
  ): unknown => {
    if (!isObject(node)) return node
    if (graph.isLiteral(node)) return node
    if (isRefNode(node)) return resolveRef(node, loc, out, ctx)
    if (complete && !dirty.has(node)) return node
    const memo = memoOf(ctx)
    const hit = memo.get(node)
    if (hit !== undefined) return hit
    const inProgress = activeOf(ctx)
    if (Array.isArray(node)) {
      const arr: unknown[] = []
      memo.set(node, arr)
      inProgress.add(node)
      for (let i = 0; i < node.length; i++) {
        arr[i] = build(
          node[i],
          childLoc(loc, String(i)),
          { parent: out, tok: i },
          ctx,
        )
      }
      inProgress.delete(node)
      return arr
    }
    const obj: Record<string, unknown> = {}
    memo.set(node, obj)
    inProgress.add(node)
    for (const k of Object.keys(node)) {
      setOwn(
        obj,
        k,
        build(
          (node as Record<string, unknown>)[k],
          childLoc(loc, k),
          { parent: out, tok: k },
          ctx,
        ),
      )
    }
    inProgress.delete(node)
    return obj
  }

  const withSiblings = (
    node: RefNode,
    value: unknown,
    loc: Loc,
    out: Out | null,
    ctx: Ctx,
  ): unknown => {
    if (strategy === "ignore") return value
    const own: Record<string, unknown> = {}
    let has = false
    for (const k of Object.keys(node)) {
      if (k !== "$ref") {
        own[k] = node[k]
        has = true
      }
    }
    const siblings = selectSiblings(strategy, has ? own : null)
    if (!siblings) return value
    const emitted: Record<string, unknown> = {}
    for (const k of Object.keys(siblings))
      setOwn(
        emitted,
        k,
        build(siblings[k], childLoc(loc, k), { parent: out, tok: k }, ctx),
      )
    if (strategy === "allOf") return { allOf: [value, emitted] }
    if (!isObject(value) || Array.isArray(value)) return value
    return mergeValues({ ...(value as Record<string, unknown>) }, emitted)
  }

  const resolveRef = (
    node: RefNode,
    loc: Loc,
    out: Out | null,
    ctx: Ctx,
  ): unknown => {
    const site = siteOf(node, ctx.document)
    if (site?.error?.type === "cycle-without-content" || resolving.has(node)) {
      reportError(site, node, out, ctx.document)
      return node
    }
    resolving.add(node)
    try {
      return resolveRefInner(node, site, loc, out, ctx)
    } finally {
      resolving.delete(node)
    }
  }

  const resolveRefInner = (
    node: RefNode,
    site: Site | undefined,
    loc: Loc,
    out: Out | null,
    ctx: Ctx,
  ): unknown => {
    const parsed = parseRef(node.$ref, ctx.document)
    if (!parsed.tokens) {
      reportError(site, node, out, ctx.document)
      return node
    }
    const tokens = parsed.tokens
    if (parsed.filePath === ctx.document) {
      const location = tokensOf(loc)
      // local reference: ancestral sites (and "#") are never substituted
      if (tokens.length === 0 || isPrefix(tokens, location)) {
        return cycle(
          "ancestor",
          node,
          site,
          out,
          ctx,
          () => atPointer(ctx, tokens, out).value,
        )
      }
      if (
        stems.get(ctx.document)?.isCircular(location, tokens) ||
        isActive(ctx, tokens)
      ) {
        return cycle(
          "stem",
          node,
          site,
          out,
          ctx,
          () => atPointer(ctx, tokens, out).value,
        )
      }
      const hit = atPointer(ctx, tokens, out)
      if (hit.found) {
        if (site?.error && !failedRaw) {
          reportError(site, node, out, ctx.document)
          return node
        }
        return withSiblings(node, hit.value, loc, out, ctx)
      }
      // the pointer leaves the raw document through a `$ref`: follow the graph's resolution
      const target = site?.target
      if (target && !site?.error) {
        return withSiblings(
          node,
          atPointer(ctxFor(target.document, ctx.stack), target.tokens, out)
            .value,
          loc,
          out,
          ctx,
        )
      }
      reportError(site, node, out, ctx.document)
      return node
    }
    // external reference: the document stack decides (runner.js `lookupAndResolveUri`)
    if (ctx.stack.includes(parsed.filePath)) {
      return cycle("document", node, site, out, ctx, () => {
        const linked = atPointer(
          ctxFor(parsed.filePath, ctx.stack),
          tokens,
          out,
        )
        return linked.found ? linked.value : node
      })
    }
    if (site?.error || graph.documentOf(parsed.filePath) === undefined) {
      reportError(site, node, out, ctx.document)
      return node
    }
    const childStack =
      ctx.document === entryDocument && ctx.stack.length === 0
        ? ctx.stack
        : [...ctx.stack, ctx.document]
    const hit = atPointer(ctxFor(parsed.filePath, childStack), tokens, out)
    if (!hit.found) {
      const target = site?.target
      if (target) {
        return withSiblings(
          node,
          atPointer(ctxFor(target.document, childStack), target.tokens, out)
            .value,
          loc,
          out,
          ctx,
        )
      }
      reportError(site, node, out, ctx.document)
      return node
    }
    return withSiblings(node, hit.value, loc, out, ctx)
  }

  const rootCtx = ctxFor(entryDocument, [])
  return build(
    graph.rootNode,
    locAt(graph.rootTokens),
    null,
    rootCtx,
  ) as JsonNode
}
