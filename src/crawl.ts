import { isObject, type JsonPath } from "json-crawl"
import { setOwn } from "./utils"

/**
 * Thin adapters over json-crawl's `syncCrawl` (1.2, `lazyPath: true`): json-crawl does the iterative traversal, the
 * per-node rule resolution, the parent of each node and its path, built only when read. On top of that the adapters
 * add the output containers of a clone and absolute paths for a traversal started inside another one (sibling layers,
 * definition slots, fullCrawl revisits): such a traversal receives the outer node's context (or a fixed path) as its
 * `base`.
 *
 * Per node the adapters allocate one context object and nothing else: the walk returns no response for ordinary nodes,
 * and the clone keeps its output containers and states on two stacks, popped by one shared exit hook, instead of a new
 * state and response object per container.
 */

/** Where a traversal starts: the context of an outer node, or a fixed path. */
export interface WalkBase {
  readonly depth: number
  readonly path: JsonPath
}

type OutputNode = Record<string | number, unknown>

/** An array of the source length: json-crawl does not visit holes, so they stay holes. */
// oxlint-disable-next-line unicorn/no-new-array
const sparseArray = (length: number): unknown[] => new Array(length)

/**
 * Path of a node of a clone: parent-linked, built only when read. The root of a clone has no key and links to the
 * path of its base (the node of an outer clone it is emitted for) or holds a fixed base path.
 */
interface PathNode {
  parent: PathNode | undefined
  key: string | number
  root: boolean // the root of a clone: adds no key
  base: JsonPath | undefined // a fixed base path (root of a clone started from a path)
  depth: number
}

/** Materialises a path (a new array) iteratively, across nested clones. */
const materialize = (node: PathNode): JsonPath => {
  let base: PathNode | undefined = node
  let count = 0
  while (base && !base.base) {
    if (!base.root) {
      count++
    }
    base = base.parent
  }
  const prefix = base ? (base.base as JsonPath) : []
  // oxlint-disable-next-line unicorn/no-new-array -- preallocated, filled by index
  const path: JsonPath = new Array(prefix.length + count)
  for (let i = 0; i < prefix.length; i++) {
    path[i] = prefix[i]
  }
  let i = path.length
  for (
    let n: PathNode | undefined = node;
    n !== base;
    n = (n as PathNode).parent
  ) {
    if (!(n as PathNode).root) {
      path[--i] = (n as PathNode).key
    }
  }
  return path
}

export interface CloneContext<S> extends WalkBase {
  readonly value: unknown
  readonly key: string | number
  readonly parent: unknown // source parent (undefined for the root)
  readonly node: OutputNode // output parent
  readonly state: S
}

/** A clone to run before the step that asked for it continues: it receives the emitted root. */
export interface SubClone<S> {
  root: unknown
  state: S
  base: CloneContext<S>
}

/** A step that emits sub-clones: yields each request and receives its output. */
export type CloneStep<S, R> = Generator<SubClone<S>, R, unknown>

export interface CloneResult<S> {
  value?: unknown // source value to descend into (default: ctx.value)
  state?: S // state for the children
  assign?: boolean // `value` is the finished output: store it, do not descend
  exit?: () => CloneStep<S, void> | void // called after the children (or right away when nothing is descended)
}

/** A hook returns a result, or a step that emits sub-clones before it returns the result. */
export type CloneHook<S> = (
  ctx: CloneContext<S>,
) => CloneResult<S> | CloneStep<S, CloneResult<S> | undefined> | undefined

class CloneNode<S> implements CloneContext<S> {
  declare readonly value: unknown
  declare readonly key: string | number
  declare readonly parent: unknown
  declare readonly node: OutputNode
  declare readonly state: S
  declare readonly depth: number
  readonly #path: PathNode

  constructor(
    value: unknown,
    key: string | number,
    parent: unknown,
    node: OutputNode,
    state: S,
    path: PathNode,
  ) {
    this.value = value
    this.key = key
    this.parent = parent
    this.node = node
    this.state = state
    this.depth = path.depth
    this.#path = path
  }

  get path(): JsonPath {
    return materialize(this.#path)
  }

  static pathNode<S>(ctx: CloneContext<S>): PathNode | undefined {
    return ctx instanceof CloneNode ? ctx.#path : undefined
  }
}

const isStep = <S, R>(value: unknown): value is CloneStep<S, R> =>
  typeof (value as { next?: unknown } | undefined)?.next === "function"

const CONTAINER = 0
const CLONE = 1 // the root of a (sub-)clone: its holder
const HOOK_STEP = 2 // a hook step waiting for a sub-clone
const EXIT_STEP = 3 // an exit step waiting for a sub-clone

interface ContainerFrame<S> {
  kind: typeof CONTAINER
  src: Record<string | number, unknown>
  keys: string[] | undefined
  length: number
  i: number
  out: OutputNode
  state: S
  exit: CloneResult<S>["exit"]
  path: PathNode
}

interface CloneFrame {
  kind: typeof CLONE
  holder: OutputNode
}

interface HookStepFrame<S> {
  kind: typeof HOOK_STEP
  step: CloneStep<S, CloneResult<S> | undefined>
  input: unknown // output of the sub-clone it asked for
  ctx: CloneNode<S>
  out: OutputNode
  state: S
  path: PathNode
}

interface ExitStepFrame<S> {
  kind: typeof EXIT_STEP
  step: CloneStep<S, void>
  input: unknown
}

type Frame<S> =
  | ContainerFrame<S>
  | CloneFrame
  | HookStepFrame<S>
  | ExitStepFrame<S>

/**
 * Deep clone driven by a hook, on an explicit stack. The hook may replace the value that is descended into,
 * assign a finished output directly, change the state for the children and register an exit callback that runs
 * when the node's children have been emitted. A hook or an exit may also be a step (generator) that asks for
 * sub-clones (for example `$ref` siblings) and receives their output: a sub-clone runs on the same stack, with
 * its root at key `"#"` and paths continuing the path of the node it is emitted for, so nesting is not limited by
 * the call stack. Children are visited as json-crawl visits them (own keys at the time the container is entered,
 * values read when visited, array holes skipped and kept); shared input objects are copied separately.
 */
export const cloneTree = <S>(
  root: unknown,
  hook: CloneHook<S>,
  state: S,
  base?: WalkBase,
): unknown => {
  const stack: Frame<S>[] = []

  const rootPath = (from: WalkBase | undefined): PathNode => {
    const parent = from && CloneNode.pathNode(from as CloneContext<S>)
    return {
      parent,
      key: "",
      root: true,
      base: from && !parent ? from.path : undefined,
      depth: from?.depth ?? 0,
    }
  }

  // Steps are pushed and driven by the loop below, never from here: nested sub-clones do not nest calls.
  const exitNow = (exit: CloneResult<S>["exit"]): void => {
    if (exit) {
      const step = exit()
      if (isStep<S, void>(step)) {
        stack.push({ kind: EXIT_STEP, step, input: undefined })
      }
    }
  }

  /** Stores the output of a visited node, or opens its container. */
  const apply = (
    ctx: CloneNode<S>,
    out: OutputNode,
    nodeState: S,
    path: PathNode,
    result: CloneResult<S> | undefined,
  ): void => {
    const next = result && "value" in result ? result.value : ctx.value
    if (result?.assign || !isObject(next)) {
      setOwn(out, ctx.key, next)
      exitNow(result?.exit)
      return
    }
    const isArr = Array.isArray(next)
    const container = (
      isArr ? sparseArray((next as unknown[]).length) : {}
    ) as OutputNode
    setOwn(out, ctx.key, container)
    const keys = isArr ? undefined : Object.keys(next)
    stack.push({
      kind: CONTAINER,
      src: next as Record<string | number, unknown>,
      keys,
      length: keys ? keys.length : (next as unknown[]).length,
      i: 0,
      out: container,
      state: result?.state ?? nodeState,
      exit: result?.exit,
      path,
    })
  }

  const visit = (
    value: unknown,
    key: string | number,
    parent: unknown,
    out: OutputNode,
    nodeState: S,
    path: PathNode,
  ): void => {
    const ctx = new CloneNode<S>(value, key, parent, out, nodeState, path)
    const result = hook(ctx)
    if (isStep<S, CloneResult<S> | undefined>(result)) {
      stack.push({
        kind: HOOK_STEP,
        step: result,
        input: undefined,
        ctx,
        out,
        state: nodeState,
        path,
      })
      return
    }
    apply(ctx, out, nodeState, path, result)
  }

  const startClone = (
    cloneRoot: unknown,
    cloneState: S,
    from: WalkBase | undefined,
  ): void => {
    const holder: OutputNode = {}
    stack.push({ kind: CLONE, holder })
    visit(cloneRoot, "#", undefined, holder, cloneState, rootPath(from))
  }

  startClone(root, state, base)
  while (true) {
    const frame = stack[stack.length - 1]
    if (frame.kind === CONTAINER) {
      const { src, keys } = frame
      let key: string | number | undefined
      if (keys) {
        if (frame.i < frame.length) {
          key = keys[frame.i++]
        }
      } else {
        while (frame.i < frame.length) {
          const index = frame.i++
          if (index in src) {
            key = index
            break
          }
        }
      }
      if (key !== undefined) {
        const parentPath = frame.path
        visit(src[key], key, src, frame.out, frame.state, {
          parent: parentPath,
          key,
          root: false,
          base: undefined,
          depth: parentPath.depth + 1,
        })
      } else {
        stack.pop()
        exitNow(frame.exit)
      }
    } else if (frame.kind === CLONE) {
      // the root and everything it asked for are done
      stack.pop()
      const emitted = frame.holder["#"]
      if (!stack.length) {
        return emitted
      }
      ;(stack[stack.length - 1] as HookStepFrame<S> | ExitStepFrame<S>).input =
        emitted
    } else {
      const r = frame.step.next(frame.input)
      frame.input = undefined
      if (!r.done) {
        startClone(r.value.root, r.value.state, r.value.base)
      } else {
        stack.pop()
        if (frame.kind === HOOK_STEP) {
          apply(
            frame.ctx,
            frame.out,
            frame.state,
            frame.path,
            r.value as CloneResult<S> | undefined,
          )
        }
      }
    }
  }
}
