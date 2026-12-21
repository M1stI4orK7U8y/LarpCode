import { LarpcodeBackup } from "@opencode/core/larpcode-backup"
import { applyEgressMode, getEgressState } from "@opencode/core/larpcode-egress"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import { Effect } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

// Passphrase-encrypted backup export/restore for LarpCode settings, Auto JB
// state, and local Auto JB drop-ins. The export is returned inline as JSON so
// the desktop can download it and the CLI can write it to a file. Restore
// applies the settings file, Auto JB file, and drop-ins, then re-applies the
// restored egress mode.

const PREFLIGHT_HEADERS = {
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "86400",
}

const preflight = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest
  const origin = request.headers.origin
  return HttpServerResponse.empty({
    status: 204,
    headers: origin
      ? { ...PREFLIGHT_HEADERS, "access-control-allow-origin": origin, vary: "origin" }
      : PREFLIGHT_HEADERS,
  })
})

const MAX_BACKUP_FILE_BYTES = 10 * 1024 * 1024

function errorResponse(cause: unknown) {
  if (cause instanceof LarpcodeBackup.BackupError) {
    return HttpServerResponse.jsonUnsafe({ ok: false, error: cause.message }, { status: cause.status })
  }
  return HttpServerResponse.jsonUnsafe(
    { ok: false, error: cause instanceof Error ? cause.message : String(cause) },
    { status: 500 },
  )
}

export const LarpcodeBackupLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    yield* router.add("OPTIONS", "/_larpcode/backup", preflight)
    yield* router.add("OPTIONS", "/_larpcode/backup/export", preflight)
    yield* router.add("OPTIONS", "/_larpcode/backup/restore", preflight)

    yield* router.add(
      "GET",
      "/_larpcode/backup",
      Effect.gen(function* () {
        return HttpServerResponse.jsonUnsafe({ ok: true, summary: LarpcodeBackup.backupSummary() })
      }),
    )

    yield* router.add(
      "POST",
      "/_larpcode/backup/export",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const parsed = yield* Effect.result(request.json)
        if (parsed._tag === "Failure")
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "invalid JSON body" }, { status: 400 })
        const body = parsed.success
        if (!body || typeof body !== "object" || Array.isArray(body))
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "JSON object required" }, { status: 400 })
        const input = body as Record<string, unknown>
        const result = yield* Effect.result(
          Effect.try({
            try: () => LarpcodeBackup.createBackup(input.passphrase),
            catch: (cause) => cause,
          }),
        )
        if (result._tag === "Failure") return errorResponse(result.failure)
        return HttpServerResponse.jsonUnsafe({ ok: true, ...result.success })
      }),
    )

    yield* router.add(
      "POST",
      "/_larpcode/backup/restore",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const parsed = yield* Effect.result(request.json)
        if (parsed._tag === "Failure")
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "invalid JSON body" }, { status: 400 })
        const body = parsed.success
        if (!body || typeof body !== "object" || Array.isArray(body))
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "JSON object required" }, { status: 400 })
        const input = body as Record<string, unknown>
        const content = input.content
        if (typeof content !== "string" || content.length === 0)
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "backup content is required" }, { status: 400 })
        if (content.length > MAX_BACKUP_FILE_BYTES)
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "backup file is too large" }, { status: 413 })
        const result = yield* Effect.result(
          Effect.try({
            try: () => LarpcodeBackup.restoreBackup(content, input.passphrase),
            catch: (cause) => cause,
          }),
        )
        if (result._tag === "Failure") return errorResponse(result.failure)
        // Restored settings may name a different egress mode; apply it so the
        // running server matches the restored file. Failures are reported in
        // the response without undoing the restore.
        const mode = LarpcodeSettings.resolved().egress
        const egress = yield* Effect.promise(() =>
          applyEgressMode(mode).catch((cause: unknown) => ({
            ok: false,
            state: getEgressState(),
            error: cause instanceof Error ? cause.message : String(cause),
          })),
        )
        return HttpServerResponse.jsonUnsafe({ ok: true, restored: result.success, egress })
      }),
    )
  }),
)
