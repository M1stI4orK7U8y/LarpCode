import { expect, test } from "bun:test"
import { go, logo } from "../src/logo"

const art = /^[█ ]+$/

test("the startup wordmark is foreground-only block art spelling LARPCODE", () => {
  expect(logo.left).toEqual([
    "█     ██  ███  ███ ",
    "█    █  █ █  █ █  █",
    "█    ████ ███  ███ ",
    "████ █  █ █  █ █   ",
  ])
  expect(logo.right).toEqual([
    " ███  ██  ███  ████",
    "█    █  █ █  █ █   ",
    "█    █  █ █  █ ███ ",
    " ███  ██  ███  ████",
  ])
})

test("every banner row is 19 columns of blocks and spaces only", () => {
  for (const row of [...logo.left, ...logo.right]) {
    expect(row.length).toBe(19)
    expect(row).toMatch(art)
  }
})

test("the compact mark is a 4-column L and the three-row slice is its compact form", () => {
  expect(go.right).toEqual(["█   ", "█   ", "█   ", "████"])
  expect(go.right.slice(1)).toEqual(["█   ", "█   ", "████"])
  for (const row of go.right) {
    expect(row.length).toBe(4)
    expect(row).toMatch(art)
  }
})
