import { describe, expect, it, vi } from "vite-plus/test"
import {
  applySiblings,
  buildReferenceGraphSync,
  bundle,
  createBundler,
  dereference,
  dereferenceSync,
  MapDocumentSource,
  type DocumentSource,
  planBundle,
  type Target,
} from "../src"

const SCHEMA = "http://json-schema.org/draft-07/schema#"

/** `#/b/properties/p` walks through `b`, a `$ref` with a `properties` sibling: the target is a merged copy. */
const merged = {
  "/main.json": {
    $schema: SCHEMA,
    properties: {
      a: { $ref: "#/b/properties/p" },
      q: { $ref: "#/b/properties/p" },
    },
    b: {
      $ref: "#/c",
      properties: { p: { $ref: "#/d", description: "own" } },
    },
    c: {
      properties: {
        p: { type: "object", properties: { x: { $ref: "#/d" } } },
      },
    },
    d: { type: "string" },
  },
}

/** Two alias layers with siblings: their merged siblings hold a reference unknown to the graph. */
const twoLayers = {
  "/main.json": {
    $schema: SCHEMA,
    properties: { x: { $ref: "#/definitions/X" } },
    definitions: {
      X: {
        $ref: "#/definitions/Y",
        properties: { a: { $ref: "#/definitions/Z", description: "x" } },
      },
      Y: { $ref: "#/definitions/W", properties: { a: { type: "object" } } },
      W: { type: "object" },
      Z: { $ref: "#/definitions/X" },
    },
  },
}

const resolverOf = (docs: Record<string, unknown>) => (id: string) =>
  docs[id] as object

describe("targets merged on the way", () => {
  it("emits a merged target in every mode", async () => {
    for (const cycles of ["pointer", "js", "cut"] as const) {
      const out: any = await dereference("/main.json", resolverOf(merged), {
        cycles,
      })
      expect(out.properties.a).toMatchObject({ description: "own" })
    }
    const pointer: any = await dereference("/main.json", resolverOf(merged))
    expect(pointer.properties.a).toEqual({
      type: "object",
      properties: { x: { type: "string" } },
      description: "own",
    })
    expect(pointer.properties.q).toBe(pointer.properties.a)
    const { graph } = await createBundler("/main.json", resolverOf(merged))
    expect(graph.sites.map((site) => site.target?.key)).toEqual([
      "/main.json#/b/properties/p#synthetic",
      "/main.json#/b/properties/p#synthetic",
      "/main.json#/c",
      "/main.json#/d",
      "/main.json#/d",
      "/main.json#/d",
    ])
  })

  it("starts at a merged location missing from the raw document", async () => {
    const docs = {
      "/main.json": {
        b: { $ref: "#/c", properties: { p: { description: "own" } } },
        c: {
          properties: {
            p: { properties: { x: { $ref: "#/d" }, y: { $ref: "#/d" } } },
          },
        },
        d: { type: "string" },
      },
    }
    expect(
      await dereference(
        "/main.json#/b/properties/p/properties",
        resolverOf(docs),
        {
          cycles: "cut",
        },
      ),
    ).toEqual({ x: { type: "string" }, y: { type: "string" } })
  })

  it("starts at a merged entry pointer", async () => {
    const out = await dereference(
      "/main.json#/b/properties/p",
      resolverOf(merged),
      { cycles: "cut" },
    )
    expect(out).toEqual({
      type: "object",
      properties: { x: { type: "string" } },
      description: "own",
    })
    expect(
      await bundle("/main.json#/b/properties/p", resolverOf(merged)),
    ).toEqual({
      $ref: "#/definitions/d",
      type: "object",
      properties: { x: { $ref: "#/definitions/d" } },
      description: "own",
      definitions: { d: { type: "string" } },
    })
  })

  it("resolves references inside merged siblings", async () => {
    const pointer: any = await dereference("/main.json", resolverOf(twoLayers))
    expect(pointer.properties.x.properties.a).toEqual({
      type: "object",
      $ref: "#/properties/x",
      description: "x",
    })
    const kept: any = await dereference("/main.json", resolverOf(twoLayers), {
      hooks: { onCycle: () => "keep" },
    })
    expect(kept.properties.x.properties.a.$ref).toBe("#/definitions/Z")
    const linked: any = await dereference("/main.json", resolverOf(twoLayers), {
      hooks: { onCycle: () => "link" },
    })
    expect(linked.properties.x.properties.a).toEqual({
      type: "object",
      description: "x",
    })
    const replaced: any = await dereference(
      "/main.json",
      resolverOf(twoLayers),
      {
        fullCrawl: true,
        hooks: { onCrawl: vi.fn(), onCycle: () => ({ value: 1 }) },
      },
    )
    expect(replaced.properties.x.properties.a).toBe(1)
    const cut: any = await dereference("/main.json", resolverOf(twoLayers), {
      cycles: "cut",
      hooks: { onCycle: () => "link" },
    })
    expect(cut.properties.x.properties.a.description).toBe("x")
  })
})

describe("entry and document failures", () => {
  it("reads a document whose path holds a malformed percent escape as written", async () => {
    const docs = {
      "/main.json": {
        $schema: SCHEMA,
        properties: { a: { $ref: "100%.json#/definitions/A" } },
      },
      "/100%.json": { definitions: { A: { type: "string" } } },
    }
    const out = (await dereference("/main.json", resolverOf(docs))) as {
      properties: { a: unknown }
    }
    expect(out.properties.a).toEqual({ type: "string" })
    const bundled = (await bundle("/main.json", resolverOf(docs))) as {
      properties: { a: { $ref: string } }
    }
    expect(bundled.properties.a.$ref).toMatch(/^#\//)
    const onError = vi.fn()
    const missing = (await dereference(
      "/main.json",
      resolverOf({ "/main.json": docs["/main.json"] }),
      { hooks: { onError } },
    )) as { properties: { a: unknown } }
    expect(missing.properties.a).toEqual({ $ref: "100%.json#/definitions/A" })
    expect(onError.mock.calls[0]?.[2]).toMatchObject({
      type: "missing",
      document: "/100%.json",
    })
  })

  it("rejects an entry pointer that runs into a pure loop or is not a pointer", async () => {
    const docs = {
      "/main.json": { a: { $ref: "#/b" }, b: { $ref: "#/a" } },
    }
    await expect(
      dereference("/main.json#/a/x", resolverOf(docs)),
    ).rejects.toMatchObject({ detail: { type: "cycle-without-content" } })
    await expect(
      dereference("/main.json#bad", resolverOf(docs)),
    ).rejects.toMatchObject({ detail: { type: "invalid-pointer" } })
  })

  it("builds from a document source that has not loaded everything", () => {
    const documents = new Map<string, unknown>([
      ["/main.json", { x: { $ref: "a.json" }, y: { $ref: "b.json" } }],
      ["/b.json", undefined],
    ])
    const loaded = new MapDocumentSource(documents)
    const source: DocumentSource = {
      get: (id) => (id === "/a.json" ? undefined : loaded.get(id)),
    }
    const graph = buildReferenceGraphSync("/main.json", source)
    expect(graph.errors.map((error) => [error.type, error.document])).toEqual([
      ["missing", "/b.json"],
      ["missing", "/a.json"],
    ])
    expect(graph.documentOf("/b.json")).toBeUndefined()
    expect(() => buildReferenceGraphSync("/a.json", source)).toThrowError(
      expect.objectContaining({
        detail: expect.objectContaining({
          type: "missing",
          document: "/a.json",
        }),
      }),
    )
  })

  it("validates the dereference options", async () => {
    const docs = { "/main.json": {} }
    await expect(
      dereference("/main.json", resolverOf(docs), {
        failedTargets: "x" as never,
      }),
    ).rejects.toThrow(TypeError)
    expect(() =>
      dereferenceSync("/main.json", new Map(Object.entries(docs)), {
        enableCircular: true,
        cycles: "cut",
      }),
    ).toThrow(TypeError)
  })
})

describe("bundler", () => {
  it("plans another definition container on request and keeps targets added while dereferencing", async () => {
    const docs = {
      "/main.json": {
        $schema: SCHEMA,
        properties: { x: { $ref: "a.json" } },
      },
      "/a.json": { type: "string" },
    }
    const bundler = await createBundler("/main.json", resolverOf(docs))
    expect(bundler.bundle({ definitions: { container: "/$defs" } })).toEqual({
      $schema: SCHEMA,
      properties: { x: { $ref: "#/$defs/a" } },
      $defs: { a: { type: "string" } },
    })
    const twice = await createBundler("/main.json", resolverOf(twoLayers))
    const first = twice.bundle()
    twice.dereference()
    expect(twice.bundle()).toEqual(first)
  })
})

describe("siblings", () => {
  it("applies no siblings", () => {
    const target = { a: 1 }
    expect(applySiblings("merge", target, null)).toBe(target)
    expect(applySiblings("merge", target, undefined)).toBe(target)
    expect(applySiblings("merge", [1], { a: 1 })).toEqual([1])
  })
})

describe("more shapes", () => {
  it("keeps array holes", async () => {
    const holes: unknown[] = Array.from({ length: 3 })
    holes.length = 0
    holes[0] = 1
    holes[2] = 3
    const docs = {
      "/main.json": {
        $schema: SCHEMA,
        properties: { x: { $ref: "#/definitions/A" } },
        definitions: { A: { enum: holes }, B: { type: "string" } },
      },
    }
    const out: any = await dereference("/main.json", resolverOf(docs), {
      cycles: undefined,
    })
    expect(out.properties.x.enum.length).toBe(3)
    expect(1 in out.properties.x.enum).toBe(false)
  })

  it("follows the graph to a merged location missing from the raw document", async () => {
    const docs = {
      "/main.json": {
        $schema: SCHEMA,
        properties: {
          a: { $ref: "#/b/properties/p/properties/x" },
          b2: { $ref: "#/b/properties/%70" },
          b1: { $ref: "#/b/properties/p" },
        },
        b: merged["/main.json"].b,
        c: merged["/main.json"].c,
        d: { type: "string" },
      },
    }
    const cut: any = await dereference("/main.json", resolverOf(docs), {
      cycles: "cut",
    })
    expect(cut.properties.a).toEqual({ type: "string" })
    const bundled = await bundle("/main.json", resolverOf(docs))
    expect(bundled.properties).toEqual({
      a: { $ref: "#/definitions/d" },
      b2: { $ref: "#/definitions/p" },
      b1: { $ref: "#/definitions/p1" },
    })
  })

  it("merges sibling layers that close a JS cycle (1.1.0 overflowed the stack)", async () => {
    const docs = {
      "/main.json": {
        $schema: SCHEMA,
        properties: { x: { $ref: "#/definitions/A" } },
        definitions: {
          A: {
            properties: {
              self: {
                $ref: "#/definitions/S",
                properties: { k: { $ref: "#/definitions/A" } },
              },
            },
          },
          S: {
            $ref: "#/definitions/A",
            properties: { k: { description: "s" } },
          },
        },
      },
    }
    const js: any = await dereference("/main.json", resolverOf(docs), {
      cycles: "js",
    })
    const self = js.properties.x.properties.self
    // the sibling `k` merges into the linked (cyclic) target output
    expect(self.properties.k).toBe(self.properties.self.properties.k)
    const kept: any = await dereference("/main.json", resolverOf(docs), {
      cycles: "js",
      hooks: { onCycle: () => "keep" },
    })
    expect(kept.properties.x.properties.self).toBe(
      docs["/main.json"].definitions.S,
    )
    const pointer: any = await dereference("/main.json", resolverOf(docs))
    expect(pointer.properties.x.properties.self).toEqual({
      $ref: "#/properties/x",
      properties: { k: { description: "s", $ref: "#/properties/x" } },
    })
  })

  it("inlines a reference to a `$ref` with siblings that points to itself", async () => {
    const docs = {
      "/main.json": { a: { $ref: "b.json#/X" } },
      "/b.json": { X: { $ref: "#/X", description: "d" } },
    }
    expect(await bundle("/main.json", resolverOf(docs))).toEqual({
      a: { $ref: "#/a", description: "d" },
    })
    expect(
      await dereference("/main.json", resolverOf(docs), { cycles: "js" }),
    ).toEqual({
      a: { description: "d" },
    })
  })
})

describe("remaining paths", () => {
  it("keeps a cycle at a reference that only exists in merged siblings", async () => {
    const docs = {
      "/main.json": {
        $schema: SCHEMA,
        properties: { x: { $ref: "#/definitions/A" } },
        definitions: {
          A: {
            properties: {
              self: {
                $ref: "#/definitions/S",
                properties: { k: { $ref: "#/definitions/A" } },
              },
            },
          },
          S: {
            $ref: "#/definitions/A",
            properties: { k: { description: "s" } },
          },
        },
      },
    }
    const kinds: string[] = []
    await dereference("/main.json", resolverOf(docs), {
      cycles: "js",
      hooks: {
        onCycle: (ref, _ctx, info) => {
          kinds.push(info.site.node ? "site" : `merged ${ref}`)
          return info.site.node ? undefined : "keep"
        },
      },
    })
    expect(kinds).toEqual(["site", "merged /properties/x", "site"])
  })

  it("walks through a `$ref` with siblings to a primitive target", async () => {
    const docs = {
      "/main.json": {
        a: { $ref: "#/b/properties/p" },
        b: { $ref: "#/n", properties: { p: { type: "string" } } },
        n: 5,
      },
    }
    expect(
      ((await dereference("/main.json", resolverOf(docs))) as any).a,
    ).toEqual({ type: "string" })
  })

  it("indexes targets added after the plan was made", async () => {
    const docs = {
      "/main.json": {
        $schema: SCHEMA,
        properties: { x: { $ref: "a.json#/definitions/A" } },
      },
      "/a.json": {
        definitions: { A: { type: "object" }, B: { properties: { c: {} } } },
      },
    }
    const { graph } = await createBundler("/main.json", resolverOf(docs))
    const plan = planBundle(graph)
    expect(plan.locateRef("/a.json", ["definitions", "A", "type"])).toEqual([
      "definitions",
      "A",
      "type",
    ])
    const site = graph.lookupRef("/a.json", "#/definitions/B")
    expect(site.target?.key).toBe("/a.json#/definitions/B")
    expect(plan.location(site.target as Target)).toBeUndefined()
    expect(
      plan.locateRef("/a.json", ["definitions", "B", "properties"]),
    ).toBeUndefined()
  })
})
