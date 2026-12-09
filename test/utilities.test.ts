import { describe, expect, it, vi } from "vite-plus/test"
import {
  buildRef,
  createRef,
  DocumentLoader,
  encodeTokens,
  filename,
  getValueByPath,
  isModernJsonSchema,
  keptRef,
  loadResultError,
  MapArray,
  normalize,
  normalizeDocumentId,
  parsePointer,
  pathToTokens,
  RefResolver,
  relativePath,
  relativeRef,
  resolveDocumentId,
  validURL,
  walkTokens,
} from "../src"

describe("reference utilities", () => {
  it("resolves document ids against paths and URLs", () => {
    expect(relativePath("a.json")).toBe("a.json")
    expect(relativePath("", "dir/base.json")).toBe("dir/base.json")
    expect(relativePath("/abs/a.json", "dir/base.json")).toBe("/abs/a.json")
    expect(resolveDocumentId("http://x.org/a b.json", "/base.json")).toBe(
      "http://x.org/a%20b.json",
    )
    expect(resolveDocumentId("http://[bad", "/base.json")).toBe("http://[bad")
    expect(resolveDocumentId("a.json", "http://x.org/dir/base.json")).toBe(
      "http://x.org/dir/a.json",
    )
    expect(resolveDocumentId("a.json", "http://[bad/base.json")).toBe("a.json")
    expect(normalizeDocumentId("")).toBe("")
    expect(normalizeDocumentId("http://x.org/./a.json")).toBe(
      "http://x.org/a.json",
    )
    expect(normalizeDocumentId("http://[bad")).toBe("http://[bad")
    expect(normalizeDocumentId("./dir/../a.json")).toBe("a.json")
  })

  it("keeps a path with a malformed percent escape as written", () => {
    expect(normalize("./dir/../100%.yaml")).toBe("100%.yaml")
    expect(normalizeDocumentId("a%zz/./b.yaml")).toBe("a%zz/b.yaml")
    expect(normalizeDocumentId("a%20b.yaml")).toBe("a b.yaml")
    expect(resolveDocumentId("100%.yaml", "dir/base.yaml")).toBe(
      "dir/100%.yaml",
    )
  })

  it("normalises posix paths", () => {
    expect(normalize("")).toBe(".")
    expect(normalize("./")).toBe("./")
    expect(normalize("a/..")).toBe(".")
    expect(normalize("../../a")).toBe("../../a")
    expect(normalize("a/../../b")).toBe("../b")
    expect(normalize("/a/../../b")).toBe("/b")
    expect(normalize("dir/")).toBe("dir/")
    expect(normalize("a//b/./c/")).toBe("a/b/c/")
    expect(normalize("ab/../..")).toBe("..")
    expect(normalize("../a/../..")).toBe("../..")
  })

  it("encodes pointer tokens uniformly", () => {
    expect(encodeTokens([])).toBe("")
    expect(encodeTokens(["a/b", "c~d", "e f", "g$h", 1])).toBe(
      "/a~1b/c~0d/e%20f/g$h/1",
    )
    expect(encodeTokens(["ü$"])).toBe("/%C3%BC$")
    expect(buildRef([])).toBe("#")
    expect(buildRef([], "a.json")).toBe("a.json")
    expect(buildRef(["x", 0], "a.json")).toBe("a.json#/x/0")
    expect(createRef()).toBe("#")
    expect(createRef("", "/x")).toBe("#/x")
    expect(createRef("a.json", "/x")).toBe("a.json#/x")
    expect(pathToTokens(["a", 1])).toEqual(["a", "1"])
  })

  it("re-spells references relative to the output document", () => {
    expect(relativeRef("/d/a.json", "/x", "/d/a.json")).toBe("#/x")
    expect(relativeRef("/d/a.json", "", "/d/a.json")).toBe("#")
    expect(relativeRef("http://x.org/a.json", "/x", "/d/m.json")).toBe(
      "http://x.org/a.json#/x",
    )
    expect(relativeRef("a.json", "", "http://x.org/m.json")).toBeUndefined()
    expect(relativeRef("/abs/a.json", "/x", "m.json")).toBe("/abs/a.json#/x")
    expect(relativeRef("d/a.json", "/x", "e/m.json")).toBe("../d/a.json#/x")
    expect(relativeRef("a.json", "", "../m.json")).toBeUndefined()
    const root = { rootDocument: "dir/m.json", rootTokens: ["defs"] }
    expect(
      keptRef(root, {
        ref: "#/x",
        document: "dir/m.json",
        normalized: "dir/m.json#/x",
      }),
    ).toBe("m.json#/x")
    expect(
      keptRef(root, {
        ref: "m.json",
        document: "dir/m.json",
        normalized: "dir/m.json",
      }),
    ).toBe("m.json")
    expect(
      keptRef(
        { rootDocument: "http://x.org/m.json", rootTokens: ["defs"] },
        {
          ref: "#/x",
          document: "http://x.org/m.json",
          normalized: "http://x.org/m.json#/x",
        },
      ),
    ).toBe("http://x.org/m.json#/x")
    expect(
      keptRef(
        { rootDocument: "http://x.org/m.json", rootTokens: [] },
        {
          ref: "../a.json#/x",
          document: "/d/b.json",
          normalized: "/a.json#/x",
        },
      ),
    ).toBe("/a.json#/x")
  })

  it("reads pointers leniently, values by path and file names", () => {
    expect(parsePointer("a/b%zz/c~1d")).toEqual(["b%zz", "c/d"])
    expect(parsePointer("/a")).toEqual(["a"])
    expect(getValueByPath({ a: [1, { b: 2 }] }, ["a", 1, "b"])).toBe(2)
    expect(getValueByPath({ a: [1] }, ["a", "x"])).toBeUndefined()
    expect(getValueByPath({ a: 1 }, ["b", "c"])).toBeUndefined()
    expect(getValueByPath({ a: undefined }, ["a", "c"])).toBeUndefined()
    expect(
      getValueByPath({}, [["__proto__"] as unknown as string]),
    ).toBeUndefined()
    expect(filename("dir/name.yaml")).toBe("name")
    expect(filename("")).toBe("")
    expect(isModernJsonSchema([])).toBe(false)
    expect(validURL("https://x.org/a")).toBe(true)
    expect(validURL("x")).toBe(false)
    const map = new MapArray<string, number>()
    map.add("a", 1).add("a", 2)
    expect(map.get("a")).toEqual([1, 2])
  })
})

describe("document loading", () => {
  it("walks tokens through arrays and objects", () => {
    expect(walkTokens([1, [2, 3]], ["1", "0"])).toEqual({
      kind: "found",
      value: 2,
    })
    expect(walkTokens([1], ["01"])).toEqual({ kind: "missing", depth: 0 })
    expect(walkTokens([1], ["1"])).toEqual({ kind: "missing", depth: 0 })
    expect(walkTokens({ a: 1 }, ["a", "b"])).toEqual({
      kind: "missing",
      depth: 1,
    })
  })

  it("loads each document once and caches failures as typed results", async () => {
    const resolver = vi.fn(async (id: string) => {
      if (id === "boom") throw new Error("boom")
      return id === "none" ? (undefined as never) : { id }
    })
    const loader = new DocumentLoader(resolver, 1)
    const [a, again] = await Promise.all([loader.load("a"), loader.load("a")])
    expect(a).toBe(again)
    expect(await loader.load("a")).toBe(a)
    await loader.loadAll(["b", "c"], true)
    expect(loader.has("c")).toBe(true)
    loader.set("d", { kind: "found", value: 1 })
    expect(loader.get("d")).toEqual({ kind: "found", value: 1 })
    expect(await loader.load("none")).toEqual({ kind: "missing" })
    const failed = await loader.load("boom")
    expect(failed.kind).toBe("error")
    expect(resolver).toHaveBeenCalledTimes(5)
    expect(loadResultError({ kind: "missing" }, "r", "d", [])).toEqual({
      type: "missing",
      ref: "r",
      document: "d",
      tokens: [],
    })
    expect(loadResultError(failed, "r", "d", [])).toMatchObject({
      type: "error",
    })
    expect(
      loadResultError({ kind: "found", value: 1 }, "r", "d", []),
    ).toBeUndefined()
  })

  it("resolves pointers through references with RefResolver", async () => {
    const docs: Record<string, unknown> = {
      "/main.json": {
        a: { $ref: "#/b", extra: 1 },
        b: { c: { d: 1 } },
        loop: { $ref: "#/loop/x" },
        bad: { $ref: "#/%zz" },
        list: [{ $ref: "other.json#/v" }],
        text: { $ref: "text.md" },
        missing: { $ref: "nope.json#/x" },
      },
      "/other.json": { v: { w: 2 } },
      "/text.md": "# text",
    }
    const resolver = new RefResolver("/main.json", (id) => docs[id] as object)
    expect(resolver.baseId).toBe("/main.json")
    expect(resolver.documents).toBeInstanceOf(DocumentLoader)
    expect(await resolver.base("/b/c")).toEqual({ d: 1 })
    expect(await resolver.resolvePointer("/a/c")).toMatchObject({
      found: true,
      value: { d: 1 },
    })
    expect(await resolver.resolvePointer("/a/x")).toMatchObject({
      found: false,
    })
    expect(await resolver.resolvePointer("/a/c/zz")).toMatchObject({
      found: false,
    })
    expect(await resolver.resolvePointer("/loop/x/y")).toMatchObject({
      found: false,
    })
    expect(await resolver.resolvePointer("/bad/x")).toMatchObject({
      found: false,
    })
    expect(await resolver.resolvePointer("/missing/x")).toMatchObject({
      found: false,
      filePath: "/nope.json",
    })
    expect(await resolver.resolvePointer("/list/0/w")).toMatchObject({
      found: true,
      value: 2,
    })
    expect(await resolver.resolvePointer("bad")).toMatchObject({ found: false })
    expect(await resolver.resolvePointer("", "/text.md")).toMatchObject({
      found: true,
      value: "# text",
    })
    expect(await resolver.resolvePointer("/x", "/nope.json")).toMatchObject({
      found: false,
    })
    expect(
      await resolver.resolverRef("#/b", "/main.json", { e: 3 }),
    ).toMatchObject({
      value: { c: { d: 1 }, e: 3 },
    })
    expect(await resolver.resolvePointerRef("/a")).toMatchObject({
      value: { c: { d: 1 }, extra: 1 },
    })
    expect(await resolver.resolvePointerRef("/b")).toMatchObject({
      value: { c: { d: 1 } },
    })
  })
})
