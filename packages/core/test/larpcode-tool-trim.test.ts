import { afterEach, describe, expect, test } from "bun:test"
import {
  CORE_TOOLS,
  coreOnly,
  forgetTrim,
  knownTrim,
  learnTrim,
  resetToolTrim,
} from "../src/larpcode-tool-trim.js"

function tool(name: string) {
  return { type: "function", function: { name } }
}

afterEach(() => resetToolTrim())

describe("tool-list trim", () => {
  test("keeps only standard coding tools and reports the dropped names", () => {
    expect(coreOnly(undefined)).toBeUndefined()
    expect(coreOnly({})).toBeUndefined()
    expect(coreOnly({ tools: [] })).toBeUndefined()
    expect(coreOnly({ tools: [tool("read"), tool("edit")] })).toBeUndefined()

    const result = coreOnly({ model: "x", tools: [tool("read"), tool("mcp_extra"), tool("bash")] })
    expect(result?.dropped).toEqual(["mcp_extra"])
    expect(result?.chat).toEqual({ model: "x", tools: [tool("read"), tool("bash")] })
    expect(CORE_TOOLS.has("read")).toBe(true)
    expect(CORE_TOOLS.has("mcp_extra")).toBe(false)
  })

  test("keeps an explicitly forced or allowlisted non-core tool", () => {
    const forced = coreOnly({
      tools: [tool("read"), tool("mcp_extra"), tool("other")],
      tool_choice: { type: "function", function: { name: "mcp_extra" } },
    })
    expect(forced?.chat.tools).toEqual([tool("read"), tool("mcp_extra")])
    expect(forced?.dropped).toEqual(["other"])

    const legacy = coreOnly({
      tools: [tool("read"), tool("mcp_extra"), tool("other")],
      function_call: { name: "mcp_extra" },
    })
    expect(legacy?.chat.tools).toEqual([tool("read"), tool("mcp_extra")])
    expect(legacy?.dropped).toEqual(["other"])

    // Nothing to drop when every tool is either standard or forced.
    expect(
      coreOnly({
        tools: [tool("read"), tool("mcp_extra")],
        tool_choice: { type: "function", function: { name: "mcp_extra" } },
      }),
    ).toBeUndefined()

    const allowed = coreOnly({
      tools: [tool("read"), tool("mcp_extra"), tool("other")],
      tool_choice: { type: "allowed_tools", allowed_tools: { tools: [tool("mcp_extra")] } },
    })
    expect(allowed?.chat.tools).toEqual([tool("read"), tool("mcp_extra")])
    expect(allowed?.dropped).toEqual(["other"])
  })

  test("refuses to trim when nothing standard remains or a forced tool would be dropped", () => {
    expect(coreOnly({ tools: [tool("mcp_a"), tool("mcp_b")] })).toBeUndefined()
    // Forced tool is not in the list at all: never downgrade the constraint.
    expect(
      coreOnly({ tools: [tool("read"), tool("mcp_a")], tool_choice: { function: { name: "missing_tool" } } }),
    ).toBeUndefined()
  })

  test("learns and forgets trimmed tool sets per provider and shape", () => {
    const body = { tools: [tool("read"), tool("mcp_extra")] }
    expect(knownTrim("opencode", body)).toBe(false)
    learnTrim("opencode", body)
    expect(knownTrim("opencode", body)).toBe(true)
    expect(knownTrim("other", body)).toBe(false)

    // Order of tools does not change the learned key.
    expect(knownTrim("opencode", { tools: [tool("mcp_extra"), tool("read")] })).toBe(true)
    expect(knownTrim("opencode", { tools: [tool("read")] })).toBe(false)

    forgetTrim("opencode", body)
    expect(knownTrim("opencode", body)).toBe(false)
    // Forgetting an unknown/malformed shape is harmless.
    forgetTrim("opencode", undefined)
    learnTrim("opencode", { tools: [] })
    learnTrim("opencode", [])
  })
})
