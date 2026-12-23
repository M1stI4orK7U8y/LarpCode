import { describe, expect, test } from "bun:test"
import { dependencyFailureNotice, isDependencyFailure, missingDependencyNames } from "./egress-dependency"

describe("desktop egress dependency notices", () => {
  test("detects dependency failures by step or error", () => {
    expect(isDependencyFailure("dependency", undefined)).toBe(true)
    expect(isDependencyFailure("install-wgcf", undefined)).toBe(true)
    expect(isDependencyFailure("trace", "Missing WARP dependency: wireproxy=missing wgcf=missing")).toBe(true)
    expect(isDependencyFailure("install-wireproxy", "Could not install wireproxy 1.1.3: HTTP 500")).toBe(true)
    expect(isDependencyFailure("install-usque", "Could not install usque 5.0.0: HTTP 500")).toBe(true)
    expect(isDependencyFailure("trace", "Missing WARP MASQUE dependency: usque=missing")).toBe(true)
    expect(isDependencyFailure("trace", "warp=off")).toBe(false)
  })

  test("names the missing WARP dependency and gives an actionable hint", () => {
    expect(missingDependencyNames("dependency", "Missing WARP dependency: wireproxy=missing wgcf=missing")).toEqual([
      "wireproxy",
      "wgcf",
    ])
    expect(missingDependencyNames("install-wireproxy", "Could not install wireproxy 1.1.3")).toEqual(["wireproxy"])
    expect(missingDependencyNames("dependency", "Missing WARP MASQUE dependency: usque=missing")).toEqual(["usque"])
    expect(missingDependencyNames("install-usque", "Could not install usque 5.0.0")).toEqual(["usque"])

    const both = dependencyFailureNotice({
      step: "dependency",
      error: "Missing WARP dependency: wireproxy=missing wgcf=missing",
    })
    expect(both?.message).toBe("Cloudflare WARP cannot start because wireproxy and wgcf are missing.")
    expect(both?.hint).toContain("larpcode egress setup")
    expect(both?.hint).toContain("Settings → Network")

    const one = dependencyFailureNotice({
      step: "install-wireproxy",
      error: "Could not install wireproxy 1.1.3: download failed",
    })
    expect(one?.message).toBe("Cloudflare WARP cannot start because wireproxy is missing.")

    const platform = dependencyFailureNotice({
      step: "dependency",
      error: "WARP is not available on Windows arm64 (no wireproxy release). Use Tor or Direct.",
    })
    expect(platform?.message).toContain("wireproxy is missing")

    const masque = dependencyFailureNotice({
      step: "dependency",
      error: "Missing WARP MASQUE dependency: usque=missing",
    })
    expect(masque?.message).toBe("Cloudflare WARP cannot start because usque is missing.")
    expect(masque?.hint).toContain("switch the WARP protocol to WireGuard")
    expect(masque?.hint).toContain("larpcode egress setup")
  })

  test("returns undefined for unrelated failures", () => {
    expect(dependencyFailureNotice({ step: "trace", error: "warp=off" })).toBeUndefined()
  })
})
