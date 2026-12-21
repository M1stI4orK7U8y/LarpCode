import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import { app } from "electron"
import type { Endpoint } from "@opencode/client/service"
import { CHANNEL } from "../constants"
import { binaryIdentity, sameExecutable, stageName, stagedBinaryName } from "./cli-version"

// The main thread idles between showing the first window and evaluating the main bundle, waiting
// for the renderer's asset requests. That slot is long enough to find out whether a compatible
// background service is already running, so the renderer's first data request is not the first
// moment anyone asks. The probe only looks; a service that has to be started waits for the layers,
// which set the environment the CLI expects.
let probe: Promise<Endpoint | undefined> | undefined

export function startSidecarProbe() {
  if (!app.isPackaged) return
  const bundled = bundledVersion()
  const version = CHANNEL === "beta" ? undefined : bundled

  if (bundled === "") return
  // The bundled CLI may register under a channel-specific name. Scan the state directory instead
  // of assuming `service.json`, so a healthy service is adopted at once rather than started twice.
  // Only adopt the sidecar running the current bundled build: an older same-version stage is
  // replaced instead of keeping stale server code alive.
  const staged = stagedBinary(bundled)
  if (!staged) return
  const state = process.env.XDG_STATE_HOME ?? path.join(app.getPath("userData"), "xdg", "state")
  probe = import("@opencode/client/service")
    .then(({ Service }) =>
      Service.discover({
        version,
        directory: path.join(state, "opencode"),
        match: (info) => sameExecutable(info.executable, staged),
      }),
    )
    .catch(() => undefined)
}

/** The probe's result, once: a later connect must not adopt a service that may have exited since boot. */
export function takeSidecarProbe() {
  const result = probe ?? Promise.resolve(undefined)
  probe = undefined

  return result
}

function bundledVersion() {
  try {
    return readFileSync(path.join(process.resourcesPath, "opencode-cli.version"), "utf8").trim()
  } catch {
    return ""
  }
}

function stagedBinary(version: string) {
  try {
    const bundled = path.join(process.resourcesPath, process.platform === "win32" ? "opencode-cli.exe" : "opencode-cli")
    const identity = binaryIdentity(statSync(bundled))
    return path.join(app.getPath("userData"), "cli", stageName(version), stagedBinaryName(identity))
  } catch {
    return ""
  }
}
