// Internal: not re-exported from the package entry.
import type { DereferenceOptions } from "./dereference"
import { emitCut } from "./emit-cut"
import { emitDereferenced } from "./emit-dereference"
import type { ReferenceGraph } from "./graph"
import type { JsonNode } from "./types"

const CYCLE_MODES = new Set(["pointer", "js", "cut"])
const FAILED_MODES = new Set(["keep", "raw"])

/** Validates option combinations and resolves `enableCircular` to `cycles: "js"`. */
export const normalizeDereferenceOptions = (
  options: DereferenceOptions = {},
): DereferenceOptions => {
  const merged: DereferenceOptions = {}
  for (const [k, v] of Object.entries(options)) {
    if (v !== undefined) (merged as Record<string, unknown>)[k] = v
  }
  if (merged.cycles !== undefined && !CYCLE_MODES.has(merged.cycles)) {
    throw new TypeError(`Unknown cycles mode: ${String(merged.cycles)}`)
  }
  if (
    merged.failedTargets !== undefined &&
    !FAILED_MODES.has(merged.failedTargets)
  ) {
    throw new TypeError(
      `Unknown failedTargets mode: ${String(merged.failedTargets)}`,
    )
  }
  if (merged.enableCircular && merged.cycles === "cut") {
    throw new TypeError(
      'Conflicting cycle options: enableCircular with cycles: "cut"',
    )
  }
  if (merged.enableCircular && merged.cycles === undefined) merged.cycles = "js"
  if (merged.cycles === "js") merged.enableCircular = true
  return merged
}

/** Emits from a built graph with the selected cycle mode. */
export const emitDereference = (
  graph: ReferenceGraph,
  options: DereferenceOptions,
): JsonNode =>
  options.cycles === "cut"
    ? emitCut(graph, options)
    : emitDereferenced(graph, options)
