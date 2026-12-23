import { Service } from "@opencode/client/effect/service"
import { Effect, Option } from "effect"
import { writeFileSync } from "node:fs"
import { EOL } from "node:os"
import path from "node:path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"
import { errorMessage } from "../../../util/error"

type ExportResponse = {
  readonly ok?: boolean
  readonly error?: string
  readonly filename?: string
  readonly content?: string
  readonly bytes?: number
  readonly created?: string
  readonly settings?: { readonly egress?: string; readonly keys?: number }
  readonly autoJb?: { readonly enabled?: boolean; readonly presets?: number; readonly localFiles?: number }
}

const handler = Effect.fn("cli.backup.export")(function* (input: Runtime.Input<typeof Commands.commands.backup.commands.export>) {
  const passphrase = Option.getOrUndefined(input.passphrase) ?? process.env.LARPCODE_BACKUP_PASSPHRASE
  if (!passphrase)
    return yield* Effect.fail(
      new Error("A backup passphrase is required. Pass --passphrase or set LARPCODE_BACKUP_PASSPHRASE."),
    )
  const server = yield* ServerConnection.resolve()
  const response = yield* Effect.tryPromise({
    try: () =>
      fetch(new URL("/_larpcode/backup/export", server.endpoint.url), {
        method: "POST",
        headers: { ...(Service.headers(server.endpoint) ?? {}), "content-type": "application/json" },
        body: JSON.stringify({ passphrase }),
        signal: AbortSignal.timeout(60_000),
      }),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
  const body = yield* Effect.promise(
    async () =>
      // SAFETY: the local server's backup export route returns the fields used below.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      (await response.json().catch(() => ({}))) as ExportResponse,
  )
  if (!response.ok || body.ok !== true || typeof body.content !== "string") {
    return yield* Effect.fail(new Error(body.error ?? `Backup export failed (HTTP ${response.status})`))
  }
  const requested = Option.getOrUndefined(input.file)
  const target = requested ?? body.filename ?? "larpcode-backup.lcbak"
  const resolved = path.resolve(process.cwd(), target)
  writeFileSync(resolved, body.content, { encoding: "utf8", mode: 0o600 })
  const lines = [
    "LarpCode backup exported",
    `  file        ${resolved}`,
    `  bytes       ${body.bytes ?? body.content.length}`,
    `  created     ${body.created ?? "-"}`,
    `  settings    egress=${body.settings?.egress ?? "direct"} keys=${body.settings?.keys ?? 0}`,
    `  auto jb     enabled=${body.autoJb?.enabled === true ? "yes" : "no"} sets=${body.autoJb?.presets ?? 0} local=${body.autoJb?.localFiles ?? 0}`,
    "",
    "Store the passphrase separately. WARP registration, credentials, and request logs are not included.",
  ]
  process.stdout.write(lines.join(EOL) + EOL)
})

export default Runtime.handler(Commands.commands.backup.commands.export, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
