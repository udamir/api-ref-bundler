// @ts-nocheck -- shared verbatim with the differential harness that compares builds with api-ref-bundler 1.1.0
// Option matrix and case runner shared by the corpus parity run and the differential fuzzer.
import { createHash } from "node:crypto"
import { digest, labelInputs } from "./serialize"

const STRATEGIES = ["merge", "allOf", "override", "ignore"]
const DECISIONS = ["none", "rec", "keep", "pointer", "link", "value", "mixed"]

/** Every combination run on an input. `size` limits the expensive full-hook variants. */
export const combos = ({ full = true, multi = false } = {}) => {
  const list = []
  for (const sib of STRATEGIES)
    for (const defs of ["default", "container", "naming"])
      list.push(`bundle|sib=${sib}|defs=${defs}|hooks=light`)
  for (const sib of STRATEGIES)
    list.push(`bundle|sib=${sib}|defs=default|hooks=none`)
  list.push("bundle|sib=merge|defs=default|hooks=none|ignoreSibling")
  list.push("bundleSync|sib=merge|defs=default|hooks=light")
  if (multi) list.push("bundle|sib=merge|defs=default|hooks=light|parallel")
  if (full)
    list.push(
      "bundle|sib=merge|defs=default|hooks=full",
      "bundle|sib=allOf|defs=default|hooks=full",
    )
  for (const cycles of ["pointer", "js", "cut"])
    for (const sib of STRATEGIES)
      for (const lit of [1, 0])
        for (const failed of ["keep", "raw"])
          list.push(
            `deref|cycles=${cycles}|sib=${sib}|lit=${lit}|failed=${failed}|hooks=light|decision=rec`,
          )
  for (const cycles of ["pointer", "js", "cut"]) {
    list.push(
      `deref|cycles=${cycles}|sib=merge|lit=1|failed=keep|hooks=none|decision=none`,
    )
    list.push(
      `derefSync|cycles=${cycles}|sib=merge|lit=1|failed=keep|hooks=light|decision=rec`,
    )
    list.push(
      `bundler|cycles=${cycles}|sib=merge|lit=1|failed=keep|hooks=light|decision=rec`,
    )
    for (const decision of DECISIONS.slice(2))
      for (const sib of ["merge", "allOf"])
        list.push(
          `deref|cycles=${cycles}|sib=${sib}|lit=1|failed=keep|hooks=light|decision=${decision}`,
        )
    if (full) {
      list.push(
        `deref|cycles=${cycles}|sib=merge|lit=1|failed=keep|hooks=full|decision=rec`,
      )
      list.push(
        `deref|cycles=${cycles}|sib=merge|lit=1|failed=keep|hooks=full|decision=rec|fullCrawl`,
      )
      list.push(
        `deref|cycles=${cycles}|sib=override|lit=0|failed=raw|hooks=full|decision=mixed|fullCrawl`,
      )
    }
  }
  list.push(
    "deref|cycles=pointer|sib=merge|lit=1|failed=keep|hooks=none|decision=none|enableCircular",
  )
  for (const lit of [1, 0]) list.push(`graph|lit=${lit}`)
  return list
}

const parse = (combo) => {
  const [api, ...rest] = combo.split("|")
  const o = { api }
  for (const r of rest) {
    const [k, v] = r.split("=")
    o[k] = v === undefined ? true : v
  }
  return o
}

const pathStr = (p) => (Array.isArray(p) ? JSON.stringify(p) : `<${typeof p}>`)

/** Runs one combination with library `lib`; returns { out, log, error } digests. */
export const runCase = async (lib, set, combo, inputs, keep = 0) => {
  const o = parse(combo)
  const log = createHash("sha1")
  const logLines = keep ? [] : undefined
  const note = (line) => {
    log.update(line)
    log.update("\n")
    if (logLines && logLines.length < 2000) logLines.push(line)
  }
  const label = (v) =>
    typeof v === "object" && v !== null
      ? inputs.has(v)
        ? inputs.get(v)
        : Array.isArray(v)
          ? "arr"
          : "obj"
      : typeof v
  const detail = (d) =>
    d ? JSON.stringify([d.type, d.ref, d.document, d.tokens, d.members]) : "-"
  const hooks = {}
  if (o.hooks === "light" || o.hooks === "full") {
    hooks.onError = (m, ctx, d) =>
      note(
        `E|${m}|${pathStr(ctx.path)}|${ctx.key}|${detail(d)}|${ctx.state?.document ?? ""}`,
      )
    hooks.onRef = (ref, ctx) => note(`R|${ref}|${pathStr(ctx.path)}|${ctx.key}`)
  }
  if (o.hooks === "full") {
    hooks.onCrawl = (v, ctx) =>
      note(
        `C|${pathStr(ctx.path)}|${ctx.key}|${label(v)}|${ctx.state?.document ?? ""}`,
      )
    hooks.onExit = (v, ctx) =>
      note(`X|${pathStr(ctx.path)}|${ctx.key}|${label(v)}`)
  }
  if (o.decision && o.decision !== "none") {
    hooks.onCycle = (ref, ctx, info) => {
      note(
        `Y|${ref}|${pathStr(ctx.path)}|${ctx.key}|${info?.kind}|${info?.ref}|${info?.site?.index}|${info?.target?.key}|${info?.pointer}`,
      )
      const d =
        o.decision === "mixed"
          ? DECISIONS[2 + ((info?.site?.index ?? 0) % 5)]
          : o.decision
      if (d === "rec") return undefined
      if (d === "value") return { value: { cycle: ref } }
      return d
    }
  }
  const docs = set.docs
  const resolver = async (id) => {
    if (id.includes("__error__")) throw new Error(`boom ${id}`)
    return docs.get(id)
  }
  const options = {}
  if (o.sib) options.siblingStrategy = o.sib
  if (o.ignoreSibling) {
    delete options.siblingStrategy
    options.ignoreSibling = true
  }
  if (Object.keys(hooks).length) options.hooks = hooks
  if (o.defs === "container") options.definitions = { container: "/$defs" }
  if (o.defs === "naming")
    options.definitions = {
      naming: (t) => (t.tokens.length ? t.tokens.join("_") : "root"),
    }
  if (o.parallel) options.parallelCrawl = true
  if (o.cycles) options.cycles = o.cycles
  if (o.enableCircular) {
    delete options.cycles
    options.enableCircular = true
  }
  if (o.lit === "0") options.literals = false
  if (o.failed) options.failedTargets = o.failed
  if (o.fullCrawl) options.fullCrawl = true

  let out
  let error
  try {
    if (o.api === "bundle") out = await lib.bundle(set.entry, resolver, options)
    else if (o.api === "bundleSync")
      out = lib.bundleSync(set.entry, docs, options)
    else if (o.api === "deref")
      out = await lib.dereference(set.entry, resolver, options)
    else if (o.api === "derefSync")
      out = lib.dereferenceSync(set.entry, docs, options)
    else if (o.api === "bundler") {
      const b = await lib.createBundler(set.entry, resolver, options)
      const d = b.dereference()
      const bu = b.bundle()
      out = {
        d,
        bu,
        graph: graphSnapshot(b.graph),
        sourceMap: [...b.sourceMap],
        errors: b.errors,
      }
    } else if (o.api === "graph") {
      const b = await lib.createBundler(set.entry, resolver, {
        literals: o.lit !== "0",
      })
      out = { graph: graphSnapshot(b.graph), sourceMap: [...b.sourceMap] }
    }
  } catch (e) {
    error = `${e?.name}: ${e?.message} ${e?.detail ? detail(e.detail) : ""}`
  }
  const d =
    out === undefined ? { hash: "-", size: 0 } : digest(out, inputs, keep)
  return { out: d, log: log.digest("hex"), logLines, error }
}

const graphSnapshot = (g) => ({
  entry: g.entry,
  rootDocument: g.rootDocument,
  rootTokens: g.rootTokens,
  rootTarget: g.rootTarget?.key,
  sites: g.sites.map((s) => ({
    index: s.index,
    kind: s.kind,
    owner: s.owner?.key ?? null,
    tokens: s.tokens,
    node: s.node,
    parent: s.parent,
    key: s.key,
    ref: s.ref,
    normalized: s.normalized,
    document: s.document,
    siblings: s.siblings,
    immediate: s.immediate,
    container: s.container,
    wave: s.wave,
    target: s.target?.key,
    error: s.error,
    fields: Object.keys(s).join(","),
  })),
  targets: [...g.targets].map(([k, t]) => ({
    k,
    key: t.key,
    document: t.document,
    tokens: t.tokens,
    node: t.node,
    canonical: t.canonical,
    sites: t.sites.map((s) => s.index),
    wave: t.wave,
    container: t.container,
    fields: Object.keys(t).join(","),
  })),
  errors: g.errors,
})

export { labelInputs }
