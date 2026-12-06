import { isObject, syncCrawl } from "json-crawl"
import type { RefErrorDetail } from "./errors"
import { isArrayIndex, type ParsedRef, toKey } from "./ref"
import type { DocumentSource } from "./resolver"
import type { DefinitionPointer, RefMapRule, RefMapRules } from "./types"
import { isUnsafeKey, mergeValues, parseRef, setOwn } from "./utils"

/** A location in a loaded document. */
export interface SourceRef {
  document: string
  tokens: string[]
}

/** A reference site: a `$ref` member or a string-valued reference location. */
export interface Site {
  index: number // discovery order
  kind: "ref" | "string"
  owner: Target | null // target whose node was being crawled (null → root)
  tokens: string[] // path of the site inside the owner node
  node: object | null // the `$ref` node (kind "ref")
  parent: object | null // parent object (kind "string")
  key: string // key in parent (kind "string")
  ref: string // `$ref` as written
  normalized: string // canonical reference string
  document: string // document the site belongs to
  siblings: Record<string, unknown> | null // own members next to `$ref`
  immediate?: SourceRef // location the written pointer addresses structurally (undefined when it walks through a `$ref`)
  rules: RefMapRules | undefined // rules at the site
  container: DefinitionPointer | undefined // `rules["#"]`
  wave: number
  target?: Target
  error?: RefErrorDetail
}

/** A resolved reference target (one per canonical location). */
export interface Target {
  key: string
  document: string
  tokens: string[]
  node: unknown
  canonical: boolean // false when synthesised by merging `$ref` siblings on the way
  sites: Site[]
  wave: number
  rules: RefMapRules | undefined
  container: DefinitionPointer | undefined
}

export type Resolution =
  | {
      kind: "found"
      document: string
      tokens: string[]
      value: unknown
      canonical: boolean
      crossed: boolean // a `$ref` node was followed before the last token (the written pointer is not structural)
    }
  | { kind: "pending"; document: string }
  | { kind: "error"; detail: RefErrorDetail }
  | { kind: "cycle"; head: SourceRef; members: string[] } // members: keys of the references on the loop

export interface ReferenceGraph {
  entry: string
  rootDocument: string // document holding the root node
  rootTokens: string[] // location of the root node in that document
  rootNode: unknown
  rootTarget: Target | undefined // canonical target of the root node (alias chains collapsed)
  rules: RefMapRules | undefined
  sites: Site[]
  targets: Map<string, Target>
  errors: RefErrorDetail[]
  siteOf(node: object): Site | undefined
  /** The node is the value of a literal location (data: its `$ref` members are not references). */
  isLiteral(node: object): boolean
  stringSiteOf(parent: object, key: string): Site | undefined
  /** Resolves a reference met outside the crawled graph (synthetic nodes); creates the target if needed. */
  lookupRef(document: string, ref: string): Site
  /** Resolves a location in a loaded document (alias chains collapsed). */
  resolve(document: string, tokens: string[], collapse?: boolean): Resolution
  documentOf(id: string): unknown
}

const isRefNode = (
  value: unknown,
): value is Record<string, unknown> & { $ref: string } =>
  isObject(value) &&
  !Array.isArray(value) &&
  typeof value.$ref === "string" &&
  Object.hasOwn(value, "$ref")

const siblingsOf = (
  node: Record<string, unknown>,
): Record<string, unknown> | null => {
  let siblings: Record<string, unknown> | null = null
  for (const key of Object.keys(node)) {
    if (key !== "$ref") {
      if (!siblings) {
        siblings = {}
      }
      setOwn(siblings, key, node[key])
    }
  }
  return siblings
}

const DONE = { done: true }

const START = 0
const WALKING = 1
/** `advance` needs the resolution of the `$ref` node in `frame.value`. */
const CALL = Symbol("call")
const MISSING = Symbol("missing")

/** A suspended resolution: its stack (the top walk waits for a document) and its guard. */
interface Continuation {
  stack: WalkFrame[]
  guard: Set<string>
  useMemo: boolean
  logged: number // memoised keys when it was suspended
}

/** One pointer walk on the resolution stack. */
interface WalkFrame {
  key: string | undefined // guard key of the reference this walk resolves (undefined: a top-level walk)
  document: string
  tokens: string[]
  ref: string
  collapse: boolean
  state: typeof START | typeof WALKING
  value: unknown
  curDocument: string
  location: string[]
  owned: boolean // `location` was created by this walk (appending in place is safe)
  canonical: boolean
  crossed: boolean
  i: number
  siblings: Record<string, unknown> | null // siblings of the `$ref` node waiting for its resolution
  hit: boolean // the guard was met somewhere below this walk
}

const openWalk = (
  key: string | undefined,
  document: string,
  tokens: string[],
  ref: string,
  collapse: boolean,
): WalkFrame => ({
  key,
  document,
  tokens,
  ref,
  collapse,
  state: START,
  value: undefined,
  curDocument: document,
  location: [],
  owned: true,
  canonical: true,
  crossed: false,
  i: 0,
  siblings: null,
  hit: false,
})

const isWalkFrame = (value: Resolution | WalkFrame): value is WalkFrame =>
  "collapse" in value

/** Appends a token to the walk's location; a location shared with an inner result is copied first. */
const appendToken = (frame: WalkFrame, token: string): void => {
  if (!frame.owned) {
    frame.location = frame.location.slice()
    frame.owned = true
  }
  frame.location.push(token)
}

/** Continues the walk at the target an inner reference resolved to. */
const followInner = (
  frame: WalkFrame,
  inner: Resolution & { kind: "found" },
): void => {
  frame.value = inner.value
  frame.curDocument = inner.document
  frame.location = inner.tokens
  frame.owned = false
  frame.canonical = frame.canonical && inner.canonical
}

/**
 * One pointer token without following `$ref` nodes (as `walkTokens`): own properties only, array indexes
 * `0 | [1-9][0-9]*` below the length.
 */
const childAt = (node: unknown, token: string): unknown => {
  if (Array.isArray(node)) {
    return isArrayIndex(token) && Number(token) < node.length
      ? node[Number(token)]
      : MISSING
  }
  return isObject(node) && !isUnsafeKey(token) && Object.hasOwn(node, token)
    ? node[token]
    : MISSING
}

export class GraphBuilder {
  public sites: Site[] = []
  public targets = new Map<string, Target>()
  public errors: RefErrorDetail[] = []
  private siteByNode = new WeakMap<object, Site>()
  private stringSites = new WeakMap<object, Map<string, Site>>()
  private visited = new WeakSet<object>()
  private literal = new WeakSet<object>()
  private unresolved: Site[] = []
  private parsed = new Map<string, Map<string, ParsedRef>>()
  private memo = new Map<string, Resolution>() // reference key → resolution found without meeting the guard
  private ownErrors = new Set<string>() // keys whose memoised error comes from their own walk
  private suspended = new WeakMap<Resolution, Continuation>() // pending result → its stack
  private waiting = new Map<Site, Continuation>() // site → the stack its resolution waits on
  private memoLog: string[] = [] // memoised keys in insertion order
  public rootDocument = ""
  public rootTokens: string[] = []

  constructor(
    private source: DocumentSource,
    private literals = true,
  ) {}

  // ---------------------------------------------------------------------------
  // resolution

  /** `parseRef` memoised per (document, ref) — the same reference string is usually written many times. */
  public parse(ref: string, fromDocument: string): ParsedRef {
    let byRef = this.parsed.get(fromDocument)
    if (!byRef) {
      byRef = new Map()
      this.parsed.set(fromDocument, byRef)
    }
    let parsed = byRef.get(ref)
    if (!parsed) {
      parsed = parseRef(ref, fromDocument)
      if (parsed.tokens) {
        parsed.key = toKey(parsed.filePath, parsed.tokens)
      }
      byRef.set(ref, parsed)
    }
    return parsed
  }

  public resolveRef(
    fromDocument: string,
    ref: string,
    guard: Set<string>,
    collapse: boolean,
  ): Resolution {
    return this.run(undefined, fromDocument, ref, guard, collapse)
  }

  public walk(
    document: string,
    tokens: string[],
    ref: string,
    guard: Set<string>,
    collapse: boolean,
  ): Resolution {
    return this.run(
      openWalk(undefined, document, tokens, ref, collapse),
      document,
      ref,
      guard,
      collapse,
    )
  }

  /**
   * Resolution driver: the walk of a pointer and the `$ref` nodes it meets are frames on an explicit stack (no
   * recursion along `$ref` chains). `first` is a top-level walk, or `undefined` to resolve `ref` from `fromDocument`.
   *
   * A reference resolved without meeting the guard anywhere below it is memoised by its key: such a result is the
   * one a fresh guard gives, and every key on the stack is one without a memoised result, so it is valid under any
   * guard built here. Callers that pass their own non-empty guard do not use the memo.
   */
  private run(
    first: WalkFrame | undefined,
    fromDocument: string,
    ref: string,
    guard: Set<string>,
    collapse: boolean,
  ): Resolution {
    const useMemo = guard.size === 0
    const stack: WalkFrame[] = []
    if (first) {
      stack.push(first)
    } else {
      const entered = this.enter(fromDocument, ref, guard, collapse, useMemo)
      if (!isWalkFrame(entered)) {
        return entered
      }
      stack.push(entered)
    }
    return this.drive(stack, guard, useMemo)
  }

  /**
   * Runs the resolution stack to its end. When `suspend` is set (graph discovery), a walk that waits for a document
   * keeps its stack as the continuation of the pending result, so the resolution resumes there once the document is
   * loaded instead of walking the whole chain again (a chain through n documents loaded one by one cost n² hops).
   */
  private drive(
    stack: WalkFrame[],
    guard: Set<string>,
    useMemo: boolean,
    suspend = false,
  ): Resolution {
    let result: Resolution | undefined
    while (true) {
      const frame = stack[stack.length - 1]
      const step = this.advance(frame, result)
      result = undefined
      if (step === CALL) {
        const value = frame.value as Record<string, unknown> & { $ref: string }
        const entered = this.enter(
          frame.curDocument,
          value.$ref,
          guard,
          true,
          useMemo,
        )
        if (isWalkFrame(entered)) {
          stack.push(entered)
        } else {
          if (entered.kind === "cycle") {
            frame.hit = true
          }
          result = entered
        }
        continue
      }
      if (suspend && step.kind === "pending" && frame.state === START) {
        this.suspended.set(step, {
          stack,
          guard,
          useMemo,
          logged: this.memoLog.length,
        })
        return step
      }
      stack.pop()
      if (frame.key !== undefined) {
        guard.delete(frame.key)
        // a merged (non-canonical) value is a new object per resolution: not memoised
        if (
          !frame.hit &&
          step.kind !== "pending" &&
          step.kind !== "cycle" &&
          (step.kind !== "found" || step.canonical)
        ) {
          this.memo.set(frame.key, step)
          this.memoLog.push(frame.key)
          if (step.kind === "error" && step.detail.tokens === frame.tokens) {
            this.ownErrors.add(frame.key)
          }
        }
      }
      if (!stack.length) {
        return step
      }
      if (frame.hit) {
        stack[stack.length - 1].hit = true
      }
      result = step
    }
  }

  /** Starts resolving `ref`: an immediate result, or the frame that walks it (its key added to the guard). */
  private enter(
    fromDocument: string,
    ref: string,
    guard: Set<string>,
    collapse: boolean,
    useMemo: boolean,
  ): Resolution | WalkFrame {
    const parsed = this.parse(ref, fromDocument)
    if (!parsed.tokens) {
      return {
        kind: "error",
        detail: {
          type: "invalid-pointer",
          ref: parsed.normalized,
          document: parsed.filePath,
          tokens: [],
        },
      }
    }
    const key = parsed.key as string
    if (useMemo && collapse) {
      const known = this.memo.get(key)
      if (known) {
        // a fresh resolution builds its own location and error detail: hand out copies
        if (known.kind === "found") {
          return { ...known, tokens: known.tokens.slice() }
        }
        {
          // only found results and errors are memoised
          const detail = { ...(known as { detail: RefErrorDetail }).detail }
          if (detail.type === "invalid-pointer") {
            detail.tokens = [] // created afresh for each invalid pointer
          }
          if (this.ownErrors.has(key)) {
            // the walk of this very reference failed: it reports the reference as written here
            detail.ref = parsed.normalized
            detail.tokens = parsed.tokens
          }
          return { kind: "error", detail }
        }
      }
    }
    if (guard.has(key)) {
      return {
        kind: "cycle",
        head: { document: parsed.filePath, tokens: parsed.tokens },
        members: [...guard],
      }
    }
    guard.add(key)
    return openWalk(
      key,
      parsed.filePath,
      parsed.tokens,
      parsed.normalized,
      collapse,
    )
  }

  /**
   * Runs a walk until it needs the resolution of a `$ref` node (`CALL`, the node is `frame.value`) or ends.
   * `inner` is the resolution the walk waited for.
   */
  private advance(
    frame: WalkFrame,
    inner: Resolution | undefined,
  ): Resolution | typeof CALL {
    const { tokens, collapse } = frame
    if (frame.state === START) {
      frame.state = WALKING
      const loaded = this.source.get(frame.document)
      if (!loaded) {
        frame.state = START // walked again once the document is loaded
        return { kind: "pending", document: frame.document }
      }
      if (loaded.kind === "missing") {
        return {
          kind: "error",
          detail: {
            type: "missing",
            ref: frame.ref,
            document: frame.document,
            tokens,
          },
        }
      }
      if (loaded.kind === "error") {
        return {
          kind: "error",
          detail: {
            type: "error",
            ref: frame.ref,
            document: frame.document,
            tokens,
            cause: loaded.cause,
          },
        }
      }
      if (typeof loaded.value === "string") {
        // text documents (.md) are returned whole, whatever the fragment says
        return {
          kind: "found",
          document: frame.document,
          tokens: [],
          value: loaded.value,
          canonical: true,
          crossed: false,
        }
      }
      frame.value = loaded.value
    }

    let resumed = inner
    while (true) {
      let value = frame.value
      if (
        resumed !== undefined ||
        (isRefNode(value) && (frame.i < tokens.length || collapse))
      ) {
        let siblings: Record<string, unknown> | null
        let res: Resolution
        if (resumed === undefined) {
          siblings = siblingsOf(value as Record<string, unknown>)
          if (frame.i === tokens.length && siblings) {
            break // a `$ref` with content is a target of its own
          }
          frame.siblings = siblings
          return CALL
        }
        res = resumed
        resumed = undefined
        siblings = frame.siblings
        frame.siblings = null
        const i = frame.i
        if (
          res.kind === "cycle" &&
          siblings &&
          i < tokens.length &&
          Object.hasOwn(siblings, tokens[i])
        ) {
          // the `$ref` leads back through this node (e.g. a root `$ref` into its own
          // `definitions`): the sibling member is the only content the token can address
          frame.value = siblings[tokens[i]]
          appendToken(frame, tokens[i])
          frame.i++
          continue
        }
        if (res.kind !== "found") {
          return res
        }
        if (i < tokens.length) {
          frame.crossed = true
        }
        if (!siblings) {
          followInner(frame, res)
          continue
        }
        // `$ref` with siblings crossed on the way: mergeValues semantics
        const token = tokens[i]
        if (Object.hasOwn(siblings, token)) {
          const own = siblings[token]
          const theirs = isObject(res.value) ? res.value[token] : undefined
          if (isObject(own) && isObject(theirs)) {
            frame.value = mergeValues(theirs, own)
            frame.canonical = false
          } else {
            frame.value = own
          }
          appendToken(frame, token)
          frame.i++
          continue
        }
        followInner(frame, res)
        value = frame.value
      }
      if (frame.i >= tokens.length) {
        break
      }
      // walk one token at a time so intermediate `$ref` nodes are followed
      const token = tokens[frame.i]
      const child = childAt(value, token)
      if (child === MISSING) {
        return {
          kind: "error",
          detail: {
            type: "missing",
            ref: frame.ref,
            document: frame.document,
            tokens,
          },
        }
      }
      frame.value = child
      appendToken(frame, token)
      frame.i++
    }

    return {
      kind: "found",
      document: frame.curDocument,
      tokens: frame.location,
      value: frame.value,
      canonical: frame.canonical,
      crossed: frame.crossed,
    }
  }

  // ---------------------------------------------------------------------------
  // discovery

  public crawl(
    owner: Target | null,
    node: unknown,
    document: string,
    rules: RefMapRules | undefined,
  ): void {
    if (!isObject(node)) {
      return
    }
    const wave = owner ? owner.wave + 1 : 0
    // one reused context per crawl (json-crawl 1.3): nothing is allocated for nodes that are not reference sites
    syncCrawl<object, RefMapRule>(
      node,
      (ctx) => {
        const value = ctx.value
        const rules = ctx.rules as RefMapRule | undefined
        if (this.literals && rules?.literal) {
          if (isObject(value)) {
            this.literal.add(value)
          }
          return DONE
        }
        if (isObject(value)) {
          if (this.visited.has(value)) {
            return DONE
          }
          this.visited.add(value)
          if (isRefNode(value)) {
            const site = this.createSite({
              kind: "ref",
              owner,
              tokens: ctx.path.map(String),
              node: value,
              parent: null,
              key: "",
              ref: value.$ref,
              document,
              siblings: siblingsOf(value),
              rules: ctx.rules as RefMapRules | undefined,
              wave,
            })
            this.siteByNode.set(value, site)
          }
          return undefined
        }
        const parent = ctx.parent
        if (
          typeof value === "string" &&
          isObject(parent) &&
          rules &&
          rules.refs === "string"
        ) {
          const key = String(ctx.key) // a string site has a parent
          const site = this.createSite({
            kind: "string",
            owner,
            tokens: ctx.path.map(String),
            node: null,
            parent,
            key,
            ref: value,
            document,
            siblings: null,
            rules: ctx.rules as RefMapRules | undefined,
            wave,
          })
          let byKey = this.stringSites.get(parent)
          if (!byKey) {
            byKey = new Map()
            this.stringSites.set(parent, byKey)
          }
          byKey.set(key, site)
        }
        return undefined
      },
      { rules, reuseContext: true },
    )
  }

  private createSite(
    init: Omit<Site, "index" | "normalized" | "container">,
  ): Site {
    const site: Site = {
      ...init,
      index: this.sites.length,
      normalized: this.parse(init.ref, init.document).normalized,
      container:
        init.rules && "#" in init.rules
          ? (init.rules["#"] as DefinitionPointer)
          : undefined,
    }
    this.sites.push(site)
    this.unresolved.push(site)
    return site
  }

  private resolveSite(site: Site): Resolution {
    const waiting = this.waiting.get(site)
    if (waiting) {
      this.waiting.delete(site)
      // a key memoised meanwhile by another resolution may lie on the suspended stack: resolve afresh then
      if (this.unchanged(waiting)) {
        return this.keep(
          site,
          this.drive(waiting.stack, waiting.guard, waiting.useMemo, true),
        )
      }
    }
    const guard = new Set<string>()
    const entered = this.enter(site.document, site.ref, guard, true, true)
    if (!isWalkFrame(entered)) {
      return entered
    }
    return this.keep(site, this.drive([entered], guard, true, true))
  }

  /** No key on the suspended stack was memoised since it was suspended (checks the smaller of the two sets). */
  private unchanged(waiting: Continuation): boolean {
    const added = this.memoLog.length - waiting.logged
    if (added <= waiting.guard.size) {
      for (let i = waiting.logged; i < this.memoLog.length; i++) {
        if (waiting.guard.has(this.memoLog[i])) {
          return false
        }
      }
      return true
    }
    for (const key of waiting.guard) {
      if (this.memo.has(key)) {
        return false
      }
    }
    return true
  }

  /** Keeps the continuation of a pending resolution for the site. */
  private keep(site: Site, result: Resolution): Resolution {
    if (result.kind === "pending") {
      // a pending result of a site resolution always comes with its stack
      this.waiting.set(site, this.suspended.get(result) as Continuation)
      this.suspended.delete(result)
    }
    return result
  }

  private finalizeSite(
    site: Site,
    result: Exclude<Resolution, { kind: "pending" }>,
  ): void {
    if (result.kind === "error") {
      site.error = result.detail
      this.errors.push(result.detail)
      return
    }
    if (result.kind === "cycle") {
      site.error = {
        type: "cycle-without-content",
        ref: site.normalized,
        document: result.head.document,
        tokens: result.head.tokens,
        members: result.members,
      }
      this.errors.push(site.error)
      return
    }
    if (!result.crossed) {
      // a found reference has a valid pointer
      const parsed = this.parse(site.ref, site.document)
      site.immediate = {
        document: parsed.filePath,
        tokens: parsed.tokens as string[],
      }
    }
    const key = result.canonical
      ? toKey(result.document, result.tokens)
      : `${site.normalized}#synthetic`
    let target = this.targets.get(key)
    const isNew = !target
    if (!target) {
      target = {
        key,
        document: result.document,
        tokens: result.tokens,
        node: result.value,
        canonical: result.canonical,
        sites: [],
        wave: site.wave,
        rules: site.rules,
        container: site.container,
      }
      this.targets.set(key, target)
    } else if (!target.container && site.container) {
      target.container = site.container
    }
    target.sites.push(site)
    site.target = target
    if (isNew) {
      this.crawl(target, target.node, target.document, site.rules)
    }
  }

  /**
   * Resolves every discovered site that can be resolved with the documents loaded so far
   * and crawls newly found targets. Returns the ids of documents that still have to be loaded.
   */
  public step(): Set<string> {
    const needed = new Set<string>()
    const pending: Site[] = []
    let list = this.unresolved
    this.unresolved = []
    while (list.length) {
      for (const site of list) {
        const result = this.resolveSite(site)
        if (result.kind === "pending") {
          needed.add(result.document)
          pending.push(site)
        } else {
          this.finalizeSite(site, result)
        }
      }
      list = this.unresolved
      this.unresolved = []
    }
    this.unresolved = pending
    return needed
  }

  /** Marks sites that still wait for documents (sync mode / emit time) as missing. */
  public failPending(): void {
    this.waiting.clear()
    for (const site of this.unresolved) {
      const parsed = this.parse(site.ref, site.document)
      site.error = {
        type: "missing",
        ref: site.normalized,
        document: parsed.filePath,
        tokens: parsed.tokens as string[], // a pending reference has a valid pointer
      }
      this.errors.push(site.error)
    }
    this.unresolved = []
  }

  public finish(
    entry: string,
    rootDocument: string,
    rootTokens: string[],
    rootNode: unknown,
    rootTarget: Target | undefined,
    rules: RefMapRules | undefined,
  ): ReferenceGraph {
    this.failPending()
    return {
      entry,
      rootDocument,
      rootTokens,
      rootNode,
      rootTarget,
      rules,
      sites: this.sites,
      targets: this.targets,
      errors: this.errors,
      siteOf: (node) => this.siteByNode.get(node),
      isLiteral: (node) => this.literal.has(node),
      stringSiteOf: (parent, key) => this.stringSites.get(parent)?.get(key),
      lookupRef: (document, ref) => this.lookupRef(document, ref),
      resolve: (document, tokens, collapse = true) =>
        this.walk(
          document,
          tokens,
          toKey(document, tokens),
          new Set(),
          collapse,
        ),
      documentOf: (id) => {
        const loaded = this.source.get(id)
        return loaded?.kind === "found" ? loaded.value : undefined
      },
    }
  }

  private lookupRef(document: string, ref: string): Site {
    const site = this.createSite({
      kind: "ref",
      owner: null,
      tokens: [],
      node: null,
      parent: null,
      key: "",
      ref,
      document,
      siblings: null,
      rules: undefined,
      wave: 0,
    })
    this.step()
    this.failPending()
    return site
  }

  /** Canonical target for a location (creating it when needed). */
  public targetFor(document: string, tokens: string[]): Target | undefined {
    const result = this.walk(
      document,
      tokens,
      toKey(document, tokens),
      new Set(),
      true,
    )
    if (result.kind !== "found") {
      return undefined
    }
    const key = result.canonical
      ? toKey(result.document, result.tokens)
      : `${toKey(document, tokens)}#synthetic`
    let target = this.targets.get(key)
    if (!target) {
      target = {
        key,
        document: result.document,
        tokens: result.tokens,
        node: result.value,
        canonical: result.canonical,
        sites: [],
        wave: 0,
        rules: undefined,
        container: undefined,
      }
      this.targets.set(key, target)
    }
    return target
  }

  public setRoot(document: string, tokens: string[]): void {
    this.rootDocument = document
    this.rootTokens = tokens
  }
}
