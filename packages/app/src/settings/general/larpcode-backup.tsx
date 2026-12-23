import { Button } from "@opencode/ui/button"
import { createEffect, createMemo, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"

type BackupSummary = {
  settings?: { egress?: string; autoRotate?: boolean; keys?: number }
  autoJb?: { enabled?: boolean; custom?: boolean; presets?: number; localFiles?: number }
  maxBytes?: number
}

type ExportResult = {
  ok?: boolean
  error?: string
  filename?: string
  content?: string
  bytes?: number
}

type RestoreResult = {
  ok?: boolean
  error?: string
  restored?: {
    settings?: { keys?: number; egress?: string }
    autoJb?: { enabled?: boolean; presets?: number; localFiles?: number }
  }
  egress?: { ok?: boolean; error?: string }
}

type Page = {
  summary?: BackupSummary
  summaryError?: string
  passphrase: string
  fileName?: string
  fileContent?: string
  confirmRestore: boolean
  busy?: "export" | "restore"
  notice?: string
  error?: string
}

const MIN_PASSPHRASE = 8

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// Passphrase-encrypted backup export/restore for LarpCode settings, Auto JB
// sets, and local drop-ins. The server owns the files and crypto; this page
// only asks for the passphrase, downloads the exported JSON, and uploads a
// backup file to restore.
export function SettingsBackup() {
  const language = useLanguage()
  const servers = useServers()
  const [page, setPage] = createStore<Page>({
    passphrase: "",
    confirmRestore: false,
  })

  const t = (key: string, params?: Record<string, string>) =>
    language.t(key as Parameters<typeof language.t>[0], params)

  const target = createMemo(() => {
    for (const conn of servers.list) {
      const http = ServerConnection.http(conn)
      if (http?.url) return { conn, http }
    }
    return undefined
  })

  const headers = (http: ServerConnection.HttpBase): Record<string, string> | undefined => {
    if (!http.password) return undefined
    return { authorization: `Basic ${authTokenFromCredentials({ password: http.password })}` }
  }

  const loadSummary = async (http: ServerConnection.HttpBase, signal?: AbortSignal) => {
    try {
      const response = await fetch(new URL("/_larpcode/backup", http.url), { headers: headers(http), signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      // SAFETY: the backup route returns `{ ok, summary }` from this app's sidecar.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json()) as { ok?: boolean; summary?: BackupSummary; error?: string }
      if (!body.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
      setPage({ summary: body.summary, summaryError: undefined })
    } catch (error) {
      if (signal?.aborted) return
      setPage("summaryError", t("settings.backup.summary.error", { error: messageOf(error) }))
    }
  }

  createEffect(() => {
    const current = target()
    if (!current) {
      setPage({ summaryError: t("settings.backup.noServer") })
      return
    }
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    void loadSummary(current.http, controller.signal)
  })

  const download = (filename: string, content: string) => {
    const blob = new Blob([content], { type: "application/json" })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = filename
    anchor.style.display = "none"
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const checkPassphrase = () => {
    if (page.passphrase.length < MIN_PASSPHRASE) {
      setPage("error", t("settings.backup.passphrase.tooShort"))
      return false
    }
    return true
  }

  const exportBackup = async () => {
    const current = target()
    if (!current || page.busy) return
    setPage({ error: undefined, notice: undefined, confirmRestore: false })
    if (!checkPassphrase()) return
    setPage("busy", "export")
    try {
      const response = await fetch(new URL("/_larpcode/backup/export", current.http.url), {
        method: "POST",
        headers: { ...headers(current.http), "content-type": "application/json" },
        body: JSON.stringify({ passphrase: page.passphrase }),
      })
      // SAFETY: the export route returns `{ ok, filename, content, bytes, error? }`.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json().catch(() => ({}))) as ExportResult
      if (!response.ok || body.ok !== true) throw new Error(body.error ?? `HTTP ${response.status}`)
      if (typeof body.content !== "string" || typeof body.filename !== "string") {
        throw new Error(t("settings.backup.error.malformed"))
      }
      download(body.filename, body.content)
      setPage(
        "notice",
        t("settings.backup.exported", { bytes: String(body.bytes ?? body.content.length), filename: body.filename }),
      )
    } catch (error) {
      setPage("error", t("settings.backup.exportError", { error: messageOf(error) }))
    } finally {
      setPage("busy", undefined)
    }
  }

  const chooseFile = async (file: File | undefined) => {
    setPage({ error: undefined, notice: undefined, confirmRestore: false })
    if (!file) {
      setPage({ fileName: undefined, fileContent: undefined })
      return
    }
    try {
      const content = await file.text()
      setPage({ fileName: file.name, fileContent: content })
    } catch (error) {
      setPage("error", t("settings.backup.restoreError", { error: messageOf(error) }))
    }
  }

  const restoreBackup = async () => {
    const current = target()
    if (!current || page.busy || !page.fileContent) return
    setPage({ error: undefined, notice: undefined })
    if (!checkPassphrase()) return
    if (!page.confirmRestore) {
      setPage("confirmRestore", true)
      return
    }
    setPage({ confirmRestore: false, busy: "restore" })
    try {
      const response = await fetch(new URL("/_larpcode/backup/restore", current.http.url), {
        method: "POST",
        headers: { ...headers(current.http), "content-type": "application/json" },
        body: JSON.stringify({ passphrase: page.passphrase, content: page.fileContent }),
      })
      // SAFETY: the restore route returns `{ ok, restored, egress, error? }`.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json().catch(() => ({}))) as RestoreResult
      if (!response.ok || body.ok !== true) throw new Error(body.error ?? `HTTP ${response.status}`)
      const restored = body.restored
      setPage(
        "notice",
        t("settings.backup.restored", {
          settings: String(restored?.settings?.keys ?? 0),
          presets: String(restored?.autoJb?.presets ?? 0),
          localFiles: String(restored?.autoJb?.localFiles ?? 0),
        }),
      )
      if (body.egress && body.egress.ok === false) {
        setPage("error", t("settings.backup.egressFailed", { error: body.egress.error ?? "unknown error" }))
      }
      await loadSummary(current.http)
    } catch (error) {
      setPage("error", t("settings.backup.restoreError", { error: messageOf(error) }))
    } finally {
      setPage("busy", undefined)
    }
  }

  return (
    <>
      <SettingsList>
        <SettingsRow title={t("settings.backup.summary.title")} description={t("settings.backup.summary.egressNote")}>
          <Show
            when={page.summary}
            fallback={
              <span class="text-v2-text-text-muted">
                {page.summaryError ?? t("settings.backup.summary.loading")}
              </span>
            }
          >
            {(summary) => (
              <span class="network-mono" data-action="settings-backup-summary">
                {t("settings.backup.summary.description", {
                  settings: String(summary().settings?.keys ?? 0),
                  presets: String(summary().autoJb?.presets ?? 0),
                  localFiles: String(summary().autoJb?.localFiles ?? 0),
                })}
              </span>
            )}
          </Show>
        </SettingsRow>
        <SettingsRow
          title={t("settings.backup.passphrase.title")}
          description={t("settings.backup.passphrase.description")}
        >
          <input
            class="network-input !w-64"
            type="password"
            autocomplete="new-password"
            aria-label={t("settings.backup.passphrase.title")}
            placeholder={t("settings.backup.passphrase.placeholder")}
            value={page.passphrase}
            disabled={page.busy !== undefined}
            data-action="settings-backup-passphrase"
            onInput={(event) => {
              setPage({ passphrase: event.currentTarget.value, confirmRestore: false })
            }}
          />
        </SettingsRow>
        <SettingsRow title={t("settings.backup.export")} description={t("settings.backup.export.description")}>
          <Button
            variant="outline"
            size="small"
            disabled={page.busy !== undefined || page.passphrase.length < MIN_PASSPHRASE}
            data-action="settings-backup-export"
            onClick={() => void exportBackup()}
          >
            {page.busy === "export" ? t("settings.backup.exporting") : t("settings.backup.export")}
          </Button>
        </SettingsRow>
        <SettingsRow
          title={t("settings.backup.file.title")}
          description={
            page.fileName
              ? t("settings.backup.file.chosen", { name: page.fileName })
              : t("settings.backup.file.description")
          }
        >
          <input
            class="network-input !w-64"
            type="file"
            accept=".lcbak,.json,application/json"
            aria-label={t("settings.backup.file.choose")}
            disabled={page.busy !== undefined}
            data-action="settings-backup-file"
            onChange={(event) => void chooseFile(event.currentTarget.files?.[0])}
          />
        </SettingsRow>
        <SettingsRow
          title={t("settings.backup.restore")}
          description={
            page.confirmRestore
              ? t("settings.backup.restoreConfirm.description")
              : t("settings.backup.restore.description")
          }
        >
          <Button
            variant={page.confirmRestore ? "ghost-danger" : "outline"}
            size="small"
            disabled={
              page.busy !== undefined || !page.fileContent || page.passphrase.length < MIN_PASSPHRASE
            }
            data-action="settings-backup-restore"
            onClick={() => void restoreBackup()}
          >
            {page.busy === "restore"
              ? t("settings.backup.restoring")
              : page.confirmRestore
                ? t("settings.backup.restoreConfirm")
                : t("settings.backup.restore")}
          </Button>
        </SettingsRow>
      </SettingsList>
      <Show when={page.notice}>
        {(message) => (
          <div class="px-4 py-2 text-[12px] text-v2-text-text-muted" role="status" data-action="settings-backup-notice">
            {message()}
          </div>
        )}
      </Show>
      <Show when={page.error}>
        {(message) => (
          <div class="px-4 py-2 text-[12px] text-v2-state-fg-danger" role="alert" data-action="settings-backup-error">
            {message()}
          </div>
        )}
      </Show>
    </>
  )
}
