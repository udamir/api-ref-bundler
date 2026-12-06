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
import type { ParsedRef } from "./ref"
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

/** `prefix` is a non-empty proper-or-equal prefix of `tokens`. */
const isPrefix = (prefix: readonly string[], tokens: readonly string[]) => {
  if (prefix.length === 0 || prefix.length > tokens.length) return false
  for (let i = 0; i < prefix.length; i++)
    if (prefix[i] !== tokens[i]) return false
  return true
}

/** A pointer prefix in the stem graph's trie; `id` is its graph node (-1: not a node). */
interface StemNode {
  id: number
  children: Map<string, StemNode> | undefined
}

const stemChild = (node: StemNode, token: string): StemNode => {
  const children = (node.children ??= new Map())
  let child = children.get(token)
  if (!child) {
    child = { id: -1, children: undefined }
    children.set(token, child)
  }
  return child
}

/**
 * Stem graph for one document: for a local site at
 * `L` with target `T`, every container of the site below the common prefix of `L` and `T` depends
 * on `T`. A site is circular when its location lies under a pointer reachable from its target.
 * Pointers are interned in a trie, so a site costs time linear in the length of its location.
 */
class StemGraph {
  private root: StemNode = { id: -1, children: undefined }
  private edges: number[][] = []
  private comp: Int32Array = new Int32Array(0)
  private cyclic: Uint8Array = new Uint8Array(0)
  private ready = false

  private id(node: StemNode): number {
    if (node.id === -1) {
      node.id = this.edges.length
      this.edges.push([])
    }
    return node.id
  }

  private find(tokens: readonly string[]): StemNode | undefined {
    let node: StemNode | undefined = this.root
    for (let i = 0; node && i < tokens.length; i++)
      node = node.children?.get(tokens[i])
    return node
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
    let targetNode = this.root
    for (const token of target) targetNode = stemChild(targetNode, token)
    const t = this.id(targetNode)
    let node = this.root
    for (let k = 1; k < location.length; k++) {
      node = stemChild(node, location[k - 1])
      if (k > common && node !== targetNode) {
        this.edges[this.id(node)].push(t)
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
    // a component of one node has no self-edge: a container never depends on itself (`addSite`)
    for (let c = 0; c < comps; c++) if (sizes[c] > 1) cyclic[c] = 1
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
    const targetNode = this.find(target)
    if (targetNode === undefined || targetNode.id === -1) return false
    const t = targetNode.id
    let common = 0
    while (
      common < location.length &&
      common < target.length &&
      location[common] === target[common]
    )
      common++
    const ct = this.comp[t]
    let node: StemNode | undefined = this.root
    for (let k = 1; k <= location.length; k++) {
      node = node.children?.get(location[k - 1])
      if (node === undefined) return false
      const c = node.id
      if (c === -1) continue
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
  stack: DocStack
  memo: WeakMap<object, unknown> | undefined // output per raw node in this context
  active: Set<object> | undefined // raw containers being built in this context
  refs: WeakMap<object, RefMemo> | undefined // resolved `$ref` nodes reached through a target pointer
}

/** A document stack: a node of the trie of stacks (the documents from the root to it, in order). */
interface DocStack {
  parent: DocStack | undefined
  doc: string
  depth: number
  up: DocStack[] // up[k]: the ancestor 2^k levels up
  children: Map<string, DocStack> | undefined
  contexts: Map<string, Ctx> | undefined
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

/** A raw location in a document: `crossed` when the walk passes through a `$ref` node. */
interface Raw {
  found: boolean
  value?: unknown
  crossed: boolean
}

const PUSHED = Symbol("pushed")
const MISSING = Symbol("missing")

const CONTAINER = 0
const RESOLVE = 1
const SIBLINGS = 2

// phases of a RESOLVE frame: what the value it receives is
const R_START = 0
const R_LOCAL_HIT = 1 // the local target, built
const R_TARGET = 2 // the graph's target (pointer leaving the document through a `$ref`), built
const R_LINK = 3 // a "link" decision: the target, built
const R_LINK_DOCUMENT = 4 // a "link" decision across documents: the target, built
const R_FINAL = 5 // the value with siblings

interface ContainerFrame {
  kind: typeof CONTAINER
  node: Record<string, unknown> | unknown[]
  loc: Loc
  out: Out | null
  ctx: Ctx
  result: Record<string, unknown> | unknown[]
  keys: string[] | undefined // undefined: an array
  i: number
  memo: WeakMap<object, unknown>
  active: Set<object>
}

interface ResolveFrame {
  kind: typeof RESOLVE
  node: RefNode
  loc: Loc
  out: Out | null
  ctx: Ctx
  site: Site | undefined
  phase: number
  memo: readonly string[] | undefined // started for a target pointer: memoised under it when clean
  epoch: number // events counted when it started
  siblings: boolean // its value has siblings merged in (a new object per occurrence)
  final: object | undefined // raw value at the end of its `$ref` chain
}

/** A resolved reference: valid while `final` is not being built and no siblings or links are being emitted. */
interface RefMemo {
  tokens: readonly string[]
  value: unknown
  final: object | undefined
}

interface SiblingsFrame {
  kind: typeof SIBLINGS
  node: RefNode
  value: unknown
  siblings: Record<string, unknown>
  keys: string[]
  i: number
  emitted: Record<string, unknown>
  loc: Loc
  out: Out | null
  ctx: Ctx
}

type Frame = ContainerFrame | ResolveFrame | SiblingsFrame

/**
 * Emits the dereferenced document for `cycles: "cut"`:
 * one output object per (context, target pointer), references on cycles kept as authored (the input
 * node itself), local cycles by the stem rule, cross-document cycles by the document stack.
 *
 * The emitter is a loop over an explicit stack of frames (containers being built, references being resolved,
 * siblings being emitted), so neither the nesting of a document nor the length of a reference chain is limited
 * by the call stack.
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

  /** `parseRef` memoised per (document, ref). */
  const parsedRefs = new Map<string, Map<string, ParsedRef>>()
  const parse = (ref: string, document: string): ParsedRef => {
    let byRef = parsedRefs.get(document)
    if (!byRef) {
      byRef = new Map()
      parsedRefs.set(document, byRef)
    }
    let parsed = byRef.get(ref)
    if (!parsed) {
      parsed = parseRef(ref, document)
      byRef.set(ref, parsed)
    }
    return parsed
  }

  // raw ancestors of every reference site: a subtree outside them has no `$ref` and is shared with the
  // input as is (structural sharing); identity, no string keys
  const dirty = new WeakSet<object>()
  let complete = true
  /**
   * Marks the raw containers on the way to `base + tokens`; false when the location is not addressable. The walk
   * along the base (the owner's location, shared by all its sites) is done once per owner.
   */
  const bases = new Map<
    Target | null,
    { cur: unknown; done: boolean | undefined }
  >()
  const walkBase = (
    owner: Target | null,
    document: string,
    base: readonly string[],
  ) => {
    let known = bases.get(owner)
    if (known) return known
    let cur: unknown = graph.documentOf(document)
    let done: boolean | undefined
    for (let i = 0; i < base.length; i++) {
      /* v8 ignore next -- a location of a site runs through containers to the site's node (an object) */
      if (!isObject(cur)) {
        done = true
        break
      }
      dirty.add(cur)
      if (!Object.hasOwn(cur, base[i])) {
        done = false
        break
      }
      cur = (cur as Record<string, unknown>)[base[i]]
    }
    known = { cur, done }
    bases.set(owner, known)
    return known
  }
  const markDirty = (
    owner: Target | null,
    document: string,
    base: readonly string[],
    tokens: readonly string[],
  ): boolean => {
    const start = walkBase(owner, document, base)
    if (start.done !== undefined) return start.done
    let cur = start.cur
    for (let i = 0; ; i++) {
      /* v8 ignore next -- a location of a site runs through containers to the site's node (an object) */
      if (!isObject(cur)) return true
      dirty.add(cur)
      if (i === tokens.length) return true
      if (!Object.hasOwn(cur, tokens[i])) return false
      cur = (cur as Record<string, unknown>)[tokens[i]]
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
    if (!markDirty(owner, site.document, base, site.tokens)) {
      complete = false // not addressable structurally: disable sharing for safety
    }
    const parsed = parse(site.ref, site.document)
    if (!parsed.tokens || parsed.filePath !== site.document) continue
    const location = [...base, ...site.tokens]
    if (isPrefix(parsed.tokens, location) || parsed.tokens.length === 0)
      continue
    stemOf(site.document).addSite(location, parsed.tokens)
  }

  /** Raw node at `tokens` in the document of `ctx`; `crossed` when the walk passes through a `$ref` node. */
  const rawAt = (ctx: Ctx, tokens: readonly string[]): Raw => {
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
  /** `rawAt` for a parsed local reference, memoised on the parsed reference (its document is the context's). */
  const rawCache = new WeakMap<ParsedRef, Raw>()
  const rawOfRef = (ctx: Ctx, parsed: ParsedRef): Raw => {
    let raw = rawCache.get(parsed)
    if (!raw) {
      raw = rawAt(ctx, parsed.tokens as string[])
      rawCache.set(parsed, raw)
    }
    return raw
  }

  /** `$ref` nodes being resolved (alias chains): a repeat is a pure reference loop. */
  const resolving = new Set<object>()
  const reported = new WeakSet<object>()
  // Document stacks are interned in a trie (one node per distinct stack), so a context is found without building
  // a key from the whole stack and a chain of n documents costs n nodes instead of n² entries; a document is on a
  // stack when one of its nodes is an ancestor of the stack (jump pointers: log n per check).
  const ROOT_STACK: DocStack = {
    parent: undefined,
    doc: "",
    depth: 0,
    up: [],
    children: undefined,
    contexts: undefined,
  }
  const occurrences = new Map<string, DocStack[]>()
  const push = (stack: DocStack, doc: string): DocStack => {
    const children = (stack.children ??= new Map())
    let child = children.get(doc)
    if (!child) {
      const up = [stack]
      for (let k = 0; up[k].up.length > k; k++) up.push(up[k].up[k])
      child = {
        parent: stack,
        doc,
        depth: stack.depth + 1,
        up,
        children: undefined,
        contexts: undefined,
      }
      children.set(doc, child)
      let list = occurrences.get(doc)
      if (!list) {
        list = []
        occurrences.set(doc, list)
      }
      list.push(child)
    }
    return child
  }
  const ancestorAt = (stack: DocStack, depth: number): DocStack => {
    let node = stack
    let climb = node.depth - depth
    for (let k = 0; climb > 0; k++, climb >>= 1) {
      if (climb & 1) node = node.up[k]
    }
    return node
  }
  const onStack = (stack: DocStack, doc: string): boolean => {
    const list = occurrences.get(doc)
    if (!list) return false
    for (const node of list) {
      if (node.depth <= stack.depth && ancestorAt(stack, node.depth) === node)
        return true
    }
    return false
  }
  const ctxFor = (document: string, stack: DocStack): Ctx => {
    const contexts = (stack.contexts ??= new Map())
    let c = contexts.get(document)
    if (!c) {
      c = {
        document,
        stack,
        memo: undefined,
        active: undefined,
        refs: undefined,
      }
      contexts.set(document, c)
    }
    return c
  }
  /** The context of `document` with the stack of `ctx`. */
  const sameStack = (ctx: Ctx, document: string): Ctx =>
    ctxFor(document, ctx.stack)
  /** The context of `document` entered by an external reference from `ctx`. */
  const entered = (ctx: Ctx, document: string): Ctx =>
    ctxFor(
      document,
      ctx.document === entryDocument && ctx.stack.depth === 0
        ? ctx.stack
        : push(ctx.stack, ctx.document),
    )
  const memoOf = (ctx: Ctx) => (ctx.memo ??= new WeakMap())
  const activeOf = (ctx: Ctx) => (ctx.active ??= new Set())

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
    // oxlint-disable-next-line unicorn/no-new-array -- preallocated, filled by index
    const out: string[] = new Array(loc.depth)
    for (let l: Loc | null = loc; l && l.depth > 0; l = l.parent)
      out[l.depth - 1] = l.tok
    return out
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

  /**
   * Reference memo. In 1.1.0 every occurrence of a reference re-resolved its whole `$ref` chain, so a chain of n
   * definitions cost n² hops. A resolution is memoised when nothing in it depended on the state of the traversal
   * (no cycle decision, no pure loop, no reference unknown to the graph: `epoch` counts those events) and its value
   * is not a new object (no siblings); it is reused while the raw value at the end of its chain is not being built
   * and no siblings or links are being emitted (`guarded`), the only states in which resolving it again could give
   * another result.
   */
  let epoch = 0
  let guarded = 0
  let lastFinal: object | undefined
  let lastFresh = false // the value just delivered is a new object per occurrence (siblings merged in)

  const siteOf = (node: RefNode, document: string): Site | undefined => {
    const site = graph.siteOf(node)
    if (site) return site
    epoch++
    return graph.lookupRef(document, node.$ref)
  }

  /** Calls `onCycle`; "link" is returned as is for the caller to build the target. */
  const cycleDecision = (
    kind: CycleKind,
    node: RefNode,
    site: Site | undefined,
    out: Out | null,
    ctx: Ctx,
  ): CycleDecision | void => {
    if (!hooks?.onCycle) return undefined
    const info: CycleInfo = {
      kind,
      ref: node.$ref,
      site: site as Site,
      target: site?.target as Target,
    }
    return hooks.onCycle(node.$ref, userCtx(out, node, ctx.document), info)
  }

  const isActive = (ctx: Ctx, raw: Raw) =>
    raw.found && isObject(raw.value) && activeOf(ctx).has(raw.value as object)

  const stack: Frame[] = []

  /**
   * Output for a raw node: the value itself, or `PUSHED` when a frame was pushed that delivers it. Primitives,
   * literals, clean subtrees and memoised nodes never push.
   */
  const build = (
    node: unknown,
    loc: Loc,
    out: Out | null,
    ctx: Ctx,
  ): unknown => {
    if (!isObject(node)) return node
    if (graph.isLiteral(node)) return node
    if (isRefNode(node)) return startResolve(node, loc, out, ctx)
    if (complete && !dirty.has(node)) return node
    const memo = memoOf(ctx)
    const hit = memo.get(node)
    if (hit !== undefined) return hit
    return openContainer(node, loc, out, ctx, memo)
  }

  const openContainer = (
    node: object,
    loc: Loc,
    out: Out | null,
    ctx: Ctx,
    memo: WeakMap<object, unknown>,
  ): typeof PUSHED => {
    const active = activeOf(ctx)
    const isArr = Array.isArray(node)
    const result: Record<string, unknown> | unknown[] = isArr ? [] : {}
    memo.set(node, result)
    active.add(node)
    stack.push({
      kind: CONTAINER,
      node: node as Record<string, unknown> | unknown[],
      loc,
      out,
      ctx,
      result,
      keys: isArr ? undefined : Object.keys(node),
      i: 0,
      memo,
      active,
    })
    return PUSHED
  }

  /** Output for a target pointer (`MISSING` when it does not exist), or `PUSHED`. */
  const atPointer = (
    ctx: Ctx,
    tokens: readonly string[],
    out: Out | null,
    raw: Raw = rawAt(ctx, tokens),
  ): unknown => {
    if (!raw.found) return MISSING
    const value = raw.value
    // a pointer that crosses a `$ref` node addresses its raw members (the content of a `$ref` node is
    // never crawled), so the value is returned raw
    if (raw.crossed) {
      lastFinal = isObject(value) ? value : undefined
      lastFresh = false
      return value
    }
    if (isRefNode(value) && !graph.isLiteral(value)) {
      const known = ctx.refs?.get(value)
      if (
        known !== undefined &&
        known.tokens === tokens &&
        guarded === 0 &&
        !(known.final && ctx.active?.has(known.final))
      ) {
        lastFinal = known.final
        lastFresh = false
        return known.value
      }
      const result = startResolve(value, locAt(tokens), out, ctx)
      if (result === PUSHED) {
        ;(stack[stack.length - 1] as ResolveFrame).memo = tokens
      } else {
        lastFinal = undefined
        lastFresh = false
      }
      return result
    }
    lastFinal = isObject(value) ? value : undefined
    lastFresh = false
    return build(value, locAt(tokens), out, ctx)
  }

  const startResolve = (
    node: RefNode,
    loc: Loc,
    out: Out | null,
    ctx: Ctx,
  ): unknown => {
    const start = epoch
    const site = siteOf(node, ctx.document)
    if (site?.error?.type === "cycle-without-content" || resolving.has(node)) {
      epoch++
      reportError(site, node, out, ctx.document)
      return node
    }
    resolving.add(node)
    stack.push({
      kind: RESOLVE,
      node,
      loc,
      out,
      ctx,
      site,
      phase: R_START,
      memo: undefined,
      epoch: start,
      siblings: false,
      final: undefined,
    })
    return PUSHED
  }

  /** The value of a reference with its siblings, or `PUSHED` (a siblings frame). */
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
    ;(stack[stack.length - 1] as ResolveFrame).siblings = true
    guarded++
    stack.push({
      kind: SIBLINGS,
      node,
      value,
      siblings,
      keys: Object.keys(siblings),
      i: 0,
      emitted: {},
      loc,
      out,
      ctx,
    })
    return PUSHED
  }

  /** Continues a reference after a call: `PUSHED` keeps it waiting, any other value is its result. */
  const then = (
    frame: ResolveFrame,
    value: unknown,
    phase: number,
  ): unknown => {
    if (value === PUSHED) {
      frame.phase = phase
      return PUSHED
    }
    return resumeResolve(frame, value, phase)
  }

  const resumeResolve = (
    frame: ResolveFrame,
    input: unknown,
    phase: number,
  ): unknown => {
    const { node, site, loc, out, ctx } = frame
    switch (phase) {
      case R_LOCAL_HIT:
        frame.final = lastFinal
        frame.siblings ||= lastFresh
        if (site?.error && !failedRaw) {
          reportError(site, node, out, ctx.document)
          return node
        }
        return then(frame, withSiblings(node, input, loc, out, ctx), R_FINAL)
      case R_TARGET:
        frame.final = lastFinal
        frame.siblings ||= lastFresh
        return then(
          frame,
          withSiblings(
            node,
            /* v8 ignore next -- defensive: a graph target the raw document lacks */
            input === MISSING ? undefined : input,
            loc,
            out,
            ctx,
          ),
          R_FINAL,
        )
      case R_LINK:
        guarded--
        /* v8 ignore next -- defensive: an ancestor or a stem target exists in the raw document */
        return input === MISSING ? undefined : input
      case R_LINK_DOCUMENT:
        guarded--
        return input === MISSING ? node : input
      default:
        return input
    }
  }

  /** Applies a cycle decision; "link" builds the target (`R_LINK*` continues). */
  const decide = (
    frame: ResolveFrame,
    kind: CycleKind,
    link: () => unknown,
    phase: number,
  ): unknown => {
    epoch++
    const decision = cycleDecision(
      kind,
      frame.node,
      frame.site,
      frame.out,
      frame.ctx,
    )
    if (decision === undefined || decision === "keep" || decision === "pointer")
      return frame.node
    if (decision === "link") {
      guarded++
      const value = then(frame, link(), phase)
      if (value !== PUSHED) guarded--
      return value
    }
    return (decision as { value: unknown }).value
  }

  const startResolveFrame = (frame: ResolveFrame): unknown => {
    const { node, site, loc, out, ctx } = frame
    const parsed = parse(node.$ref, ctx.document)
    if (!parsed.tokens) {
      reportError(site, node, out, ctx.document)
      return node
    }
    const tokens = parsed.tokens
    if (parsed.filePath === ctx.document) {
      const location = tokensOf(loc)
      // local reference: ancestral sites (and "#") are never substituted
      if (tokens.length === 0 || isPrefix(tokens, location)) {
        return decide(
          frame,
          "ancestor",
          () => atPointer(ctx, tokens, out),
          R_LINK,
        )
      }
      const raw = rawOfRef(ctx, parsed)
      if (
        stems.get(ctx.document)?.isCircular(location, tokens) ||
        isActive(ctx, raw)
      ) {
        return decide(
          frame,
          "stem",
          () => atPointer(ctx, tokens, out, raw),
          R_LINK,
        )
      }
      const hit = atPointer(ctx, tokens, out, raw)
      if (hit !== MISSING) return then(frame, hit, R_LOCAL_HIT)
      // the pointer leaves the raw document through a `$ref`: follow the graph's resolution
      const target = site?.target
      if (target && !site?.error) {
        return then(
          frame,
          atPointer(sameStack(ctx, target.document), target.tokens, out),
          R_TARGET,
        )
      }
      reportError(site, node, out, ctx.document)
      return node
    }
    // external reference: the document stack decides (runner.js `lookupAndResolveUri`)
    if (onStack(ctx.stack, parsed.filePath)) {
      return decide(
        frame,
        "document",
        () => atPointer(sameStack(ctx, parsed.filePath), tokens, out),
        R_LINK_DOCUMENT,
      )
    }
    if (site?.error || graph.documentOf(parsed.filePath) === undefined) {
      reportError(site, node, out, ctx.document)
      return node
    }
    const child = entered(ctx, parsed.filePath)
    const hit = atPointer(child, tokens, out)
    if (hit === MISSING) {
      // the pointer leaves the raw document through a `$ref`: the graph resolved it (a site without an error has
      // a target)
      const target = (site as Site).target as Target
      return then(
        frame,
        atPointer(sameStack(child, target.document), target.tokens, out),
        R_TARGET,
      )
    }
    return then(frame, hit, R_TARGET)
  }

  /** Builds the children of a container from index `frame.i`; `PUSHED` when a child frame was pushed. */
  const runContainer = (frame: ContainerFrame): unknown => {
    const { node, keys, result, ctx, memo } = frame
    const length = keys ? keys.length : (node as unknown[]).length
    while (frame.i < length) {
      const key = keys ? keys[frame.i] : frame.i
      const child = (node as Record<string | number, unknown>)[key]
      let value: unknown = child
      if (isObject(child) && !graph.isLiteral(child)) {
        if (isRefNode(child)) {
          value = startResolve(
            child,
            childLoc(frame.loc, String(key)),
            { parent: frame.out, tok: key },
            ctx,
          )
        } else if (!complete || dirty.has(child)) {
          const hit = memo.get(child)
          value =
            hit !== undefined
              ? hit
              : openContainer(
                  child,
                  childLoc(frame.loc, String(key)),
                  { parent: frame.out, tok: key },
                  ctx,
                  memo,
                )
        }
      }
      if (value === PUSHED) return PUSHED
      assign(frame, value)
    }
    frame.active.delete(node)
    return result
  }

  const assign = (frame: ContainerFrame, value: unknown): void => {
    if (frame.keys) {
      setOwn(
        frame.result as Record<string, unknown>,
        frame.keys[frame.i],
        value,
      )
    } else {
      ;(frame.result as unknown[])[frame.i] = value
    }
    frame.i++
  }

  const runSiblings = (frame: SiblingsFrame): unknown => {
    const { siblings, keys, emitted, loc, out, ctx } = frame
    while (frame.i < keys.length) {
      const k = keys[frame.i]
      const value = build(
        siblings[k],
        childLoc(loc, k),
        { parent: out, tok: k },
        ctx,
      )
      if (value === PUSHED) return PUSHED
      setOwn(emitted, k, value)
      frame.i++
    }
    guarded--
    const value = frame.value
    if (strategy === "allOf") return { allOf: [value, emitted] }
    if (!isObject(value) || Array.isArray(value)) return value
    return mergeValues({ ...(value as Record<string, unknown>) }, emitted)
  }

  /** Runs the frame on top of the stack (`input`: the value its last call delivered, `undefined` on entry). */
  const run = (frame: Frame, input: unknown, resumed: boolean): unknown => {
    switch (frame.kind) {
      case CONTAINER:
        if (resumed) assign(frame, input)
        return runContainer(frame)
      case SIBLINGS:
        if (resumed) {
          setOwn(frame.emitted, frame.keys[frame.i], input)
          frame.i++
        }
        return runSiblings(frame)
      default: {
        const value = resumed
          ? resumeResolve(frame, input, frame.phase)
          : startResolveFrame(frame)
        if (value !== PUSHED) {
          resolving.delete(frame.node)
          if (frame.memo && frame.epoch === epoch && !frame.siblings) {
            ;(frame.ctx.refs ??= new WeakMap()).set(frame.node, {
              tokens: frame.memo,
              value,
              final: frame.final,
            })
          }
        }
        return value
      }
    }
  }

  const rootCtx = ctxFor(entryDocument, ROOT_STACK)
  let value = build(graph.rootNode, locAt(graph.rootTokens), null, rootCtx)
  if (value !== PUSHED) return value as JsonNode
  let resumed = false
  while (true) {
    const frame = stack[stack.length - 1]
    value = run(frame, value, resumed)
    if (value === PUSHED) {
      resumed = false
      value = undefined
      continue
    }
    // the frame is done: deliver its value to the frame below
    stack.pop()
    lastFresh = frame.kind === RESOLVE && frame.siblings
    lastFinal =
      frame.kind === CONTAINER
        ? frame.node
        : frame.kind === RESOLVE
          ? frame.final
          : undefined
    if (!stack.length) return value as JsonNode
    resumed = true
  }
}
