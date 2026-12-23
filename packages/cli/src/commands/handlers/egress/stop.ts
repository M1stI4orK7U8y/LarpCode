import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { attempt, discover, fetchJson, isEgressState, renderState, write } from "./shared"

const handler = Effect.fn("cli.egress.stop")(function* () {
  const target = yield* discover()
  if (!target) return yield* Effect.fail(new Error("No LarpCode server is running. Start LarpCode first."))
  const { status, body } = yield* attempt(() =>
    fetchJson(target, "/_larpcode/egress/stop", { method: "POST", timeoutMs: 60_000 }),
  )
  const state = isEgressState(body.state) ? body.state : undefined
  if (state) write(renderState(state, target.url))
  if (status !== 200 || body.ok !== true) {
    if (typeof body.error === "string") process.stderr.write(body.error + EOL)
    else if (status !== 200) process.stderr.write(`Stop failed (HTTP ${status}).` + EOL)
    process.exitCode = 1
    return
  }
  write("The selected mode is unchanged. Requests stay fail-closed until you start the tunnel or switch to Direct.")
})

export default Runtime.handler(Commands.commands.egress.commands.stop, () =>
  handler().pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
