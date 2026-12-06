import { describe, expect, it, vi } from "vite-plus/test"
import {
  bundle,
  bundleSync,
  createBundler,
  dereference,
  dereferenceSync,
  RefResolver,
} from "../src"

// No depth limits: chains, nesting and lattices far deeper than the call stack, in every mode.

type Docs = Record<string, unknown>
const SCHEMA = "http://json-schema.org/draft-07/schema#"
const modes = ["pointer", "js", "cut"] as const

const resolverOf = (docs: Docs) => (id: string) => docs[id] as object
const mapOf = (docs: Docs) => new Map(Object.entries(docs))

/** a0 → a1 → … → a(n-1) → { type: "string" }, every hop a definition. */
const chain = (n: number): Docs => {
  const definitions: Record<string, unknown> = {}
  for (let i = 0; i < n - 1; i++) {
    definitions[`a${i}`] = { $ref: `#/definitions/a${i + 1}` }
  }
  definitions[`a${n - 1}`] = { type: "string" }
  return {
    "/main.json": {
      $schema: SCHEMA,
      properties: { x: { $ref: "#/definitions/a0" } },
      definitions,
    },
  }
}

/** The same chain through n documents. */
const files = (n: number): Docs => {
  const docs: Docs = {
    "/main.json": { $schema: SCHEMA, properties: { x: { $ref: "d0.json" } } },
  }
  for (let i = 0; i < n - 1; i++) {
    docs[`/d${i}.json`] = { $ref: `d${i + 1}.json` }
  }
  docs[`/d${n - 1}.json`] = { type: "string" }
  return docs
}

/** n levels of nesting with a reference at the bottom and a pointer of 2n tokens to the bottom. */
const nested = (n: number): Docs => {
  let node: unknown = { $ref: "#/definitions/leaf" }
  for (let i = 0; i < n; i++) node = { properties: { x: node } }
  return {
    "/main.json": {
      $schema: SCHEMA,
      properties: {
        root: node,
        deep: { $ref: `#/properties/root${"/properties/x".repeat(n)}` },
      },
      definitions: { leaf: { type: "string" } },
    },
  }
}

/** n levels of nesting whose bottom refers back to the top. */
const nestedCycle = (n: number): Docs => {
  let node: unknown = { $ref: "#/definitions/top" }
  for (let i = 0; i < n; i++) node = { properties: { x: node } }
  return {
    "/main.json": {
      $schema: SCHEMA,
      properties: { root: { $ref: "#/definitions/top" } },
      definitions: { top: node },
    },
  }
}

/** `$ref` with siblings nested in siblings, n levels. */
const siblings = (n: number): Docs => {
  let node: unknown = { $ref: "#/definitions/leaf" }
  for (let i = 0; i < n; i++) {
    node = { $ref: "#/definitions/leaf", properties: { x: node } }
  }
  return {
    "/main.json": {
      $schema: SCHEMA,
      properties: { root: node },
      definitions: { leaf: { type: "object" } },
    },
  }
}

/** Level i refers to level i+1 twice: 2^n paths over n definitions. */
const lattice = (n: number): Docs => {
  const definitions: Record<string, unknown> = {}
  for (let i = 0; i < n; i++) {
    definitions[`l${i}`] = {
      allOf: [
        { $ref: `#/definitions/l${i + 1}` },
        { properties: { a: { $ref: `#/definitions/l${i + 1}` } } },
      ],
    }
  }
  definitions[`l${n}`] = { type: "string" }
  return {
    "/main.json": {
      $schema: SCHEMA,
      properties: { x: { $ref: "#/definitions/l0" } },
      definitions,
    },
  }
}

const deepValue = (n: number, leaf: unknown = { v: 1 }) => {
  let value: unknown = leaf
  for (let i = 0; i < n; i++) value = { a: value }
  return value
}

/** How many times `keys` repeat along `value` (iterative; a JS cycle ends it). */
const depthAlong = (value: unknown, ...keys: string[]): number => {
  let depth = 0
  let node = value as Record<string, unknown>
  const seen = new Set<unknown>()
  while (!seen.has(node)) {
    seen.add(node)
    for (const key of keys) {
      if (!node || typeof node !== "object" || !(key in node)) return depth
      node = node[key] as Record<string, unknown>
    }
    depth++
  }
  return depth
}

describe("no depth limits", () => {
  it(
    "resolves a chain of 30 000 references in every mode",
    { timeout: 120_000 },
    async () => {
      const docs = chain(30_000)
      const bundled = await bundle("/main.json", resolverOf(docs))
      expect(bundled.properties.x).toEqual({ $ref: "#/definitions/a0" })
      for (const cycles of modes) {
        const out: any = await dereference("/main.json", resolverOf(docs), {
          cycles,
        })
        expect(out.properties.x).toEqual({ type: "string" })
        expect(out.definitions.a0).toEqual({ type: "string" })
        expect(out.definitions.a29998).toEqual({ type: "string" })
      }
      const sync: any = dereferenceSync("/main.json", mapOf(docs), {
        cycles: "cut",
      })
      expect(sync.definitions.a5).toEqual({ type: "string" })
      expect(bundleSync("/main.json", mapOf(docs)).definitions.a1).toEqual({
        $ref: "#/definitions/a2",
      })
    },
  )

  it(
    "resolves a chain through 10 000 documents",
    { timeout: 120_000 },
    async () => {
      const docs = files(10_000)
      const bundled = await bundle("/main.json", resolverOf(docs))
      expect(bundled.properties.x).toEqual({ $ref: "#/definitions/d9999" })
      expect(bundled.definitions.d9999).toEqual({ type: "string" })
      for (const cycles of modes) {
        const out: any = await dereference("/main.json", resolverOf(docs), {
          cycles,
        })
        expect(out.properties.x).toEqual({ type: "string" })
      }
    },
  )

  it("loads a chain of documents one per wave and resolves it once", async () => {
    const docs = files(500)
    const resolver = vi.fn(resolverOf(docs))
    const bundler = await createBundler("/main.json", resolver)
    expect(resolver).toHaveBeenCalledTimes(500 + 1)
    expect(bundler.errors).toEqual([])
    expect(bundler.graph.sites[0].target?.key).toBe("/d499.json#")
  })

  it(
    "walks 100 000 levels of nesting and a pointer of 200 000 tokens",
    { timeout: 120_000 },
    async () => {
      const docs = nested(100_000)
      const bundled = await bundle("/main.json", resolverOf(docs))
      expect(depthAlong(bundled.properties.root, "properties", "x")).toBe(
        100_000,
      )
      for (const cycles of modes) {
        const out: any = await dereference("/main.json", resolverOf(docs), {
          cycles,
        })
        expect(out.properties.deep).toEqual({ type: "string" })
        expect(depthAlong(out.properties.root, "properties", "x")).toBe(100_000)
      }
    },
  )

  it(
    "keeps a cycle through 50 000 levels of nesting",
    { timeout: 120_000 },
    async () => {
      const docs = nestedCycle(50_000)
      for (const cycles of modes) {
        const out: any = await dereference("/main.json", resolverOf(docs), {
          cycles,
        })
        expect(
          depthAlong(out.properties.root, "properties", "x"),
        ).toBeGreaterThan(49_999)
      }
      const bundled = await bundle("/main.json", resolverOf(docs))
      expect(depthAlong(bundled.definitions.top, "properties", "x")).toBe(
        50_000,
      )
    },
  )

  it(
    "emits 1 000 levels of `$ref` siblings nested in siblings",
    { timeout: 120_000 },
    async () => {
      const docs = siblings(1_000)
      for (const siblingStrategy of ["merge", "allOf"] as const) {
        const bundled = await bundle("/main.json", resolverOf(docs), {
          siblingStrategy,
        })
        expect(
          bundled.properties.root.$ref ?? bundled.properties.root.allOf,
        ).toBeDefined()
        for (const cycles of modes) {
          const out: any = await dereference("/main.json", resolverOf(docs), {
            cycles,
            siblingStrategy,
          })
          const key = siblingStrategy === "merge" ? "properties" : "allOf"
          expect(out.properties.root[key]).toBeDefined()
        }
      }
    },
  )

  it(
    "resolves a lattice of 2^2000 paths over 2 000 definitions in linear time",
    { timeout: 120_000 },
    async () => {
      const docs = lattice(2_000)
      for (const cycles of modes) {
        const out: any = await dereference("/main.json", resolverOf(docs), {
          cycles,
        })
        expect(out.definitions.l1999.allOf[0]).toEqual({ type: "string" })
      }
      const bundled = await bundle("/main.json", resolverOf(docs))
      expect(bundled.definitions.l0.allOf[0]).toEqual({
        $ref: "#/definitions/l1",
      })
    },
  )

  it(
    "copies, merges and signs sibling content 50 000 levels deep",
    { timeout: 120_000 },
    async () => {
      const deep = deepValue(50_000)
      const docs = {
        "/main.json": {
          openapi: "3.0.0",
          components: {
            schemas: {
              A: { type: "object", enum: [deep], properties: deep },
              B: { $ref: "#/components/schemas/A", properties: deep },
              C: { $ref: "#/components/schemas/B", description: "c" },
            },
          },
        },
      }
      for (const cycles of modes) {
        const out: any = await dereference("/main.json", resolverOf(docs), {
          cycles,
        })
        expect(depthAlong(out.components.schemas.C.properties, "a")).toBe(
          50_000,
        )
        expect(out.components.schemas.C.description).toBe("c")
      }
      const bundled = await bundle("/main.json", resolverOf(docs))
      expect(depthAlong(bundled.components.schemas.B.properties, "a")).toBe(
        50_000,
      )
    },
  )

  it(
    "resolves a pointer that goes through 20 000 nested references with RefResolver",
    { timeout: 120_000 },
    async () => {
      // a_i = { $ref: "#/definitions/a(i+1)/n" }: each walk meets the next reference before its last token
      const n = 20_000
      const definitions: Record<string, unknown> = {}
      for (let i = 0; i < n; i++) {
        definitions[`a${i}`] = { $ref: `#/definitions/a${i + 1}/n` }
      }
      let last: unknown = { type: "string" }
      for (let i = 0; i <= n; i++) last = { n: last }
      definitions[`a${n}`] = last
      const docs = { "/main.json": { definitions } }
      const resolver = new RefResolver("/main.json", resolverOf(docs))
      expect(await resolver.resolvePointer("/definitions/a0/n")).toEqual({
        filePath: "/main.json",
        value: { type: "string" },
        found: true,
      })
    },
  )
})
