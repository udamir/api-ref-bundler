// Internal: not re-exported from the package entry.
import { isObject } from "json-crawl"

type JsonFrame = {
  holder: Record<string, unknown> | unknown[]
  keys: string[] | undefined // undefined: an array
  i: number
  parts: string[]
}

/** `JSON.stringify` semantics for one value: `toJSON`, then what is not serialisable (`undefined` for a member). */
const jsonValue = (key: string, raw: unknown): unknown => {
  let value = raw
  if (
    isObject(value) &&
    typeof (value as { toJSON?: unknown }).toJSON === "function"
  ) {
    value = (value as { toJSON: (key: string) => unknown }).toJSON(key)
  }
  // boxed primitives serialise as their value
  if (
    value instanceof Number ||
    value instanceof String ||
    value instanceof Boolean
  ) {
    value = value.valueOf()
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null
  }
  if (
    value === undefined ||
    typeof value === "function" ||
    typeof value === "symbol"
  ) {
    return undefined
  }
  if (typeof value === "bigint") {
    return JSON.stringify(value) // throws the native TypeError
  }
  return value
}

/**
 * `JSON.stringify(value)` without a depth limit: the native call, and an iterative equivalent when the value is
 * nested too deeply for it (`RangeError`). Cyclic values throw the native `TypeError` in both.
 */
export const stringifyJson = (value: unknown): string | undefined => {
  try {
    return JSON.stringify(value)
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error
    }
  }
  // the native call only gives up on a nested object
  const root = jsonValue("", value) as object
  const open = new Set<object>()
  const frames: JsonFrame[] = []
  const enter = (node: object) => {
    if (open.has(node)) {
      throw new TypeError("Converting circular structure to JSON")
    }
    open.add(node)
    frames.push({
      holder: node as Record<string, unknown>,
      keys: Array.isArray(node) ? undefined : Object.keys(node),
      i: 0,
      parts: [],
    })
  }
  enter(root)
  let done = ""
  while (frames.length) {
    const frame = frames[frames.length - 1]
    const { holder, keys } = frame
    const length = keys ? keys.length : (holder as unknown[]).length
    if (frame.i < length) {
      const key = keys ? keys[frame.i] : String(frame.i)
      frame.i++
      const member = jsonValue(key, (holder as Record<string, unknown>)[key])
      if (member === undefined && keys) {
        continue
      }
      const prefix = keys ? `${JSON.stringify(key)}:` : ""
      if (isObject(member)) {
        frame.parts.push(prefix)
        enter(member)
        continue
      }
      frame.parts.push(
        `${prefix}${member === undefined ? "null" : JSON.stringify(member)}`,
      )
      continue
    }
    frames.pop()
    open.delete(holder)
    const text = keys
      ? `{${frame.parts.join(",")}}`
      : `[${frame.parts.join(",")}]`
    if (!frames.length) {
      done = text
      break
    }
    const parent = frames[frames.length - 1]
    parent.parts[parent.parts.length - 1] += text
  }
  return done
}
