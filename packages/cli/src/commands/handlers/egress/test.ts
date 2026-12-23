import { Effect } from "effect"
import { EOL } from "node:os"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { attempt, discover, fetchJson, isEgressState, renderState, write, writeDependencyNotice } from "./shared"

const handler = Effect.fn("cli.egress.test")(function* () {
  const target = yield* discover()
  if (!target) return yield* Effect.fail(new Error("No LarpCode server is running. Start LarpCode first."))
  const { status, body } = yield* attempt(() =>
    fetchJson(target, "/_larpcode/egress/test", { method: "POST", timeoutMs: 60_000 }),
  )
  const state = isEgressState(body.state) ? body.state : undefined
  if (state) write(renderState(state, target.url))
  if (status !== 200 || body.ok !== true) {
    writeDependencyNotice({
      mode: state?.mode,
      protocol: LarpcodeSettings.resolved().warpProtocol,
      step: state?.step,
      error: typeof body.error === "string" ? body.error : state?.error,
    })
    if (typeof body.error === "string") process.stderr.write(body.error + EOL)
    else if (status !== 200) process.stderr.write(`Test failed (HTTP ${status}).` + EOL)
    process.exitCode = 1
  }
})

export default Runtime.handler(Commands.commands.egress.commands.test, () =>
  handler().pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
