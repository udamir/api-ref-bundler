// @ts-nocheck -- shared verbatim with the differential harness that compares builds with api-ref-bundler 1.1.0
// Random multi-file API documents for the differential fuzzer: cycles, alias chains, pointers through $ref,
// siblings, missing / failing / invalid targets, literals, text documents, hoisting, shared input objects.
export const rng = (seed) => {
  let s = seed >>> 0 || 1
  return () => {
    s ^= s << 13
    s >>>= 0
    s ^= s >>> 17
    s ^= s << 5
    s >>>= 0
    return s / 4294967296
  }
}

export const generate = (seed) => {
  const r = rng(seed * 2654435761)
  const int = (n) => Math.floor(r() * n)
  const pick = (a) => a[int(a.length)]
  const chance = (p) => r() < p
  const kind = pick([
    "oas3",
    "oas3",
    "oas3",
    "swagger",
    "schema",
    "schema2020",
    "asyncapi2",
    "asyncapi3",
    "unknown",
  ])
  const files = [
    "/f/main.yaml",
    "/f/a.yaml",
    "/f/sub/b.json",
    "/f/c.yaml",
  ].slice(0, 1 + int(4))
  const container = {
    oas3: ["components", "schemas"],
    swagger: ["definitions"],
    schema: ["definitions"],
    schema2020: ["$defs"],
    asyncapi2: ["components", "schemas"],
    asyncapi3: ["components", "schemas"],
    unknown: ["defs"],
  }[kind]
  const names = ["A", "B", "C", "D", "E", "F", "x~y", "s/t", "p%q", "0"]
  const locs = [] // [file, tokens] of existing definition locations
  const docs = new Map()
  const shared = []

  const esc = (t) =>
    t.replace(/~/g, "~0").replace(/\//g, "~1").replace(/%/g, "%25")
  const ptr = (tokens) => tokens.map((t) => `/${esc(t)}`).join("")
  const rel = (from, to) => {
    if (from === to) return ""
    const f = from.split("/").slice(0, -1)
    const t = to.split("/")
    let i = 0
    while (i < f.length && i < t.length - 1 && f[i] === t[i]) i++
    return [...f.slice(i).map(() => ".."), ...t.slice(i)].join("/")
  }
  const refTo = (file) => {
    const roll = r()
    if (roll < 0.04)
      return pick([
        "#",
        "#/",
        "#bad",
        "#/a~2b",
        "#/%zz",
        "#/nope/x",
        "missing.yaml#/x",
        "__error__.yaml#/x",
        "text.md",
        "#/definitions",
      ])
    if (roll < 0.08 || !locs.length)
      return `${rel(file, pick(files))}#${ptr(container)}`
    const [f, tokens] = pick(locs)
    let t = tokens
    if (chance(0.15))
      t = [
        ...tokens,
        pick(["properties", "items", "allOf", "description", "type"]),
      ]
    if (chance(0.1)) t = [...t, pick(["p", "0", "1", "q"])]
    if (chance(0.05))
      t = tokens.slice(0, Math.max(0, tokens.length - 1 - int(2)))
    const file2 = chance(0.7) ? f : pick(files)
    const prefix = rel(file, file2)
    return `${prefix}${chance(0.03) && t.length === 0 ? "" : `#${ptr(t)}`}`
  }
  const refNode = (file, depth) => {
    const node = { $ref: refTo(file) }
    if (chance(0.3)) node.description = pick(["d1", "d2"])
    if (chance(0.15)) node.summary = "s"
    if (chance(0.15))
      node.properties = {
        sib:
          depth < 3 && chance(0.6)
            ? refNode(file, depth + 1)
            : { type: "string" },
      }
    if (chance(0.08)) node.items = [1, 2]
    if (chance(0.05)) node.$id = "id-" + int(3)
    return node
  }
  const schema = (file, depth) => {
    if (depth > 3 || chance(0.25)) {
      if (chance(0.4)) return refNode(file, depth)
      if (chance(0.1) && shared.length) return pick(shared)
      return pick([
        { type: "string" },
        { type: "integer", enum: [1, 2] },
        { const: { $ref: "#/literal" } },
        true,
        { type: "number", default: { $ref: "#/x" } },
        "text",
        null,
        0,
        [],
      ])
    }
    const s = {}
    if (chance(0.5)) s.type = "object"
    if (chance(0.7)) {
      s.properties = {}
      for (let i = 0, n = 1 + int(3); i < n; i++)
        s.properties[pick(["p", "q", "r", "__proto__", "s/t"])] = schema(
          file,
          depth + 1,
        )
    }
    if (chance(0.2)) s.items = schema(file, depth + 1)
    if (chance(0.2))
      s.allOf = [schema(file, depth + 1), schema(file, depth + 1)]
    if (chance(0.1)) s.example = { $ref: refTo(file), v: 1 }
    if (chance(0.08))
      s.discriminator = {
        propertyName: "k",
        mapping: { a: refTo(file), b: "B" },
      }
    if (chance(0.05)) s.$id = "sid" + int(2)
    if (chance(0.05)) s.id = "legacy"
    if (chance(0.1)) shared.push(s)
    return s
  }
  // declare definition locations first so refs can point at them
  for (const file of files)
    for (const n of names.slice(0, 2 + int(5)))
      locs.push([file, [...container, n]])
  if (chance(0.3)) locs.push([files[0], []])
  for (const file of files) {
    const doc = {}
    if (file === files[0]) {
      if (kind === "oas3")
        Object.assign(doc, {
          openapi: "3.0.0",
          info: { title: "t", version: "1" },
        })
      if (kind === "swagger")
        Object.assign(doc, {
          swagger: "2.0",
          info: { title: "t", version: "1" },
        })
      if (kind === "schema")
        Object.assign(doc, {
          $schema: "http://json-schema.org/draft-07/schema#",
          type: "object",
        })
      if (kind === "schema2020")
        Object.assign(doc, {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
        })
      if (kind === "asyncapi2")
        Object.assign(doc, {
          asyncapi: "2.6.0",
          info: { title: "t", version: "1" },
        })
      if (kind === "asyncapi3")
        Object.assign(doc, {
          asyncapi: "3.0.0",
          info: { title: "t", version: "1" },
        })
    } else if (chance(0.2))
      doc.$schema = "http://json-schema.org/draft-04/schema#"
    let holder = doc
    for (const t of container) holder = holder[t] ??= {}
    for (const [f, tokens] of locs) {
      if (f !== file || tokens.length !== container.length + 1) continue
      const roll = r()
      // aliases, chains and pure loops
      holder[tokens[tokens.length - 1]] =
        roll < 0.2
          ? { $ref: refTo(file) }
          : roll < 0.25
            ? refNode(file, 0)
            : schema(file, 0)
    }
    if (file === files[0]) {
      if (kind === "oas3" || kind === "swagger") {
        doc.paths = {}
        for (let i = 0, n = 1 + int(3); i < n; i++) {
          const op = {
            responses: {
              200: {
                description: "ok",
                ...(kind === "oas3"
                  ? {
                      content: {
                        "application/json": {
                          schema: schema(file, 1),
                          example: chance(0.3) ? { $ref: refTo(file) } : 1,
                          examples: chance(0.2)
                            ? { e: { value: { $ref: refTo(file) } } }
                            : undefined,
                        },
                      },
                    }
                  : { schema: schema(file, 1) }),
              },
            },
          }
          if (chance(0.2))
            op.responses[200].links = { l: { operationRef: refTo(file) } }
          if (chance(0.2)) op.parameters = [{ $ref: refTo(file) }]
          doc.paths[`/p${i}`] = chance(0.15)
            ? { $ref: refTo(file) }
            : { get: op }
        }
      } else if (kind === "asyncapi2" || kind === "asyncapi3") {
        doc.channels = {
          c: {
            messages: { m: { payload: schema(file, 1) } },
            subscribe: {
              message: {
                $ref: refTo(file),
                examples: [{ payload: { $ref: "#/x" } }],
              },
            },
          },
        }
      } else {
        doc.properties = { root: schema(file, 1), other: refNode(file, 0) }
      }
      if (chance(0.05)) doc.$ref = refTo(file)
    } else if (chance(0.3)) doc.extra = schema(file, 1)
    // drop undefined members created above
    docs.set(file, JSON.parse(JSON.stringify(doc)))
  }
  // re-introduce shared objects across the parsed documents (YAML anchors)
  if (shared.length && chance(0.5)) {
    const main = docs.get(files[0])
    const any = [...docs.values()].find((d) => d[container[0]])
    if (any) {
      let holder = any
      for (const t of container) holder = holder?.[t]
      if (holder && typeof holder === "object") {
        const keys = Object.keys(holder)
        if (keys.length >= 2) holder[keys[1]] = holder[keys[0]]
      }
    }
    if (main.properties) main.properties.again = main.properties.root
  }
  if (chance(0.3)) docs.set("/f/text.md", "# text")
  return {
    name: `gen-${seed}`,
    kind: "gen",
    entry: chance(0.1) ? `${files[0]}#${ptr(container)}` : files[0],
    docs,
  }
}
