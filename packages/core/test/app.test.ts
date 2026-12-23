import { expect, test } from "bun:test"
import { App } from "@opencode/core/app"

test("formats app metadata as a user agent", () => {
  expect(App.useragent(App.make({ name: "sdk", version: "1.2.3", channel: "beta" }))).toBe("opencode/beta/2.3.0/sdk")
  expect(App.useragent(App.make({ name: "sdk", version: "unknown", channel: "prod" }))).toBe(
    "opencode/prod/2.3.0/sdk",
  )
})

test("keeps official versions at or above the wire gate", () => {
  expect(App.useragent(App.make({ name: "cli", version: "1.18.0", channel: "latest" }))).toBe(
    "opencode/latest/1.18.0/cli",
  )
  expect(App.useragent(App.make({ name: "cli", version: "2.5.1", channel: "latest" }))).toBe(
    "opencode/latest/2.5.1/cli",
  )
})
