// cycles: "cut", literals: false, failedTargets: "raw"
import { describe, expect, it, vi } from "vite-plus/test"
import { createBundler, dereference, dereferenceSync } from "../src"

const cut = {
  cycles: "cut",
  literals: false,
  siblingStrategy: "ignore",
  failedTargets: "raw",
} as const
const one = (doc: unknown, options: object = cut) =>
  dereferenceSync(
    "/spec/root.json",
    new Map([["/spec/root.json", doc]]),
    options,
  ) as any
const many = (docs: Record<string, unknown>, options: object = cut) =>
  dereferenceSync(
    "/spec/root.json",
    new Map(Object.entries(docs).map(([k, v]) => [`/spec/${k}`, v])),
    options,
  ) as any

const twoMemberCycle = () => ({
  openapi: "3.0.0",
  paths: {
    "/x": {
      get: {
        responses: {
          200: {
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/A" },
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      A: {
        type: "object",
        properties: { b: { $ref: "#/components/schemas/B" } },
      },
      B: {
        type: "object",
        properties: { a: { $ref: "#/components/schemas/A" } },
      },
    },
  },
})

describe("cycles: cut", () => {
  it("D1 two-member cycle: both directions kept, one shared object per target", () => {
    const onCycle = vi.fn()
    const r = one(twoMemberCycle(), { ...cut, hooks: { onCycle } })
    const schema =
      r.paths["/x"].get.responses[200].content["application/json"].schema
    expect(schema).toEqual({
      type: "object",
      properties: { b: { $ref: "#/components/schemas/B" } },
    })
    expect(r.components.schemas.B).toEqual({
      type: "object",
      properties: { a: { $ref: "#/components/schemas/A" } },
    })
    expect(schema).toBe(r.components.schemas.A)
    expect(onCycle).toHaveBeenCalledTimes(2)
  })

  it("D2 self cycle", () => {
    const doc = {
      components: {
        schemas: {
          Node: {
            properties: {
              next: { $ref: "#/components/schemas/Node" },
              v: { type: "string" },
            },
          },
        },
      },
      use: { $ref: "#/components/schemas/Node" },
    }
    const r = one(doc)
    expect(r.use).toEqual({
      properties: {
        next: { $ref: "#/components/schemas/Node" },
        v: { type: "string" },
      },
    })
    expect(r.use).toBe(r.components.schemas.Node)
    expect(r.use.properties.next).toBe(
      doc.components.schemas.Node.properties.next,
    )
  })

  it("D3 three-member cycle with an exit edge", () => {
    const r = one({
      s: {
        A: { x: { $ref: "#/s/B" } },
        B: { y: { $ref: "#/s/C" } },
        C: { z: { $ref: "#/s/A" }, w: { $ref: "#/s/D" } },
        D: { leaf: 1 },
      },
      top: { $ref: "#/s/B" },
    })
    expect(r).toEqual({
      s: {
        A: { x: { $ref: "#/s/B" } },
        B: { y: { $ref: "#/s/C" } },
        C: { z: { $ref: "#/s/A" }, w: { leaf: 1 } },
        D: { leaf: 1 },
      },
      top: { y: { $ref: "#/s/C" } },
    })
    expect(r.s.C.w).toBe(r.s.D)
  })

  it("D4 shared target identity", () => {
    const r = one({
      s: { T: { type: "string" } },
      a: { $ref: "#/s/T" },
      b: { $ref: "#/s/T" },
    })
    expect(r.a).toEqual({ type: "string" })
    expect(r.a).toBe(r.b)
    expect(r.a).toBe(r.s.T)
  })

  it("D5 alias chain", () => {
    const r = one({ a: { $ref: "#/b" }, b: { $ref: "#/c" }, c: { v: 1 } })
    expect(r).toEqual({ a: { v: 1 }, b: { v: 1 }, c: { v: 1 } })
    expect(r.a).toBe(r.c)
    expect(r.b).toBe(r.c)
  })

  it("D6 reference to a sibling inside a cycle member (stem rule)", () => {
    const r = one({
      s: { A: { p: { $ref: "#/s/A/q" }, q: { r: { $ref: "#/s/A" } } } },
    })
    expect(r).toEqual({
      s: { A: { p: { r: { $ref: "#/s/A" } }, q: { r: { $ref: "#/s/A" } } } },
    })
  })

  it("D7 cycle through array items", () => {
    const r = one({
      s: { L: { items: [{ $ref: "#/s/L" }, { $ref: "#/s/T" }] }, T: { t: 1 } },
    })
    expect(r).toEqual({
      s: { L: { items: [{ $ref: "#/s/L" }, { t: 1 }] }, T: { t: 1 } },
    })
  })

  it("D8 cycle through a $ref with siblings", () => {
    const r = one({
      a: { $ref: "#/b", description: "x" },
      b: { props: { a: { $ref: "#/a" } } },
    })
    expect(r).toEqual({
      a: { $ref: "#/b", description: "x" },
      b: { props: { a: { $ref: "#/b", description: "x" } } },
    })
  })

  it("D9 cross-file cycle: the document stack decides", () => {
    const r = many({
      "root.json": { x: { $ref: "./a.json" }, y: { $ref: "./b.json" } },
      "a.json": { title: "A", next: { $ref: "./b.json" } },
      "b.json": {
        title: "B",
        back: { $ref: "./a.json" },
        leaf: { $ref: "./c.json#/defs/L" },
      },
      "c.json": { defs: { L: { type: "string" } } },
    })
    expect(r).toEqual({
      x: {
        title: "A",
        next: {
          title: "B",
          back: { $ref: "./a.json" },
          leaf: { type: "string" },
        },
      },
      y: {
        title: "B",
        back: { title: "A", next: { $ref: "./b.json" } },
        leaf: { type: "string" },
      },
    })
  })

  it("D10 external document referencing back into the entry document", () => {
    const r = many({
      "root.json": {
        defs: { R: { ext: { $ref: "./e.json" } } },
        use: { $ref: "#/defs/R" },
      },
      "e.json": { back: { $ref: "./root.json#/defs/R" }, val: 1 },
    })
    expect(r).toEqual({
      defs: { R: { ext: { back: { ext: { $ref: "./e.json" } }, val: 1 } } },
      use: { ext: { back: { ext: { $ref: "./e.json" } }, val: 1 } },
    })
  })

  it("D11 external self cycle keeps the local $ref of the external document", () => {
    const r = many({
      "root.json": { z: { $ref: "./s.json#/defs/Node" } },
      "s.json": {
        defs: { Node: { kids: { items: { $ref: "#/defs/Node" } } } },
      },
    })
    expect(r).toEqual({ z: { kids: { items: { $ref: "#/defs/Node" } } } })
  })

  it("D12 failed targets: raw nodes, local pointers through raw members, one error per failing site", async () => {
    const doc = {
      components: {
        x: { $ref: "./missing.yaml", list: [1], extra: { a: 1 } },
        y: { $ref: "./missing2.yaml#/z" },
      },
      paths: {
        p: { $ref: "#/components/x/list" },
        q: { $ref: "#/components/y" },
      },
    }
    const onError = vi.fn()
    const resolver = async (id: string) => {
      if (id === "/spec/root.json") return doc
      throw new Error(`ENOENT ${id}`)
    }
    const r: any = await dereference("/spec/root.json", resolver, {
      ...cut,
      hooks: { onError },
    })
    expect(r.components).toEqual(doc.components)
    expect(r.paths).toEqual({ p: [1], q: { $ref: "./missing2.yaml#/z" } })
    expect(onError).toHaveBeenCalledTimes(2)
    expect(
      onError.mock.calls
        .map((c) => c[1].path.join("/"))
        .sort((x: string, y: string) => x.localeCompare(y)),
    ).toEqual(["components/x", "components/y"])

    const keep = vi.fn()
    const k: any = await dereference("/spec/root.json", resolver, {
      ...cut,
      failedTargets: "keep",
      hooks: { onError: keep },
    })
    expect(k.paths).toEqual({
      p: { $ref: "#/components/x/list" },
      q: { $ref: "#/components/y" },
    })
  })

  it("D13 output does not depend on key order", () => {
    const a = one(twoMemberCycle())
    const reordered = {
      components: {
        schemas: {
          B: twoMemberCycle().components.schemas.B,
          A: twoMemberCycle().components.schemas.A,
        },
      },
      openapi: "3.0.0",
      paths: twoMemberCycle().paths,
    }
    const b = one(reordered)
    expect(b).toEqual(a)
  })

  it("D14 literal locations", async () => {
    const doc = () => ({
      openapi: "3.0.0",
      components: {
        examples: { E: { value: { $ref: "#/components/schemas/S" } } },
        schemas: { S: { type: "string" } },
      },
    })
    expect(one(doc()).components.examples.E.value).toEqual({ type: "string" })
    expect(one(doc(), {}).components.examples.E.value).toEqual({
      $ref: "#/components/schemas/S",
    })
    const viaAsync: any = await dereference(
      "/spec/root.json",
      async () => doc(),
      { rules: { "/**": {} }, literals: false },
    )
    expect(viaAsync.components.examples.E.value).toEqual({ type: "string" })
  })

  it("D15 ancestral reference is kept", () => {
    const doc = { a: { b: { c: { $ref: "#/a" } } } }
    const r = one(doc)
    expect(r).toEqual(doc)
    expect(r.a.b.c).toBe(doc.a.b.c)
  })

  it("D16 pure reference loop: kept as authored", () => {
    const r = one({
      a: { $ref: "#/b" },
      b: { $ref: "#/a" },
      c: { $ref: "#/a" },
    })
    expect(r).toEqual({
      a: { $ref: "#/b" },
      b: { $ref: "#/a" },
      c: { $ref: "#/a" },
    })
  })

  it("D17 reference to the whole document is ancestral", () => {
    const onCycle = vi.fn()
    const r = one(
      { a: { b: { $ref: "#" } }, c: 1 },
      { ...cut, hooks: { onCycle } },
    )
    expect(r).toEqual({ a: { b: { $ref: "#" } }, c: 1 })
    expect(onCycle).toHaveBeenCalledTimes(1)
    expect(onCycle.mock.calls[0][2].kind).toBe("ancestor")
  })

  it("D18 option validation", async () => {
    expect(() => one({}, { cycles: "cut", enableCircular: true })).toThrow(
      TypeError,
    )
    expect(() => one({}, { cycles: "bogus" })).toThrow(TypeError)
    const bundler = await createBundler("/spec/root.json", async () => ({
      a: 1,
    }))
    expect(() => bundler.dereference({ literals: false })).toThrow(TypeError)
    const merged = one(
      { a: { $ref: "#/b", d: 1 }, b: { v: 1 } },
      { ...cut, siblingStrategy: "merge" },
    )
    expect(merged.a).toEqual({ v: 1, d: 1 })
  })
})

describe("onCycle hook (all modes)", () => {
  it("D21 arguments in cut mode", () => {
    const doc = twoMemberCycle()
    const onCycle = vi.fn()
    one(doc, { ...cut, hooks: { onCycle } })
    const calls = onCycle.mock.calls
    expect(calls.map((c) => c[2].kind)).toEqual(["stem", "stem"])
    expect(
      calls
        .map((c) => c[2].ref)
        .sort((x: string, y: string) => x.localeCompare(y)),
    ).toEqual(["#/components/schemas/A", "#/components/schemas/B"])
    // A is first materialised under paths (where A.b is cut), B under components (where B.a is cut)
    expect(
      calls
        .map((c) => c[1].path.join("/"))
        .sort((x: string, y: string) => x.localeCompare(y)),
    ).toEqual([
      "components/schemas/B/properties/a",
      "paths//x/get/responses/200/content/application/json/schema/properties/b",
    ])
    expect(calls[0][2].site.node).toBeDefined()
  })

  it("D22 cycle kinds", () => {
    const kinds = (docOrDocs: unknown, multi = false) => {
      const onCycle = vi.fn()
      if (multi)
        many(docOrDocs as Record<string, unknown>, {
          ...cut,
          hooks: { onCycle },
        })
      else one(docOrDocs, { ...cut, hooks: { onCycle } })
      return onCycle.mock.calls.map((c) => c[2].kind)
    }
    expect(kinds({ a: { b: { c: { $ref: "#/a" } } } })).toEqual(["ancestor"])
    expect(
      kinds(
        {
          "root.json": { x: { $ref: "./a.json" }, y: { $ref: "./b.json" } },
          "a.json": { next: { $ref: "./b.json" } },
          "b.json": { back: { $ref: "./a.json" } },
        },
        true,
      ),
    ).toEqual(["document", "document"])
    const path = vi.fn()
    one({ a: { self: { $ref: "#/a" } } }, { hooks: { onCycle: path } })
    // pointer mode materialises the target at the first site (/a/self), the repeat points there (1.0.0)
    expect(path.mock.calls[0][0]).toBe("/a/self")
    expect(path.mock.calls[0][2].kind).toBe("path")
  })

  it("D23 decision { value } is inserted and not crawled", () => {
    const onCrawl = vi.fn()
    const onError = vi.fn()
    const r = one(twoMemberCycle(), {
      ...cut,
      hooks: {
        onCycle: () => ({ value: { type: "object", $ref: "#/x" } }),
        onCrawl,
        onError,
      },
    })
    expect(r.components.schemas.A.properties.b).toEqual({
      type: "object",
      $ref: "#/x",
    })
    expect(r.components.schemas.B.properties.a).toEqual({
      type: "object",
      $ref: "#/x",
    })
    expect(onError).not.toHaveBeenCalled()
  })

  it("D24 decision link: JS cycle through the shared objects", () => {
    const r = one(twoMemberCycle(), {
      ...cut,
      hooks: { onCycle: () => "link" },
    })
    expect(r.components.schemas.A.properties.b).toBe(r.components.schemas.B)
    expect(r.components.schemas.B.properties.a).toBe(r.components.schemas.A)
  })

  it("D25 decisions keep / pointer in pointer mode", () => {
    const doc = { a: { self: { $ref: "#/a" } } }
    const kept = one(doc, { hooks: { onCycle: () => "keep" } })
    // the target is materialised once at /a/self; the repeat inside it is the authored node
    expect(kept.a.self.self).toBe(doc.a.self)
    const pointer = one(
      { a: { self: { $ref: "#/a" } } },
      { hooks: { onCycle: () => "pointer" } },
    )
    expect(pointer).toEqual(one({ a: { self: { $ref: "#/a" } } }, {}))
  })

  it("D26 a throwing hook aborts", async () => {
    const onCycle = vi.fn(() => {
      throw new Error("recursive schema")
    })
    expect(() => one(twoMemberCycle(), { ...cut, hooks: { onCycle } })).toThrow(
      "recursive schema",
    )
    expect(onCycle).toHaveBeenCalledTimes(1)
    await expect(
      dereference("/spec/root.json", async () => twoMemberCycle(), {
        ...cut,
        hooks: { onCycle },
      }),
    ).rejects.toThrow("recursive schema")
  })

  it("D28 pure loops and failures are not cycles", () => {
    const onCycle = vi.fn()
    one(
      { a: { $ref: "#/b" }, b: { $ref: "#/a" } },
      { ...cut, hooks: { onCycle } },
    )
    many(
      { "root.json": { a: { $ref: "./missing.json" } } },
      { ...cut, hooks: { onCycle } },
    )
    expect(onCycle).not.toHaveBeenCalled()
  })

  it("D27 crawling stops at the cycle, whatever the decision", () => {
    const doc = () => ({
      s: {
        A: { x: { $ref: "#/s/B" } },
        B: { y: { $ref: "#/s/C" } },
        C: { z: { $ref: "#/s/A" }, w: { $ref: "#/s/D" } },
        D: { leaf: 1 },
      },
      top: { $ref: "#/s/B" },
    })
    for (const decision of [
      undefined,
      "keep",
      "pointer",
      "link",
      { value: { replaced: true } },
    ] as const) {
      const r = one(doc(), { ...cut, hooks: { onCycle: () => decision } })
      // the output is finite: a cycle site is never expanded below itself
      const seen = new Set<unknown>()
      let nodes = 0
      const walk = (v: unknown) => {
        if (!v || typeof v !== "object" || seen.has(v)) return
        seen.add(v)
        nodes++
        for (const c of Object.values(v)) walk(c)
      }
      walk(r)
      expect(nodes).toBeLessThan(20)
    }
  })
})

describe("enableCircular alias", () => {
  it("D19 enableCircular: true is cycles: js", () => {
    const doc = () => ({ a: { self: { $ref: "#/a" } }, b: { $ref: "#/a" } })
    const viaFlag = one(doc(), { enableCircular: true })
    const viaMode = one(doc(), { cycles: "js" })
    // the target is materialised at its first site (/a/self) and the repeat links back to it (1.0.0)
    expect(viaMode.a.self.self).toBe(viaMode.a.self)
    expect(viaFlag.a.self.self).toBe(viaFlag.a.self)
    expect(Object.keys(viaMode)).toEqual(Object.keys(viaFlag))
  })
})
