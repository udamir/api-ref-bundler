import type { CloneState, CrawlContext, JsonPath } from "json-crawl"
import { buildReferenceGraph } from "./build"
import {
  emitDereference,
  normalizeDereferenceOptions,
} from "./dereference-options"
import type { RefErrorDetail } from "./errors"
import type { Site, Target } from "./graph"
import type { Resolver } from "./resolver"
import type { SiblingStrategy } from "./siblings"
import type { JsonNode, RefMapRules } from "./types"

export interface RefNode {
  pointer: string // pointer to node
  ref: string // normalized ref
  sibling?: JsonNode // sibling content
}

export interface DereferenceState {
  parent: object | null // source parent of the current node
  document: string // document the current subtree comes from
  prefix: JsonPath // output path of the current clone root
}

export type DereferenceContext = CrawlContext<CloneState<DereferenceState>>

export interface DereferenceHooks {
  onError?: (
    message: string,
    ctx: DereferenceContext,
    detail?: RefErrorDetail,
  ) => void // error hook
  onRef?: (ref: string, ctx: DereferenceContext) => void // ref hook
  onCrawl?: (value: JsonNode, ctx: DereferenceContext) => void // node crawl hook
  onExit?: (value: JsonNode, ctx: DereferenceContext) => void // node crawl exit hook
  /**
   * Called once per cycle, in every mode; crawling never continues below the cycle site.
   * `ref`: output pointer of the materialisation in progress (kind "path") or the authored reference.
   * The returned decision replaces the mode's default at this site (see `CycleDecision`).
   */
  onCycle?: (
    ref: string,
    ctx: DereferenceContext,
    info: CycleInfo,
  ) => CycleDecision | void
}

export type CycleMode = "pointer" | "js" | "cut"
export type FailedTargetMode = "keep" | "raw"

export type CycleKind =
  | "path" // "pointer" / "js": the target is being materialised on the current path
  | "stem" // "cut": the site lies inside a definition its target reaches
  | "ancestor" // "cut": the target is the site itself, one of its ancestors, or "#"
  | "document" // "cut": the target document is already on the document stack

export interface CycleInfo {
  kind: CycleKind
  ref: string // reference as authored at the site
  site: Site
  target: Target | undefined
  pointer?: string // kind "path": output pointer of the materialisation in progress
}

export type CycleDecision =
  | undefined // the mode's default
  | "keep" // the authored node (the input object itself)
  | "pointer" // { $ref: "#<output pointer>" } ("cut" mode: falls back to "keep")
  | "link" // the target's output object (JS cycle)
  | { value: unknown } // this value as is (not crawled)

export interface DereferenceOptions {
  ignoreSibling?: boolean // ignore $ref sibling content (same as siblingStrategy: "ignore")
  siblingStrategy?: SiblingStrategy // how $ref siblings are combined (default "merge")
  fullCrawl?: boolean // hooks revisit shared (memoised) subtrees
  enableCircular?: boolean // convert circular $refs to JS object cycles
  parallelCrawl?: boolean // load documents discovered in one wave concurrently
  hooks?: DereferenceHooks
  cycles?: CycleMode // default "pointer" ("js" with enableCircular: true)
  literals?: boolean // default true; false: $ref is resolved in literal locations too
  failedTargets?: FailedTargetMode // default "keep"
  rules?: RefMapRules // custom reference rules for the graph
}

export const dereference = async (
  basePath: string,
  resolver: Resolver,
  options: DereferenceOptions = {},
): Promise<JsonNode> => {
  const opts = normalizeDereferenceOptions(options)
  const graph = await buildReferenceGraph(basePath, resolver, {
    parallelCrawl: opts.parallelCrawl,
    rules: opts.rules,
    literals: opts.literals,
  })
  return emitDereference(graph, opts)
}
