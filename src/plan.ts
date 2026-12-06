import { isObject } from "json-crawl"
import type { SourceMap } from "./errors"
import type { ReferenceGraph, Site, Target } from "./graph"
import { toKey } from "./ref"
import type { DefinitionPointer } from "./types"
import { buildPointer, filename, isUnsafeKey, parsePointer } from "./utils"

export interface DefinitionNamingTarget {
  document: string
  tokens: string[]
  node: unknown
}

export interface PlanOptions {
  container?: DefinitionPointer // forces the container for every hoisted target
  naming?: (target: DefinitionNamingTarget) => string
}

export interface Slot {
  target: Target
  path: string[] // output path of the definition (container + name)
}

export interface BundlePlan {
  /** Output location of a target (root-relative tokens), when it has one. */
  location(target: Target): string[] | undefined
  /** Output location of any source location that is structurally present in the output. */
  locateRef(document: string, tokens: string[]): string[] | undefined
  /** Site at which the target's content is emitted (alias slots and inlined targets). */
  contentSite: Map<Site, Target>
  /** Definitions appended to the root after it is emitted, in deterministic order. */
  slots: Slot[]
  sourceMap: SourceMap
}

const startsWith = (tokens: string[], prefix: string[]): boolean => {
  if (tokens.length < prefix.length) {
    return false
  }
  for (let i = 0; i < prefix.length; i++) {
    if (tokens[i] !== prefix[i]) {
      return false
    }
  }
  return true
}

const defaultName = (target: Target): string => {
  const node = target.node
  if (isObject(node) && !Array.isArray(node)) {
    if (typeof node.$id === "string" && node.$id) {
      return node.$id
    }
    if (typeof node.id === "string" && node.id) {
      return node.id
    }
  }
  return target.tokens.length
    ? target.tokens[target.tokens.length - 1]
    : filename(target.document)
}

/** Slot order: (wave, document, pointer); pointers are built once per target. */
const slotOrder = (targets: Target[]): Target[] => {
  const pointers = new Map<Target, string>()
  for (const target of targets) {
    pointers.set(target, buildPointer(target.tokens))
  }
  return targets.sort((a, b) => {
    if (a.wave !== b.wave) {
      return a.wave - b.wave
    }
    if (a.document !== b.document) {
      return a.document < b.document ? -1 : 1
    }
    const pa = pointers.get(a) as string
    const pb = pointers.get(b) as string
    return pa < pb ? -1 : pa > pb ? 1 : 0
  })
}

/** Canonical targets of one document by pointer (a trie over the tokens). */
interface TargetTrie {
  target: Target | undefined
  children: Map<string, TargetTrie> | undefined
}

/**
 * Canonical targets by location, kept in step with the graph's target map (which only grows: references met while
 * emitting add targets). Replaces the lookups of `toKey(document, prefix)` for every prefix of a pointer, which
 * cost time quadratic in the pointer's length.
 */
class TargetIndex {
  private documents = new Map<string, TargetTrie>()
  private indexed = 0
  public version = 0

  constructor(private targets: Map<string, Target>) {}

  public sync(): void {
    if (this.targets.size === this.indexed) {
      return
    }
    let i = 0
    for (const [key, target] of this.targets) {
      if (i++ < this.indexed) {
        continue
      }
      if (key !== toKey(target.document, target.tokens)) {
        continue // synthetic targets have no location
      }
      let node: TargetTrie | undefined = this.documents.get(target.document)
      if (!node) {
        node = { target: undefined, children: undefined }
        this.documents.set(target.document, node)
      }
      for (const token of target.tokens) {
        const children: Map<string, TargetTrie> = (node.children ??= new Map())
        let child: TargetTrie | undefined = children.get(token)
        if (!child) {
          child = { target: undefined, children: undefined }
          children.set(token, child)
        }
        node = child
      }
      node.target ??= target
    }
    this.indexed = this.targets.size
    this.version++
  }

  /** Targets at the prefixes of `tokens` (index k: the prefix of length k), up to `length`. */
  public prefixes(
    document: string,
    tokens: readonly string[],
    length: number,
  ): (Target | undefined)[] {
    this.sync()
    const found: (Target | undefined)[] = []
    let node = this.documents.get(document)
    for (let k = 0; node && k <= length; k++) {
      found.push(node.target)
      if (k < length) {
        node = node.children?.get(tokens[k])
      }
    }
    return found
  }
}

/**
 * Phase 2a: deterministic slot assignment.
 *
 * 1. targets living in the root document keep their location;
 * 2. a pure-alias site located directly in a container (`definitions.X: { $ref }`) becomes the slot of its target;
 *    targets referenced only from locations without a container are inlined at their first site;
 * 3. remaining targets with a container get a slot named `$id` → `id` → filename / last token,
 *    de-duplicated with a counter map, in (wave, document, pointer) order; a target whose ancestor
 *    gets a slot is addressed through that slot instead;
 * 4. sub-pointer targets are addressed through the located ancestor (alias chains were collapsed by the graph).
 */
export const planBundle = (
  graph: ReferenceGraph,
  options: PlanOptions = {},
): BundlePlan => {
  const { rootDocument, rootTokens, targets, sites } = graph
  const locations = new Map<Target, string[]>()
  const contentSite = new Map<Site, Target>()
  const slots: Slot[] = []
  const sourceMap: SourceMap = new Map()

  const containers = new Map<string, string[] | undefined>()
  const containerTokensOf = (site: Site): string[] | undefined => {
    const container = options.container ?? site.container
    if (!container) {
      return undefined
    }
    if (!containers.has(container)) {
      const tokens = parsePointer(container)
      containers.set(container, tokens.some(isUnsafeKey) ? undefined : tokens)
    }
    return containers.get(container)
  }

  const isRootInternal = (target: Target): boolean =>
    target.canonical &&
    target.document === rootDocument &&
    startsWith(target.tokens, rootTokens)

  const index = new TargetIndex(targets)
  const ancestorCache = new Map<
    Target,
    { version: number; list: (Target | undefined)[] }
  >()
  /** Targets at the proper prefixes of a canonical target's pointer (index k: prefix of length k). */
  const ancestorsOf = (target: Target): (Target | undefined)[] => {
    index.sync()
    const cached = ancestorCache.get(target)
    if (cached && cached.version === index.version) {
      return cached.list
    }
    const list = index.prefixes(
      target.document,
      target.tokens,
      target.tokens.length - 1,
    )
    ancestorCache.set(target, { version: index.version, list })
    return list
  }

  /** Nearest proper ancestor target (same document) satisfying `accept`. */
  const ancestorOf = (
    target: Target,
    accept: (ancestor: Target) => boolean,
  ): Target | undefined => {
    if (!target.canonical) {
      return undefined
    }
    const ancestors = ancestorsOf(target)
    for (let k = ancestors.length - 1; k >= 0; k--) {
      const ancestor = ancestors[k]
      if (ancestor && accept(ancestor)) {
        return ancestor
      }
    }
    return undefined
  }

  const ownerLocation = (site: Site): string[] | undefined =>
    site.owner ? locations.get(site.owner) : []

  const siteLocation = (site: Site): string[] | undefined => {
    const owner = ownerLocation(site)
    return owner ? [...owner, ...site.tokens] : undefined
  }

  const record = (target: Target, location: string[], site?: Site) => {
    locations.set(target, location)
    if (site) {
      contentSite.set(site, target)
    }
    sourceMap.set(`#${buildPointer(location)}`, {
      document: target.document,
      tokens: target.tokens,
    })
  }

  // 1. root-internal targets
  for (const target of targets.values()) {
    if (isRootInternal(target)) {
      locations.set(target, target.tokens.slice(rootTokens.length))
    }
  }

  const aliasNames = new Map<string, Set<string>>() // container pointer → names taken by alias slots
  const takeAliasName = (container: string[], name: string) => {
    const key = buildPointer(container)
    let names = aliasNames.get(key)
    if (!names) {
      names = new Set()
      aliasNames.set(key, names)
    }
    names.add(name)
  }

  /** The written pointer addresses a node of the root output structurally: emitted as written, never hosts content. */
  const isWrittenInternal = (site: Site): boolean =>
    site.immediate !== undefined &&
    site.immediate.document === rootDocument &&
    startsWith(site.immediate.tokens, rootTokens)

  const isAliasSlotSite = (site: Site, container: string[]): boolean => {
    if (site.kind !== "ref" || site.siblings) {
      return false
    }
    const location = siteLocation(site)
    return (
      location !== undefined &&
      location.length === container.length + 1 &&
      startsWith(location, container) &&
      !isUnsafeKey(location[container.length])
    )
  }

  // 2. alias slots and inlined targets, in discovery order: the first site decides whether a
  //    target is inlined (no container) or needs a slot; alias slots beat generated names
  const slotNeeded = new Set<Target>()
  const locateAtSites = (): boolean => {
    let progress = false
    for (const site of sites) {
      const target = site.target
      if (
        !target ||
        site.error ||
        site.kind !== "ref" ||
        typeof target.node === "string" || // text targets are always inlined as strings
        isWrittenInternal(site) // the content is placed by the site at the addressed location
      ) {
        continue
      }
      const container = containerTokensOf(site)
      if (container) {
        if (!locations.has(target) && isAliasSlotSite(site, container)) {
          const location = siteLocation(site) as string[]
          record(target, location, site)
          takeAliasName(container, location[location.length - 1])
          progress = true
        } else {
          slotNeeded.add(target)
        }
        continue
      }
      if (locations.has(target) || slotNeeded.has(target)) {
        continue // already placed, or an earlier site hoists it
      }
      if (
        ancestorOf(
          target,
          (ancestor) => locations.has(ancestor) || slotNeeded.has(ancestor),
        )
      ) {
        continue // addressed through the ancestor
      }
      const location = siteLocation(site)
      if (location) {
        record(target, location, site)
        progress = true
      }
    }
    return progress
  }
  locateAtSites()

  // 3. slots for the remaining targets with a container
  const candidates = new Map<Target, string[]>()
  for (const target of targets.values()) {
    if (locations.has(target) || typeof target.node === "string") {
      continue
    }
    for (const site of target.sites) {
      const container = containerTokensOf(site)
      if (container) {
        candidates.set(target, container)
        break
      }
    }
  }
  const sorted = slotOrder([...candidates.keys()])
  const occupied = new Map<string, Set<string>>()
  const counters = new Map<string, number>()
  const occupiedIn = (container: string[]): Set<string> => {
    const key = buildPointer(container)
    let names = occupied.get(key)
    if (!names) {
      names = new Set(aliasNames.get(key))
      const node = graph.resolve(rootDocument, [...rootTokens, ...container])
      if (
        node.kind === "found" &&
        isObject(node.value) &&
        !Array.isArray(node.value)
      ) {
        for (const name of Object.keys(node.value)) {
          names.add(name)
        }
      }
      occupied.set(key, names)
    }
    return names
  }
  const uniqueName = (container: string[], base: string): string => {
    const names = occupiedIn(container)
    const counterKey = `${buildPointer(container)}#${base}`
    let n = counters.get(counterKey) ?? 0
    let name = base
    while (isUnsafeKey(name) || names.has(name)) {
      n++
      name = `${base}${n}`
    }
    counters.set(counterKey, n)
    names.add(name)
    return name
  }
  for (const target of sorted) {
    if (
      ancestorOf(
        target,
        (ancestor) => locations.has(ancestor) || candidates.has(ancestor),
      )
    ) {
      continue // addressed through the ancestor's slot
    }
    const container = candidates.get(target) as string[]
    const base = options.naming
      ? options.naming({
          document: target.document,
          tokens: target.tokens,
          node: target.node,
        })
      : defaultName(target)
    const path = [...container, uniqueName(container, String(base))]
    record(target, path)
    slots.push({ target, path })
  }

  // 4. inlined targets inside slots (owners located only now)
  while (locateAtSites()) {
    // repeat until owner chains are exhausted
  }

  const location = (target: Target): string[] | undefined => {
    const known = locations.get(target)
    if (known) {
      return known
    }
    const ancestor = ancestorOf(target, (candidate) => locations.has(candidate))
    if (!ancestor) {
      return undefined
    }
    const base = locations.get(ancestor) as string[]
    const derived = [...base, ...target.tokens.slice(ancestor.tokens.length)]
    locations.set(target, derived)
    return derived
  }

  const locateRef = (
    document: string,
    tokens: string[],
  ): string[] | undefined => {
    if (document === rootDocument && startsWith(tokens, rootTokens)) {
      return tokens.slice(rootTokens.length)
    }
    const prefixes = index.prefixes(document, tokens, tokens.length)
    for (let k = prefixes.length - 1; k >= 0; k--) {
      // the nearest located-or-not target decides (indexed targets are canonical)
      const target = prefixes[k]
      if (target) {
        const base = location(target)
        return base ? [...base, ...tokens.slice(k)] : undefined
      }
    }
    return undefined
  }

  return { location, locateRef, contentSite, slots, sourceMap }
}
