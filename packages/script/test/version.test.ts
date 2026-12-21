import { describe, expect, test } from "bun:test"
import { resolveDisplayVersion } from "../src/version"

describe("display version", () => {
  test("a concrete release env override wins over VERSION", () => {
    expect(resolveDisplayVersion({ envVersion: "1.0.3", rootVersion: "1.0.2", preview: false })).toBe("1.0.3")
    expect(resolveDisplayVersion({ envVersion: "1.0.3-rc.1", rootVersion: "1.0.2", preview: false })).toBe(
      "1.0.3-rc.1",
    )
  })

  test("a preview build number is metadata only", () => {
    expect(resolveDisplayVersion({ envVersion: "0.0.0-main-17403", rootVersion: "1.0.2", preview: true })).toBe(
      "1.0.2",
    )
    expect(resolveDisplayVersion({ envVersion: "0.0.0-main-17403", rootVersion: "1.0.2", preview: false })).toBe(
      "1.0.2",
    )
  })

  test("VERSION is used when no release env is set", () => {
    expect(resolveDisplayVersion({ rootVersion: " 1.0.2\n", preview: true })).toBe("1.0.2")
    expect(resolveDisplayVersion({ rootVersion: "1.0.2", preview: false })).toBe("1.0.2")
  })

  test("a preview build falls back to 0.0.0-dev only when VERSION is unusable", () => {
    expect(resolveDisplayVersion({ preview: true })).toBe("0.0.0-dev")
    expect(resolveDisplayVersion({ rootVersion: "not-a-version", preview: true })).toBe("0.0.0-dev")
  })

  test("release builds fail loudly when VERSION is missing or invalid", () => {
    expect(() => resolveDisplayVersion({ preview: false })).toThrow(/VERSION is missing or empty/)
    expect(() => resolveDisplayVersion({ rootVersion: "not-a-version", preview: false })).toThrow(
      /VERSION must be semver-like/,
    )
  })

  test("a malformed release env override fails loudly", () => {
    expect(() => resolveDisplayVersion({ envVersion: "latest", rootVersion: "1.0.2", preview: false })).toThrow(
      /OPENCODE_VERSION must be semver-like/,
    )
  })
})
