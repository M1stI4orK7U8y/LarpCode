import { installDependency } from "@opencode/util/larpcode-deps-install"
import { requiredDependencies } from "@opencode/util/larpcode-dependencies"
import { resolveAsset, type EgressDependencyID } from "@opencode/util/larpcode-egress-manifest"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { attempt, discover, fetchJson, isEgressState, renderState, write, writeDependencyNotice } from "./shared"

const handler = Effect.fn("cli.egress.setup")(function* () {
  const settings = LarpcodeSettings.resolved()
  const mode = settings.egress
  const protocol = settings.warpProtocol
  if (mode === "direct") {
    return yield* Effect.fail(new Error("Select Cloudflare WARP or Tor first: larpcode egress mode warp|tor"))
  }
  const target = yield* discover()

  if (!target) {
    const protocolLabel = mode === "warp" ? ` (${protocol})` : ""
    write(`${mode === "tor" ? "Installing Tor dependencies" : "Installing WARP dependencies"} for mode ${mode}${protocolLabel}.`)
    const ids: EgressDependencyID[] = requiredDependencies(mode, protocol)
    for (const id of ids) {
      const asset = resolveAsset(id)
      if (!asset) {
        const error = `No ${id} build is available for this platform.`
        writeDependencyNotice({ mode, protocol, step: "dependency", error })
        return yield* Effect.fail(new Error(error))
      }
      write(`Installing ${asset.name} ${asset.version}…`)
      const result = yield* attempt(() => installDependency(id))
      if (!result.ok) {
        writeDependencyNotice({ mode, protocol, step: `install-${id}`, error: result.error })
        return yield* Effect.fail(new Error(result.error))
      }
      write(`Installed ${result.asset.name} ${result.asset.version} · ${result.path}`)
    }
    write(
      [
        "",
        "Dependencies ready.",
        "Start LarpCode or run `larpcode serve` to start the tunnel; the server proves readiness before requests use it.",
      ].join(EOL),
    )
    return
  }

  const { status, body } = yield* attempt(() =>
    fetchJson(target, "/_larpcode/egress/setup", { method: "POST", timeoutMs: 300_000 }),
  )
  const state = isEgressState(body.state) ? body.state : undefined
  if (state) write(renderState(state, target.url))
  if (status !== 200 || body.ok !== true) {
    writeDependencyNotice({
      mode: state?.mode ?? mode,
      protocol,
      step: state?.step,
      error: typeof body.error === "string" ? body.error : state?.error,
    })
    if (typeof body.error === "string") process.stderr.write(body.error + EOL)
    else if (status !== 200) process.stderr.write(`Setup failed (HTTP ${status}).` + EOL)
    process.exitCode = 1
  }
})

export default Runtime.handler(Commands.commands.egress.commands.setup, () =>
  handler().pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
