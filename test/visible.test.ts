import { expect, test } from "bun:test"
import { pages, visible } from "../gui/visible.ts"

test("shows hidden characters and breaks long runs", () => {
  expect(visible("a\u202eb\u200bc\u{e0041}d")).toBe("a\ufffdb\ufffdc\ufffdd")
  expect(visible("x".repeat(100)).split("\n").every((line) => line.length <= 40)).toBe(true)
  expect(visible(`a${"\u00a0".repeat(90)}b`)).toBe(`a${" ".repeat(90)}b`)
  expect(visible("one\r\n\ttwo")).toBe("one\n two")
})

test("pages keep every word", () => {
  const text = Array.from({ length: 500 }, (_, index) => `word${index}`).join(" ")
  const result = pages(text, 50, 12)
  expect(result.join("\n").split(/\s+/)).toEqual(text.split(" "))
  expect(result.every((page) => page.split("\n").length <= 12)).toBe(true)
  expect(result.join("\n").split("\n").every((line) => line.length <= 50)).toBe(true)
})