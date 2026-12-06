import { isObject } from "json-crawl"
import type { RefErrorDetail } from "./errors"
import { isArrayIndex, normalizeDocumentId } from "./ref"
import type { JsonNode } from "./types"
import { isUnsafeKey, mergeValues, parseRef } from "./utils"

export type Resolver = (sourcePath: string) => Promise<object> | object

export interface ResolverPointer {
  filePath: string
  value?: JsonNode
  found: boolean // disambiguates falsy values from "not found"
}

/** Result of loading a document through the user resolver. */
export type LoadResult =
  | { kind: "found"; value: unknown }
  | { kind: "missing" }
  | { kind: "error"; cause: unknown }

/** Result of walking pointer tokens inside a loaded value. */
export type WalkResult =
  | { kind: "found"; value: unknown }
  | { kind: "missing"; depth: number }

/**
 * Walks `tokens` inside `value` without following `$ref` nodes.
 * Only own properties are visited (RFC 6901 §4) and array indexes are validated
 * against `0 | [1-9][0-9]*`.
 */
export const walkTokens = (
  value: unknown,
  tokens: ReadonlyArray<string>,
  start = 0,
): WalkResult => {
  let node = value
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i]
    if (Array.isArray(node)) {
      if (!isArrayIndex(token) || Number(token) >= node.length) {
        return { kind: "missing", depth: i }
      }
      node = node[Number(token)]
    } else if (
      isObject(node) &&
      !isUnsafeKey(token) &&
      Object.hasOwn(node, token)
    ) {
      node = node[token]
    } else {
      return { kind: "missing", depth: i }
    }
  }
  return { kind: "found", value: node }
}

export interface DocumentSource {
  /** Synchronous lookup of an already loaded document. */
  get(id: string): LoadResult | undefined
}

/**
 * Document loader: one resolver call per document id, concurrent requests share a promise,
 * resolver failures are cached as typed results.
 */
export class DocumentLoader implements DocumentSource {
  private results = new Map<string, LoadResult>()
  private pending = new Map<string, Promise<LoadResult>>()
  private active = 0
  private queue: Array<() => void> = []

  constructor(
    private resolver: Resolver,
    private concurrency = 16,
  ) {}

  public get(id: string): LoadResult | undefined {
    return this.results.get(id)
  }

  public has(id: string): boolean {
    return this.results.has(id)
  }

  public set(id: string, result: LoadResult): void {
    this.results.set(id, result)
  }

  public load(id: string): Promise<LoadResult> {
    const cached = this.results.get(id)
    if (cached) {
      return Promise.resolve(cached)
    }
    const inflight = this.pending.get(id)
    if (inflight) {
      return inflight
    }
    const promise = this.acquire()
      .then(() => this.fetch(id))
      .then((result) => {
        this.results.set(id, result)
        this.pending.delete(id)
        this.release()
        return result
      })
    this.pending.set(id, promise)
    return promise
  }

  public async loadAll(
    ids: Iterable<string>,
    parallel: boolean,
  ): Promise<void> {
    if (parallel) {
      await Promise.all([...ids].map((id) => this.load(id)))
    } else {
      for (const id of ids) {
        await this.load(id)
      }
    }
  }

  private async fetch(id: string): Promise<LoadResult> {
    try {
      const value = await this.resolver(id)
      return value === undefined
        ? { kind: "missing" }
        : { kind: "found", value }
    } catch (cause) {
      return { kind: "error", cause }
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.concurrency) {
      this.active++
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.active++
        resolve()
      })
    })
  }

  private release(): void {
    this.active--
    const next = this.queue.shift()
    if (next) {
      next()
    }
  }
}

/** Synchronous document source over a pre-loaded map (used by `bundleSync`/`dereferenceSync`). */
export class MapDocumentSource implements DocumentSource {
  constructor(private documents: Map<string, unknown>) {}

  public get(id: string): LoadResult {
    if (!this.documents.has(id)) {
      return { kind: "missing" }
    }
    const value = this.documents.get(id)
    return value === undefined ? { kind: "missing" } : { kind: "found", value }
  }
}

export const loadResultError = (
  result: LoadResult,
  ref: string,
  document: string,
  tokens: string[],
): RefErrorDetail | undefined => {
  if (result.kind === "missing") {
    return { type: "missing", ref, document, tokens }
  }
  if (result.kind === "error") {
    return { type: "error", ref, document, tokens, cause: result.cause }
  }
  return undefined
}

/** One pointer walk of `RefResolver.resolvePointer`. */
interface TokenWalk {
  documentId: string
  tokens: string[]
  sibling: object | undefined
  i: number
  value: unknown
  started: boolean
}

/**
 * Ref-aware pointer resolver (public utility). Documents are loaded once; pointers may
 * traverse intermediate `$ref` nodes (siblings of those nodes are merged on the way).
 */
export class RefResolver {
  private loader: DocumentLoader
  private basePath: string

  constructor(basePath: string, resolver: Resolver) {
    this.basePath = normalizeDocumentId(basePath)
    this.loader = new DocumentLoader(resolver)
  }

  public get baseId(): string {
    return this.basePath
  }

  public get documents(): DocumentLoader {
    return this.loader
  }

  public async base(pointer: string = "") {
    const { value } = await this.resolvePointer(pointer, this.basePath)
    return value
  }

  public async resolvePointer(
    pointer: string,
    filePath = "",
    sibling?: object,
  ): Promise<ResolverPointer> {
    const documentId = filePath || this.basePath
    const tokens = parseRef(`#${pointer}`, documentId).tokens
    if (!tokens) {
      return { filePath: documentId, found: false }
    }
    return this.resolveTokens(documentId, tokens, sibling, new Set())
  }

  /**
   * Walks `tokens` in a document, following intermediate `$ref` nodes (their siblings merged into the value they
   * lead to). The walks of nested references are frames on an explicit stack, so `$ref` chains of any length
   * resolve without recursion.
   */
  private async resolveTokens(
    documentId: string,
    tokens: string[],
    sibling: object | undefined,
    guard: Set<string>,
  ): Promise<ResolverPointer> {
    const stack: TokenWalk[] = [
      { documentId, tokens, sibling, i: 0, value: undefined, started: false },
    ]
    let result: ResolverPointer | undefined
    while (true) {
      const frame = stack[stack.length - 1]
      result = await this.advanceTokens(frame, result, guard)
      if (result === undefined) {
        // a nested reference was pushed: walk it first
        const value = frame.value as Record<string, unknown> & { $ref: string }
        const { $ref, ...rest } = value
        const ref = parseRef($ref, frame.documentId)
        guard.add(ref.normalized)
        stack.push({
          documentId: ref.filePath,
          tokens: ref.tokens as string[],
          sibling: Object.keys(rest).length ? rest : undefined,
          i: 0,
          value: undefined,
          started: false,
        })
        continue
      }
      stack.pop()
      if (!stack.length) {
        return result
      }
    }
  }

  /**
   * Continues one walk: its result, or `undefined` when the `$ref` node in `frame.value` has to be resolved first
   * (`inner` is that resolution when the walk resumes).
   */
  private async advanceTokens(
    frame: TokenWalk,
    inner: ResolverPointer | undefined,
    guard: Set<string>,
  ): Promise<ResolverPointer | undefined> {
    const { documentId, tokens } = frame
    if (!frame.started) {
      frame.started = true
      const loaded = await this.loader.load(documentId)
      if (loaded.kind !== "found") {
        return { filePath: documentId, found: false }
      }
      if (typeof loaded.value === "string") {
        return { filePath: documentId, value: loaded.value, found: true }
      }
      frame.value = loaded.value
    }
    if (inner !== undefined) {
      if (!inner.found) {
        return { filePath: inner.filePath, found: false }
      }
      frame.value = inner.value
      const step = walkTokens(frame.value, [tokens[frame.i]])
      if (step.kind === "missing") {
        return { filePath: documentId, found: false }
      }
      frame.value = step.value
      frame.i++
    }
    for (; frame.i < tokens.length; frame.i++) {
      const value = frame.value
      // follow an intermediate $ref node before consuming the next token
      if (
        isObject(value) &&
        !Array.isArray(value) &&
        typeof value.$ref === "string"
      ) {
        const ref = parseRef(value.$ref, documentId)
        if (!ref.tokens || guard.has(ref.normalized)) {
          return { filePath: documentId, found: false }
        }
        return undefined
      }
      const step = walkTokens(value, [tokens[frame.i]])
      if (step.kind === "missing") {
        return { filePath: documentId, found: false }
      }
      frame.value = step.value
    }
    const merged = frame.sibling
      ? mergeValues(frame.value, frame.sibling)
      : frame.value
    return { filePath: documentId, value: merged as JsonNode, found: true }
  }

  public async resolverRef($ref: string, filePath: string, sibling?: object) {
    const _ref = parseRef($ref, filePath)
    return this.resolvePointer(_ref.pointer, _ref.filePath, sibling)
  }

  public async resolvePointerRef(
    pointer: string,
    filePath = "",
    sibling?: object,
  ) {
    const resolverPointer = await this.resolvePointer(
      pointer,
      filePath,
      sibling,
    )
    const value = resolverPointer.value as Record<string, unknown> | undefined
    if (
      resolverPointer.found &&
      isObject(value) &&
      !Array.isArray(value) &&
      typeof value.$ref === "string"
    ) {
      const { $ref, ...rest } = value
      return this.resolverRef($ref, resolverPointer.filePath, rest)
    }
    return resolverPointer
  }
}
