import { Service } from "@opencode/client/effect/service"
import { dependencyFailureNotice, formatDependencyNotice } from "@opencode/util/larpcode-dependencies"
import { Effect, Option } from "effect"
import { readFileSync } from "node:fs"
import { EOL } from "node:os"
import path from "node:path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"
import { errorMessage } from "../../../util/error"

type RestoreResponse = {
  readonly ok?: boolean
  readonly error?: string
  readonly restored?: {
    readonly settings?: { readonly egress?: string; readonly keys?: number }
    readonly autoJb?: { readonly enabled?: boolean; readonly presets?: number; readonly localFiles?: number }
    readonly kept?: readonly string[]
  }
  readonly egress?: { readonly ok?: boolean; readonly error?: string }
}

const handler = Effect.fn("cli.backup.restore")(function* (
  input: Runtime.Input<typeof Commands.commands.backup.commands.restore>,
) {
  const passphrase = Option.getOrUndefined(input.passphrase) ?? process.env.LARPCODE_BACKUP_PASSPHRASE
  if (!passphrase)
    return yield* Effect.fail(
      new Error("A backup passphrase is required. Pass --passphrase or set LARPCODE_BACKUP_PASSPHRASE."),
    )
  const file = path.resolve(process.cwd(), input.file)
  let content: string
  try {
    content = readFileSync(file, "utf8")
  } catch (cause) {
    return yield* Effect.fail(
      new Error(`Could not read backup file ${file}: ${cause instanceof Error ? cause.message : String(cause)}`),
    )
  }
  const server = yield* ServerConnection.resolve()
  const response = yield* Effect.tryPromise({
    try: () =>
      fetch(new URL("/_larpcode/backup/restore", server.endpoint.url), {
        method: "POST",
        headers: { ...(Service.headers(server.endpoint) ?? {}), "content-type": "application/json" },
        body: JSON.stringify({ passphrase, content }),
        signal: AbortSignal.timeout(300_000),
      }),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
  const body = yield* Effect.promise(
    async () =>
      // SAFETY: the local server's backup restore route returns the fields used below.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      (await response.json().catch(() => ({}))) as RestoreResponse,
  )
  if (!response.ok || body.ok !== true) {
    return yield* Effect.fail(new Error(body.error ?? `Backup restore failed (HTTP ${response.status})`))
  }
  const restored = body.restored
  const lines = [
    "LarpCode backup restored",
    `  settings    egress=${restored?.settings?.egress ?? "direct"} keys=${restored?.settings?.keys ?? 0}`,
    `  auto jb     enabled=${restored?.autoJb?.enabled === true ? "yes" : "no"} sets=${restored?.autoJb?.presets ?? 0} local=${restored?.autoJb?.localFiles ?? 0}`,
  ]
  if (restored?.kept?.length) lines.push(`  kept        ${restored.kept.join(", ")}`)
  if (body.egress && body.egress.ok === false) {
    lines.push(`  egress      not applied: ${body.egress.error ?? "unknown error"}`)
    const notice = dependencyFailureNotice({
      mode: restored?.settings?.egress,
      error: body.egress.error,
    })
    if (notice) lines.push(formatDependencyNotice(notice))
    process.exitCode = 1
  } else if (restored?.settings?.egress) {
    lines.push(`  egress      ${restored.settings.egress}`)
  }
  process.stdout.write(lines.join(EOL) + EOL)
})

export default Runtime.handler(Commands.commands.backup.commands.restore, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
