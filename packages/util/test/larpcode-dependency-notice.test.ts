import { describe, expect, test } from "bun:test"
import {
  dependencyFailureNotice,
  formatDependencyNotice,
  isDependencyFailure,
  missingDependenciesFor,
  requiredDependencies,
  type Report,
} from "../src/larpcode-dependencies.js"

function report(
  installed: Partial<Record<"wireproxy" | "wgcf" | "usque" | "tor" | "impersonate", boolean>> = {},
): Report {
  const entry = (id: "wireproxy" | "wgcf" | "usque" | "tor" | "impersonate", name: string) => ({
    id,
    name,
    installed: installed[id] ?? false,
    detail: installed[id] ? "found" : "missing",
    hint: "",
  })
  const dependencies = [
    entry("wireproxy", "wireproxy"),
    entry("wgcf", "wgcf"),
    entry("usque", "usque"),
    entry("tor", "Tor"),
    entry("impersonate", "curl-impersonate"),
  ]
  return {
    dependencies,
    proxy: { configured: false },
    missing: dependencies.filter((dependency) => !dependency.installed).length,
  }
}

describe("dependency failure notices", () => {
  test("maps modes to the dependencies they need", () => {
    expect(requiredDependencies("warp")).toEqual(["wireproxy", "wgcf"])
    expect(requiredDependencies("warp", "wireguard")).toEqual(["wireproxy", "wgcf"])
    expect(requiredDependencies("warp", "masque")).toEqual(["usque"])
    expect(requiredDependencies("tor")).toEqual(["tor"])
    expect(requiredDependencies("direct")).toEqual([])
    expect(requiredDependencies("unknown")).toEqual([])
    expect(missingDependenciesFor("warp", report({ tor: true })).map((dependency) => dependency.id)).toEqual([
      "wireproxy",
      "wgcf",
    ])
    expect(missingDependenciesFor("warp", report({ wireproxy: true, wgcf: true }), "masque")).toEqual([
      expect.objectContaining({ id: "usque", name: "usque" }),
    ])
    expect(missingDependenciesFor("tor", report({ tor: true }))).toEqual([])
  })

  test("recognizes dependency steps and missing-binary errors", () => {
    expect(isDependencyFailure({ step: "dependency" })).toBe(true)
    expect(isDependencyFailure({ step: "install-wireproxy" })).toBe(true)
    expect(isDependencyFailure({ step: "install-tor" })).toBe(true)
    expect(isDependencyFailure("Missing WARP dependency: wireproxy=missing wgcf=missing")).toBe(true)
    expect(isDependencyFailure("wireproxy was not found (bundled, managed install, or PATH).")).toBe(true)
    expect(isDependencyFailure("Tor binary was not found (bundled, managed, or PATH)")).toBe(true)
    expect(isDependencyFailure("Could not install wireproxy 1.1.3: HTTP 500.")).toBe(true)
    expect(isDependencyFailure("No wireproxy build is available for this platform.")).toBe(true)
    expect(isDependencyFailure("WARP is not available on Windows arm64 (no wireproxy release). Use Tor or Direct.")).toBe(true)
    expect(isDependencyFailure("warp=off")).toBe(false)
    expect(isDependencyFailure({ step: "trace", error: "warp=off" })).toBe(false)
    expect(isDependencyFailure(undefined)).toBe(false)
  })

  test("builds actionable notices for WARP, Tor, and unknown modes", () => {
    const warp = dependencyFailureNotice(
      { mode: "warp", step: "dependency", error: "Missing WARP dependency: wireproxy=missing wgcf=missing" },
      report({ tor: true }),
    )
    expect(warp).toMatchObject({
      mode: "warp",
      ids: ["wireproxy", "wgcf"],
      names: ["wireproxy", "wgcf"],
      message: "Cloudflare WARP needs wireproxy and wgcf.",
    })
    expect(warp?.hint).toContain("larpcode egress setup")
    expect(warp?.hint).toContain("larpcode egress mode direct")

    const tor = dependencyFailureNotice(
      { mode: "tor", step: "dependency", error: "Tor binary was not found (bundled, managed, or PATH)" },
      report({ wireproxy: true, wgcf: true }),
    )
    expect(tor).toMatchObject({
      mode: "tor",
      ids: ["tor"],
      names: ["Tor"],
      message: "Tor needs Tor.",
    })
    expect(tor?.hint).toContain("install it")

    const inferred = dependencyFailureNotice(
      { error: "Could not install wgcf 2.3.1: download failed" },
      report({ wireproxy: true }),
    )
    expect(inferred?.mode).toBe("warp")
    expect(inferred?.names).toEqual(["wgcf"])

    const unknown = dependencyFailureNotice(
      { error: "wireproxy was not found (bundled, managed install, or PATH)." },
      report(),
    )
    expect(unknown?.mode).toBe("warp")
    expect(formatDependencyNotice(unknown!)).toContain("Network dependency: Cloudflare WARP needs wireproxy and wgcf.")

    const masque = dependencyFailureNotice(
      { mode: "warp", protocol: "masque", step: "install-usque", error: "Could not install usque 5.0.0: network down" },
      report({ wireproxy: true, wgcf: true, usque: true }),
    )
    expect(masque).toMatchObject({
      mode: "warp",
      ids: ["usque"],
      names: ["usque"],
      message: "Cloudflare WARP needs usque.",
    })
    const inferredMasque = dependencyFailureNotice(
      { error: "usque was not found (bundled, managed install, or PATH)." },
      report({ wireproxy: true, wgcf: true }),
    )
    expect(inferredMasque?.ids).toEqual(["usque"])
    expect(inferredMasque?.names).toEqual(["usque"])
  })

  test("ignores non-dependency failures", () => {
    expect(dependencyFailureNotice({ mode: "warp", step: "trace", error: "warp=off" }, report())).toBeUndefined()
    expect(dependencyFailureNotice({ mode: "tor", step: "bootstrap", error: "timed out" }, report())).toBeUndefined()
  })

  test("still names required dependencies when installation failed after detection", () => {
    const notice = dependencyFailureNotice(
      { mode: "warp", step: "install-wireproxy", error: "Could not install wireproxy 1.1.3: network down" },
      report({ wireproxy: true, wgcf: true }),
    )
    expect(notice?.names).toEqual(["wireproxy", "wgcf"])
    expect(notice?.message).toBe("Cloudflare WARP needs wireproxy and wgcf.")
  })
})
