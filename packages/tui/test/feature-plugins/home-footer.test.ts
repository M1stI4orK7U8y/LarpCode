import { describe, expect, test } from "bun:test"
import { homeFooterVisibility } from "../../src/feature-plugins/home/footer"
import { createAppFixture } from "../fixture/app"

describe("home footer visibility", () => {
  test("keeps failure labels readable at the minimum supported width", () => {
    expect(homeFooterVisibility(44)).toEqual({ mcpCommand: false, pluginCommand: false, version: false })
  })

  test("adds secondary hints as space becomes available", () => {
    expect(homeFooterVisibility(64)).toEqual({ mcpCommand: true, pluginCommand: false, version: true })
    expect(homeFooterVisibility(80)).toEqual({ mcpCommand: true, pluginCommand: true, version: true })
  })

  test(
    "shows the display version in the home footer",
    async () => {
      await using setup = await createAppFixture({ version: "1.0.2" })
      await setup.ready
      await setup.waitForFrame((frame) => frame.includes("1.0.2"))
    },
    30_000,
  )
})
