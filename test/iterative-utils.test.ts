import { describe, expect, it } from "vite-plus/test"
import { mergeValues, setValueByPath } from "../src"
import { stringifyJson } from "../src/utils"

const nest = (n: number, leaf: unknown, key = "a") => {
  let value: unknown = leaf
  for (let i = 0; i < n; i++) value = { [key]: value }
  return value
}

const wrapped = (n: number, inner: string) =>
  `${'{"a":'.repeat(n)}${inner}${"}".repeat(n)}`

describe("mergeValues", () => {
  it("merges objects key by key, concatenates arrays and replaces the rest", () => {
    const value = { a: 1, b: { c: [1], d: "x" }, e: [1] }
    const patch = { b: { c: [2], f: true }, e: { 0: "o" }, g: null }
    expect(mergeValues(value, patch)).toEqual({
      a: 1,
      b: { c: [1, 2], d: "x", f: true },
      e: { 0: "o" },
      g: null,
    })
    expect(value).toEqual({ a: 1, b: { c: [1], d: "x" }, e: [1] })
    expect(mergeValues([1], [2])).toEqual([1, 2])
    expect(mergeValues({ a: 1 }, "x")).toBe("x")
    expect(mergeValues(1, { a: 1 })).toEqual({ a: 1 })
  })

  it("keeps a JSON `__proto__` key as data", () => {
    const patch = JSON.parse('{"__proto__": {"polluted": true}}')
    const merged = mergeValues({}, patch) as Record<string, unknown>
    expect(Object.hasOwn(merged, "__proto__")).toBe(true)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it("merges values nested 100 000 levels deep", () => {
    const merged = mergeValues(nest(100_000, { x: 1 }), nest(100_000, { y: 2 }))
    let node = merged as Record<string, any>
    for (let i = 0; i < 100_000; i++) node = node.a
    expect(node).toEqual({ x: 1, y: 2 })
  })

  it("merges a pair met again inside its own merge into the result being built", () => {
    const value: Record<string, unknown> = { v: 1 }
    value.self = value
    const patch: Record<string, unknown> = { p: 2 }
    patch.self = patch
    const merged = mergeValues(value, patch) as Record<string, unknown>
    expect(merged.self).toBe(merged)
    expect(merged.v).toBe(1)
    expect(merged.p).toBe(2)
  })

  it("merges a shared pair twice into separate objects", () => {
    const shared = { s: 1 }
    const sharedPatch = { t: 2 }
    const merged = mergeValues(
      { a: shared, b: shared },
      { a: sharedPatch, b: sharedPatch },
    ) as Record<string, unknown>
    expect(merged.a).toEqual({ s: 1, t: 2 })
    expect(merged.a).not.toBe(merged.b)
  })
})

describe("setValueByPath", () => {
  it("writes along a path of 100 000 segments", () => {
    const path = Array.from({ length: 100_000 }, () => "a")
    const target: Record<string, unknown> = {}
    setValueByPath(target, path, 1)
    let node = target as Record<string, any>
    for (let i = 0; i < 99_999; i++) node = node.a
    expect(node.a).toBe(1)
  })

  it("starts at segment `i`, replaces primitives on the way and refuses unsafe keys", () => {
    const target: Record<string, unknown> = { b: 1 }
    setValueByPath(target, ["x", "b", "c"], 2, 1)
    expect(target).toEqual({ b: { c: 2 } })
    setValueByPath(target, ["b", "__proto__", "p"], 3)
    expect(({} as Record<string, unknown>).p).toBeUndefined()
    setValueByPath(target, [], 4)
    expect(target).toEqual({ b: { c: 2 } })
  })
})

describe("stringifyJson", () => {
  it("is JSON.stringify for values the native call handles", () => {
    for (const value of [1, "s", null, { a: [1, undefined] }, undefined]) {
      expect(stringifyJson(value)).toBe(JSON.stringify(value))
    }
  })

  it("serialises values nested too deeply for JSON.stringify", () => {
    // V8 serialises plain objects iteratively; a `toJSON` (a YAML date) takes its recursive path
    const n = 200_000
    const date = new Date(0)
    expect(() => JSON.stringify(nest(n, date))).toThrow(RangeError)
    expect(stringifyJson(nest(n, date))).toBe(wrapped(n, JSON.stringify(date)))
  })

  it("follows JSON.stringify semantics inside a deep value", () => {
    const n = 200_000
    const date = new Date(0)
    const payload = {
      s: 'q"uote',
      n: Number.NaN,
      i: Number.POSITIVE_INFINITY,
      u: undefined,
      f: () => 1,
      y: Symbol("s"),
      d: date,
      j: { toJSON: (key: string) => `json:${key}` },
      b: [undefined, () => 1, Symbol("t"), 2, Number.NaN],
      boxed: [new Number(3), new String("str"), new Boolean(false)],
      o: { nested: [{}, []] },
    }
    expect(stringifyJson(nest(n, payload))).toBe(
      wrapped(n, JSON.stringify(payload)),
    )
    expect(stringifyJson([nest(n, 1)])).toBe(`[${wrapped(n, "1")}]`)
    expect(stringifyJson(nest(n, { toJSON: () => undefined }))).toBe(
      `${'{"a":'.repeat(n - 1)}{}${"}".repeat(n - 1)}`,
    )
    expect(stringifyJson(nest(n, { toJSON: () => 5 }))).toBe(
      `${'{"a":'.repeat(n - 1)}{"a":5}${"}".repeat(n - 1)}`,
    )
  })

  it("throws the native errors for BigInt and cycles", () => {
    const n = 200_000
    expect(() => stringifyJson(nest(n, { b: BigInt(1) }))).toThrow(TypeError)
    const leaf: Record<string, unknown> = {}
    const deep = nest(n, leaf)
    leaf.back = deep
    expect(() => stringifyJson(deep)).toThrow(TypeError)
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => stringifyJson(cyclic)).toThrow(TypeError)
  })
})
