import { inspect, missingDependenciesFor } from "@opencode/util/larpcode-dependencies"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import {
  attempt,
  discover,
  readState,
  renderDependencies,
  renderLocal,
  renderState,
  write,
  writeDependencyNotice,
  type LocalReport,
} from "./shared"

const handler = Effect.fn("cli.egress.status")(function* (
  input: Runtime.Input<typeof Commands.commands.egress.commands.status>,
) {
  const settings = LarpcodeSettings.resolved()
  const sources = LarpcodeSettings.sources()
  const dependencies = inspect()
  const target = yield* discover()
  const state = target ? yield* attempt(() => readState(target)) : undefined

  if (input.json) {
    write(
      JSON.stringify(
        {
          ok: true,
          server: target?.url ?? null,
          state: state ?? null,
          settings: {
            mode: settings.egress,
            source: sources.egress,
            protocol: settings.warpProtocol,
            protocolSource: sources.warpProtocol,
            path: LarpcodeSettings.filePath(),
          },
          dependencies: dependencies.dependencies,
          missing: dependencies.missing,
        },
        null,
        2,
      ),
    )
    return
  }

  if (state && target) {
    write(
      [renderState(state, target.url), renderDependencies(dependencies.dependencies)].join(EOL),
    )
    if (state.phase === "failed") {
      writeDependencyNotice({
        mode: state.mode,
        protocol: settings.warpProtocol,
        step: state.step,
        error: state.error,
      })
    }
    return
  }

  const local: LocalReport = {
    mode: settings.egress,
    source: sources.egress,
    protocol: settings.warpProtocol,
    settingsPath: LarpcodeSettings.filePath(),
    dependencies: dependencies.dependencies.map((dependency) => ({
      name: dependency.name,
      installed: dependency.installed,
      detail: dependency.detail,
    })),
    proxy: dependencies.proxy.value,
    missing: dependencies.missing,
  }
  write(renderLocal(local))
  if (missingDependenciesFor(settings.egress, dependencies, settings.warpProtocol).length > 0) {
    writeDependencyNotice({ mode: settings.egress, protocol: settings.warpProtocol, step: "dependency" })
  }
})

export default Runtime.handler(Commands.commands.egress.commands.status, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
