import { describe, expect, it, vi } from "vite-plus/test"
import {
  buildReferenceGraphSync,
  bundle,
  createBundler,
  dereference,
  dereferenceSync,
  GraphBuilder,
  MapDocumentSource,
} from "../src"

// Memoised resolution: every reference resolves as if it were resolved alone (1.1.0), but each shared part of a
// chain is walked once.

const resolverOf = (docs: Record<string, unknown>) => (id: string) =>
  docs[id] as object

describe("memoised reference resolution", () => {
  it("reports an error as the reference that reaches it wrote it", async () => {
    // C → A/description fails inside the walk of A/description; a reference to C reports the inner pointer,
    // a reference to A/description its own spelling
    const docs = {
      "/main.json": {
        properties: {
          viaC: { $ref: "a.json#/definitions/C" },
          direct: { $ref: "a.json#/definitions/A/description" },
          spelled: { $ref: "a.json#/definitions/%41/description" },
          again: { $ref: "a.json#/definitions/C" },
        },
      },
      "/a.json": {
        definitions: {
          A: { type: "string" },
          C: { $ref: "#/definitions/A/description" },
        },
      },
    }
    const { graph } = await createBundler("/main.json", resolverOf(docs))
    const errors = graph.sites.map((site) => site.error)
    expect(errors.map((e) => e?.ref)).toEqual([
      "/a.json#/definitions/A/description",
      "/a.json#/definitions/A/description",
      "/a.json#/definitions/%41/description",
      "/a.json#/definitions/A/description",
    ])
    expect(errors[2]?.tokens).toEqual(["definitions", "A", "description"])
    // every site gets its own detail object
    expect(new Set(errors).size).toBe(4)
    expect(errors[0]).not.toBe(errors[3])
  })

  it("gives every invalid pointer reached through a chain its own detail", () => {
    const documents = new Map<string, unknown>([
      [
        "/main.json",
        {
          a: { $ref: "#/definitions/X" },
          b: { $ref: "#/definitions/X" },
          definitions: { X: { $ref: "#/%zz" } },
        },
      ],
    ])
    const graph = buildReferenceGraphSync("/main.json", documents)
    const [a, b] = graph.sites
    expect(a.error).toMatchObject({ type: "invalid-pointer", tokens: [] })
    expect(a.error).not.toBe(b.error)
    expect(a.error?.tokens).not.toBe(b.error?.tokens)
  })

  it("hands out a copy of a memoised location", () => {
    const documents = new Map<string, unknown>([
      [
        "/main.json",
        {
          a: { $ref: "#/definitions/Alias/properties/p" },
          b: { $ref: "#/definitions/Alias/properties/p" },
          definitions: {
            Alias: { $ref: "#/definitions/T" },
            T: { properties: { p: { type: "string" } } },
          },
        },
      ],
    ])
    const builder = new GraphBuilder(new MapDocumentSource(documents))
    const first = builder.resolveRef(
      "/main.json",
      "#/definitions/Alias",
      new Set(),
      true,
    )
    const second = builder.resolveRef(
      "/main.json",
      "#/definitions/Alias",
      new Set(),
      true,
    )
    expect(first).toMatchObject({ kind: "found", tokens: ["definitions", "T"] })
    expect(second).toEqual(first)
    expect(
      second.kind === "found" &&
        first.kind === "found" &&
        second.tokens !== first.tokens,
    ).toBe(true)
  })

  it("does not use the memo for a caller's own guard", () => {
    const documents = new Map<string, unknown>([
      [
        "/main.json",
        {
          definitions: {
            A: { $ref: "#/definitions/B" },
            B: { $ref: "#/definitions/A", description: "b" },
          },
        },
      ],
    ])
    const builder = new GraphBuilder(new MapDocumentSource(documents))
    // memoise B (a `$ref` with content resolves to itself through the loop it closes)
    const fresh = builder.resolveRef(
      "/main.json",
      "#/definitions/B",
      new Set(),
      true,
    )
    const guarded = builder.resolveRef(
      "/main.json",
      "#/definitions/B",
      new Set(["/main.json#/definitions/B"]),
      true,
    )
    expect(fresh.kind).not.toBe("cycle")
    expect(guarded.kind).toBe("cycle")
  })

  it("resumes a resolution waiting for a document unless its stack was memoised meanwhile", async () => {
    // y resolves the chain a → b → c first (in the same wave x waits for b), so x starts afresh
    const docs = {
      "/main.json": {
        x: { $ref: "a.json" },
        y: { $ref: "a.json#/next" },
      },
      "/a.json": { next: { $ref: "b.json" } },
      "/b.json": { next: { $ref: "c.json" } },
      "/c.json": { type: "string" },
    }
    const resolver = vi.fn(resolverOf(docs))
    const { graph } = await createBundler("/main.json", resolver, {
      parallelCrawl: true,
    })
    expect(graph.sites.map((site) => site.target?.key)).toEqual([
      "/a.json#",
      "/b.json#",
      "/b.json#",
      "/c.json#",
    ])
    expect(resolver).toHaveBeenCalledTimes(4)
  })

  it("fails a resolution still waiting when the documents are pre-loaded", () => {
    const graph = buildReferenceGraphSync(
      "/main.json",
      new Map<string, unknown>([["/main.json", { x: { $ref: "a.json" } }]]),
    )
    expect(graph.errors).toMatchObject([
      { type: "missing", document: "/a.json" },
    ])
  })
})

describe("bundle", () => {
  it("refers to its own location when an inlined target contains the reference that inlines it", async () => {
    // 1.1.0 inlined the content again inside itself until it ran out of memory
    const docs = {
      "/f/main.yaml": {
        defs: { D: { allOf: [{ $ref: "sub/b.json#/defs/D" }, null] } },
      },
      "/f/a.yaml": {
        defs: {
          C: { properties: { p: { example: { $ref: "sub/b.json#" } } } },
        },
      },
      "/f/sub/b.json": {
        defs: { D: { allOf: [{ $ref: "../a.yaml#/defs/C" }, null] } },
      },
    }
    expect(await bundle("/f/main.yaml", resolverOf(docs))).toEqual({
      defs: {
        D: {
          allOf: [
            {
              allOf: [
                {
                  properties: {
                    p: {
                      example: {
                        defs: {
                          D: {
                            allOf: [{ $ref: "#/defs/D/allOf/0/allOf/0" }, null],
                          },
                        },
                      },
                    },
                  },
                },
                null,
              ],
            },
            null,
          ],
        },
      },
    })
  })

  it("does not take a value returned by onExit for a step", async () => {
    const docs = { "/main.json": { a: { $ref: "#/b" }, b: { c: 1 } } }
    const out = await bundle("/main.json", resolverOf(docs), {
      hooks: { onExit: () => ({ next: "not a step" }) as never },
    })
    expect(out).toEqual({ a: { $ref: "#/b" }, b: { c: 1 } })
  })
})

describe("cut mode reference memo", () => {
  const chainDoc = {
    "/main.json": {
      $schema: "http://json-schema.org/draft-07/schema#",
      properties: {
        x: { $ref: "#/definitions/A" },
        y: { $ref: "#/definitions/S" },
      },
      definitions: {
        A: { $ref: "#/definitions/B" },
        B: { $ref: "#/definitions/T" },
        T: {
          type: "object",
          properties: { back: { $ref: "#/definitions/A" } },
        },
        S: { $ref: "#/definitions/B", description: "s" },
      },
    },
  }

  it("resolves a shared chain once and keeps cycles and siblings as 1.1.0 does", async () => {
    const out: any = await dereference("/main.json", resolverOf(chainDoc), {
      cycles: "cut",
    })
    const { definitions: d, properties: p } = out
    expect(p.x).toBe(d.T)
    expect(d.A).toBe(d.T)
    expect(d.B).toBe(d.T)
    // the reference back into the chain lies on the cycle: the authored `$ref` node of B is kept
    expect(d.T.properties.back).toEqual({ $ref: "#/definitions/B" })
    // a reference with siblings gets a new object at every occurrence
    expect(p.y).toEqual({ ...d.T, description: "s" })
    expect(p.y).not.toBe(d.S)
  })

  const loop = new Map<string, unknown>([
    [
      "/main.json",
      {
        $schema: "http://json-schema.org/draft-07/schema#",
        properties: { r: { $ref: "#/definitions/R" } },
        definitions: {
          R: { $ref: "#/definitions/T" },
          T: { properties: { inner: { $ref: "#/definitions/R" } } },
        },
      },
    ],
  ])

  it("keeps a chain into a target being built as written", () => {
    const out: any = dereferenceSync("/main.json", loop, { cycles: "cut" })
    expect(out.properties.r).toEqual({ $ref: "#/definitions/T" })
    expect(out.definitions.T.properties.inner).toEqual({
      $ref: "#/definitions/T",
    })
  })

  it("links a chain through a cycle decision", () => {
    const out: any = dereferenceSync("/main.json", loop, {
      cycles: "cut",
      hooks: { onCycle: () => "link" },
    })
    expect(out.definitions.R).toBe(out.definitions.T)
  })
})
