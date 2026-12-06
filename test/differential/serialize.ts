// @ts-nocheck -- shared verbatim with the differential harness that compares builds with api-ref-bundler 1.1.0
// Identity-aware, cycle-safe, iterative and stable serializer used as the parity oracle.
// Objects keep their own key order (part of byte identity). The first occurrence of an output object gets the next id;
// a repeat (shared object or JS cycle) is written as {"$ref~":id}. An object that is one of the input objects is written
// as {"$in~":"<doc>#<ptr>"} (structural sharing with the input) and not descended into.
import { createHash } from "node:crypto"

/** Labels every input object with its first location (iterative). */
export const labelInputs = (docs) => {
  const labels = new Map()
  for (const [id, doc] of docs) {
    const stack = [[doc, `${id}#`]]
    while (stack.length) {
      const [v, p] = stack.pop()
      if (typeof v !== "object" || v === null || labels.has(v)) continue
      labels.set(v, p)
      const keys = Object.keys(v)
      for (let i = keys.length - 1; i >= 0; i--)
        stack.push([v[keys[i]], `${p}/${keys[i]}`])
    }
  }
  return labels
}

const prim = (v) => {
  switch (typeof v) {
    case "string":
      return JSON.stringify(v)
    case "number":
      return Object.is(v, -0)
        ? "-0"
        : Number.isFinite(v)
          ? String(v)
          : `"<${v}>"`
    case "undefined":
      return '"<undefined>"'
    case "boolean":
      return String(v)
    case "bigint":
      return `"<bigint ${v}>"`
    case "symbol":
      return `"<symbol>"`
    case "function":
      return `"<function>"`
    default:
      return v === null ? "null" : "?"
  }
}

/** Serializes `value`; calls `sink(chunk)` for every chunk. */
export const serialize = (value, inputs, sink) => {
  const ids = new Map()
  // stack of work items: values to write or literal strings
  const stack = [value]
  const LIT = Symbol()
  while (stack.length) {
    const item = stack.pop()
    if (item !== null && typeof item === "object" && item[LIT] !== undefined) {
      sink(item[LIT])
      continue
    }
    if (typeof item !== "object" || item === null) {
      sink(prim(item))
      continue
    }
    if (inputs && inputs.has(item)) {
      sink(`{"$in~":${JSON.stringify(inputs.get(item))}}`)
      continue
    }
    const seen = ids.get(item)
    if (seen !== undefined) {
      sink(`{"$ref~":${seen}}`)
      continue
    }
    ids.set(item, ids.size)
    if (item instanceof Date) {
      sink(`{"$date~":${JSON.stringify(String(item.valueOf()))}}`)
      continue
    }
    const proto = Object.getPrototypeOf(item)
    const tag = Array.isArray(item)
      ? ""
      : proto === null
        ? '"$proto~":null,'
        : proto !== Object.prototype
          ? `"$proto~":${JSON.stringify(proto?.constructor?.name ?? "?")},`
          : ""
    if (Array.isArray(item)) {
      sink("[")
      const out = [{ [LIT]: "]" }]
      for (let i = item.length - 1; i >= 0; i--) {
        out.push(i in item ? item[i] : { [LIT]: '"<hole>"' })
        if (i > 0) out.push({ [LIT]: "," })
      }
      for (const o of out) stack.push(o)
    } else {
      sink(`{${tag}`)
      const keys = Object.keys(item)
      const out = [{ [LIT]: "}" }]
      for (let i = keys.length - 1; i >= 0; i--) {
        out.push(item[keys[i]])
        out.push({ [LIT]: `${i > 0 ? "," : ""}${JSON.stringify(keys[i])}:` })
      }
      for (const o of out) stack.push(o)
    }
  }
}

export const digest = (value, inputs, keep = 0) => {
  const h = createHash("sha1")
  let size = 0
  const chunks = keep ? [] : undefined
  serialize(value, inputs, (c) => {
    h.update(c)
    size += c.length
    if (chunks && size <= keep) chunks.push(c)
  })
  return { hash: h.digest("hex"), size, text: chunks?.join("") }
}
