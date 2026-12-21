import { describe, expect, test } from "bun:test"
import {
  binaryIdentity,
  keptStages,
  sameExecutable,
  serviceVersion,
  shouldRetryEnsure,
  stagedBinaryName,
} from "./cli-version"

describe("cli-version", () => {
  test.each([
    { channel: "beta" as const, isolated: false, mode: "initial" as const, version: "0.0.0-beta-2", expected: undefined },
    { channel: "beta" as const, isolated: true, mode: "initial" as const, version: "0.0.0-beta-2", expected: "0.0.0-beta-2" },
    { channel: "prod" as const, isolated: false, mode: "initial" as const, version: "2.0.32", expected: "2.0.32" },
  ])("serviceVersion($channel, isolated=$isolated) -> $expected", (input) => {
    expect(serviceVersion(input)).toBe(input.expected)
  })

  test.each([
    { bundled: "0.0.0-beta-2", running: "0.0.0-beta-1", expected: ["0.0.0-beta-2-arm64", "0.0.0-beta-1-arm64"] },
    { bundled: "0.0.0-beta-2", running: "0.0.0-beta-2", expected: ["0.0.0-beta-2-arm64"] },
    { bundled: "2.0.32", running: undefined, expected: ["2.0.32-arm64"] },
  ])("keptStages($bundled, $running)", (input) => {
    expect(keptStages(input.bundled, input.running, "arm64")).toEqual(input.expected)
  })

  test.each([
    { version: undefined, message: "Background service failed to start", expected: true },
    { version: undefined, message: "Timed out waiting for the background service to start", expected: true },
    {
      version: undefined,
      message: "Background service uses an incompatible health protocol. Update this client or explicitly restart the service.",
      expected: false,
    },
    { version: "2.0.32", message: "Background service failed to start", expected: true },
  ])("shouldRetryEnsure($version, $message) -> $expected", (input) => {
    expect(shouldRetryEnsure(input.version, input.message)).toBe(input.expected)
  })

  test("a rebuilt executable gets a different staged name", () => {
    const first = binaryIdentity({ size: 1024, mtimeMs: 1_700_000_000_000 })
    const rebuilt = binaryIdentity({ size: 1024, mtimeMs: 1_700_000_000_500 })

    expect(rebuilt).not.toBe(first)
    expect(binaryIdentity({ size: 1024, mtimeMs: 1_700_000_000_000.9 })).toBe(first)
    expect(stagedBinaryName(first, "win32")).toBe(`opencode-cli-${first}.exe`)
    expect(stagedBinaryName(first, "linux")).toBe(`opencode-cli-${first}`)
  })

  test.each([
    { left: "C:/cli/opencode-cli.exe", right: "c:/CLI/opencode-cli.exe", platform: "win32" as const, expected: true },
    { left: "/cli/opencode-cli", right: "/cli/OPENCODE-CLI", platform: "linux" as const, expected: false },
    { left: undefined, right: "/cli/opencode-cli", platform: "linux" as const, expected: false },
    { left: "/cli/opencode-cli", right: undefined, platform: "linux" as const, expected: false },
  ])("sameExecutable($left, $right, $platform) -> $expected", (input) => {
    expect(sameExecutable(input.left, input.right, input.platform)).toBe(input.expected)
  })
})
