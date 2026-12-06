import { createHash } from "node:crypto"
import { describe, expect, it } from "vite-plus/test"
import * as lib from "../../src"
import { combos, labelInputs, runCase } from "./cases"
import digests from "./digests.json"
import { generate } from "./generate"

// Differential regression: generated multi-file documents (cycles, alias chains, pointers through `$ref`, siblings,
// missing / failing / invalid targets, literals, text documents, shared objects) through every option combination.
// The digests are those of api-ref-bundler 1.1.0 (output with identity and input sharing, hook calls, errors); where
// 1.1.0 never finished (`changed`), they are this version's.

const digestOf = (r: { out: { hash: string }; log: string; error?: string }) =>
  createHash("sha1")
    .update(`${r.out.hash}|${r.log}|${r.error ?? ""}`)
    .digest("hex")
    .slice(0, 8)

describe("parity with 1.1.0 on generated documents", () => {
  const list = combos({ full: true, multi: true })

  it("runs the same combinations as the recorded digests", () => {
    expect(list.length).toBe(digests.combos)
  })

  for (const seed of Object.keys(digests.seeds)) {
    it(`seed ${seed}`, async () => {
      const set = generate(Number(seed))
      const inputs = labelInputs(set.docs)
      const actual: string[] = []
      for (const combo of list) {
        actual.push(digestOf(await runCase(lib, set, combo, inputs)))
      }
      const expected = (digests.seeds as Record<string, string>)[seed].match(
        /.{8}/g,
      )
      const differing = list.filter((_, i) => actual[i] !== expected?.[i])
      expect(differing).toEqual([])
    })
  }
})
