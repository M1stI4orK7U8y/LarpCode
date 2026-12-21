import { randomUUID } from "node:crypto"
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { ExperimentalSessionImportInput, JsonValue } from "@opencode/client"
import { CredentialLegacy } from "@opencode/schema/credential-legacy"
import { Permission } from "@opencode/schema/permission"
import { Session } from "@opencode/schema/session"
import { SessionLegacy } from "@opencode/schema/session-legacy"
import { SessionMessage } from "@opencode/schema/session-message"
import { PersistedRevert } from "@opencode/schema/session-revert"
import { Schema } from "effect"
import type {
  OpenCodeSessionList,
  OpenCodeSessionPage,
  OpenCodeSessionPrepared,
  OpenCodeSessionSummary,
} from "../shared/ipc-rpc/opencode"

/**
 * Reads the sessions and sign-ins an installed OpenCode keeps in its own SQLite database.
 *
 * LarpCode stores its state under its own application id, so these databases
 * belong to OpenCode and are opened read-only. Importing copies a transcript or
 * a credential into LarpCode through the server API and never writes, migrates,
 * or deletes OpenCode data.
 */

type Record_ = Record<string, unknown>

type SQLValue = string | number | bigint | null | Uint8Array

type PreparedSession = {
  readonly token: string
  readonly database: string
  readonly sessionID: string
  readonly directory: string
  readonly info: ExperimentalSessionImportInput["info"]
  readonly title: string
  readonly total: number
  readonly maxSeq: number
  readonly ids: Map<string, string>
  readonly hasBlob: boolean
  readonly hasParts: boolean
  touched: number
}

const mediaRef = /^media:([0-9a-f]{64})$/
const databaseName = /^opencode(?:-[a-zA-Z0-9._-]+)?\.db$/i
const PREPARED_TTL_MS = 15 * 60_000
const MAX_PREPARED = 8
const DEFAULT_PAGE_SIZE = 100
const MAX_PAGE_SIZE = 500

const decodeCredential = Schema.decodeUnknownSync(CredentialLegacy.Value)
const decodeMessage = Schema.decodeUnknownSync(SessionMessage.Info)
const encodeMessage = Schema.encodeSync(SessionMessage.Info)
const decodePermissions = Schema.decodeUnknownSync(Permission.Ruleset)
const decodeRevert = Schema.decodeUnknownSync(PersistedRevert)

const preparedSessions = new Map<string, PreparedSession>()

export type OpenCodeCredential = {
  /** The OpenCode database this credential was read from. */
  readonly database: string
  readonly id: string
  readonly integrationID: string
  readonly label: string
  readonly active: boolean
  readonly value: Schema.Schema.Type<typeof CredentialLegacy.Value>
}

export type OpenCodeCredentialList = {
  readonly databases: readonly string[]
  readonly credentials: readonly OpenCodeCredential[]
  readonly errors: readonly string[]
}

/** OpenCode databases, most explicit source first. Tests and advanced users can point these at a copied profile. */
export function findOpenCodeDatabases(options: { readonly home?: string } = {}) {
  const explicit = process.env.LARPCODE_OPENCODE_DB
  const explicitData = process.env.LARPCODE_OPENCODE_DATA
  const home = options.home ?? os.homedir()
  const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming")
  const candidates: string[] = []

  const excluded = [process.env.XDG_DATA_HOME, process.env.LARPCODE_DESKTOP_XDG_ROOT, process.env.OPENCODE_DB].flatMap(
    (value) => (value ? [resolve(value)] : []),
  )

  const addFile = (file: string) => {
    if (!existsSync(file) || !isFile(file)) return

    if (!databaseName.test(path.basename(file)) && resolve(file) !== resolve(explicit ?? "")) return

    if (excluded.some((root) => isInside(file, root))) return
    candidates.push(resolve(file))
  }

  const addDirectory = (directory: string | undefined) => {
    if (!directory || !existsSync(directory)) return
    let names: string[]

    try {
      names = readdirSync(directory)
    } catch {
      return
    }

    for (const name of names) if (databaseName.test(name)) addFile(path.join(directory, name))
  }

  if (explicit) addFile(explicit)
  addDirectory(explicitData)
  addDirectory(path.join(home, ".local", "share", "opencode"))

  if (process.platform === "win32") addDirectory(path.join(appData, "ai.opencode.desktop", "xdg", "data", "opencode"))

  if (process.platform === "darwin")
    addDirectory(path.join(home, "Library", "Application Support", "ai.opencode.desktop", "xdg", "data", "opencode"))

  if (process.platform === "linux")
    addDirectory(
      path.join(
        process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"),
        "ai.opencode.desktop",
        "xdg",
        "data",
        "opencode",
      ),
    )

  // A custom XDG data home is where OpenCode's CLI keeps its database when the
  // user overrides it. LarpCode's own XDG root is in `excluded`.
  if (process.env.XDG_DATA_HOME) addDirectory(path.join(process.env.XDG_DATA_HOME, "opencode"))

  const seen = new Set<string>()

  return candidates.filter((file) => {
    const key = canonical(file).toLowerCase()

    if (seen.has(key)) return false
    seen.add(key)

    return true
  })
}

/** Lists credentials saved by an installed OpenCode, read-only and deduplicated across profiles. */
export function listOpenCodeCredentials(options: { readonly home?: string } = {}): OpenCodeCredentialList {
  const databases = findOpenCodeDatabases(options)
  const credentials = new Map<string, OpenCodeCredential>()
  const errors: string[] = []
  const readable: string[] = []

  for (const database of databases) {
    try {
      const result = listDatabaseCredentials(database)
      readable.push(database)
      errors.push(...result.errors)

      for (const credential of result.credentials) {
        const previous = credentials.get(credential.id)

        if (!previous || (!previous.active && credential.active)) credentials.set(credential.id, credential)
      }
    } catch (error) {
      errors.push(`${path.basename(database)}: ${message(error)}`)
    }
  }

  return { databases: readable, credentials: [...credentials.values()], errors }
}

/** Lists root, non-archived sessions saved by installed OpenCode profiles. */
export function listOpenCodeSessions(options: { readonly home?: string } = {}): OpenCodeSessionList {
  const databases = findOpenCodeDatabases(options)
  const sessions = new Map<string, OpenCodeSessionSummary>()
  const errors: string[] = []
  const readable: string[] = []
  let legacySessions = 0

  for (const database of databases) {
    try {
      const result = listDatabaseSessions(database)
      readable.push(database)
      legacySessions += result.legacySessions

      for (const session of result.sessions) {
        const previous = sessions.get(session.id)

        if (
          !previous ||
          session.timeUpdated > previous.timeUpdated ||
          (session.timeUpdated === previous.timeUpdated && session.messageCount > previous.messageCount)
        )
          sessions.set(session.id, session)
      }
    } catch (error) {
      errors.push(`${path.basename(database)}: ${message(error)}`)
    }
  }

  return {
    databases: readable,
    sessions: [...sessions.values()].sort((a, b) => b.timeUpdated - a.timeUpdated),
    legacySessions,
    errors,
  }
}

/**
 * Reserves fresh message ids for one transcript and returns its import info. The token keeps the mapping in the main
 * process, so pages do not need to rebuild it and a source message id can never collide with an earlier import.
 */
export function prepareOpenCodeSession(input: {
  readonly database: string
  readonly sessionID: string
  readonly directory: string
}): OpenCodeSessionPrepared {
  const database = findOpenCodeDatabases().find(
    (file) => canonical(file).toLowerCase() === canonical(input.database).toLowerCase(),
  )

  if (!database) throw new Error("That OpenCode database is no longer available.")
  if (!input.sessionID) throw new Error("Choose an OpenCode session to import.")
  if (!input.directory) throw new Error("Choose a destination directory for the import.")

  prunePrepared()
  const db = openReadOnly(database)

  try {
    const tables = tableNames(db)

    if (!tables.has("session_v2") || !tables.has("session_message"))
      throw new Error("This OpenCode profile uses the legacy session format. Open it once in OpenCode 2 to migrate it.")

    const row = get(db, "SELECT * FROM session_v2 WHERE id = ? LIMIT 1", input.sessionID)

    if (!isRecord(row)) throw new Error("That OpenCode session no longer exists.")

    const messageRows = all(db, "SELECT id, seq FROM session_message WHERE session_id = ? ORDER BY seq ASC", input.sessionID)
    const ids = new Map<string, string>()
    let maxSeq = 0

    for (const messageRow of messageRows) {
      if (!isRecord(messageRow) || typeof messageRow.id !== "string") continue
      ids.set(messageRow.id, SessionMessage.ID.create())
      maxSeq = Math.max(maxSeq, number(messageRow.seq))
    }

    const info = sessionInfo(row, input.directory, ids)
    const token = randomUUID()
    const prepared: PreparedSession = {
      token,
      database,
      sessionID: input.sessionID,
      directory: input.directory,
      info,
      title: title(row.title),
      total: ids.size,
      maxSeq,
      ids,
      hasBlob: tables.has("blob"),
      hasParts: tables.has("session_part"),
      touched: Date.now(),
    }

    preparedSessions.set(token, prepared)
    prunePrepared()

    return { token, info, title: prepared.title, total: prepared.total }
  } finally {
    db.close()
  }
}

/** Reads one page of a prepared transcript. */
export function readOpenCodeSessionPage(input: {
  readonly token: string
  readonly offset: number
  readonly limit?: number
}): OpenCodeSessionPage {
  const prepared = takePrepared(input.token)
  const offset = Number.isSafeInteger(input.offset) && input.offset >= 0 ? input.offset : 0
  const limit =
    input.limit === undefined
      ? DEFAULT_PAGE_SIZE
      : Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(input.limit) || DEFAULT_PAGE_SIZE))

  if (offset >= prepared.total) return { messages: [] }

  const db = openReadOnly(prepared.database)

  try {
    const rows = all(
      db,
      "SELECT id, type, data FROM session_message WHERE session_id = ? AND seq <= ? ORDER BY seq ASC LIMIT ? OFFSET ?",
      prepared.sessionID,
      prepared.maxSeq,
      limit,
      offset,
    ).map(readMessageRow)
    const parts = prepared.hasParts
      ? readParts(db, prepared.sessionID, rows.map((row) => row.id))
      : new Map<string, Record_[]>()
    const messages = rows.map((row) => {
      const data = { ...row.data }

      if (row.type === "assistant") {
        const split = parts.get(row.id)

        if (split?.length) {
          const inline = Array.isArray(data.content) ? data.content : []
          data.content = [...split, ...inline]
        }
      }

      // A summary compaction points at the first message it kept. Fresh ids keep repeated imports from colliding, so
      // the pointer moves with them.
      if (isRecord(data.metadata) && typeof data.metadata.keepID === "string") {
        const next = prepared.ids.get(data.metadata.keepID)

        if (next) data.metadata = { ...data.metadata, keepID: next }
      }

      return { sourceID: row.id, id: prepared.ids.get(row.id), type: row.type, data: SessionLegacy.message(row.type, data) }
    })

    hydrateMedia(db, messages, prepared.hasBlob)

    const next = offset + rows.length < prepared.total ? offset + rows.length : undefined

    return {
      messages: messages.map((entry) => {
        try {
          // Stored messages are flat, exactly like the rows `core` decodes from SQLite.
          return encodeMessage(
            decodeMessage({ ...entry.data, id: entry.id, type: entry.type }),
          ) as JsonValue
        } catch (error) {
          throw new Error(`Could not read OpenCode message ${entry.sourceID}: ${message(error)}`)
        }
      }),
      ...(next === undefined ? {} : { next }),
    }
  } finally {
    db.close()
  }
}

/** Drops a prepared transcript after the import succeeds or fails. */
export function releaseOpenCodeSession(token: string) {
  preparedSessions.delete(token)
}

function listDatabaseSessions(database: string) {
  const db = openReadOnly(database)

  try {
    const tables = tableNames(db)
    const sessions: OpenCodeSessionSummary[] = []

    if (tables.has("session_v2")) {
      const columns = tableColumns(db, "session_v2")
      const where = columns.has("parent_id") ? "s.parent_id IS NULL" : "1"
      const archived = columns.has("time_archived") ? "AND s.time_archived IS NULL" : ""
      const order = columns.has("time_updated") ? "s.time_updated DESC" : "s.time_created DESC"
      const stats = tables.has("session_message")
        ? `,
          (SELECT COUNT(*) FROM session_message m WHERE m.session_id = s.id) AS message_count,
          (SELECT substr(CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.text') END, 1, 240)
             FROM session_message m
            WHERE m.session_id = s.id AND m.type = 'user'
            ORDER BY m.seq ASC LIMIT 1) AS preview`
        : ", 0 AS message_count, NULL AS preview"

      for (const row of all(db, `SELECT s.*${stats} FROM session_v2 s WHERE ${where} ${archived} ORDER BY ${order}`)) {
        if (!isRecord(row)) continue
        const id = text(row.id)
        if (!id?.startsWith("ses_")) continue
        sessions.push({
          database,
          id,
          title: title(row.title),
          directory: text(row.directory) ?? "",
          timeCreated: number(row.time_created),
          timeUpdated: number(row.time_updated),
          messageCount: number(row.message_count),
          preview: preview(row.preview),
        })
      }
    }

    let legacySessions = 0

    if (tables.has("session")) {
      const columns = tableColumns(db, "session")
      const where = columns.has("parent_id") ? "s.parent_id IS NULL" : "1"
      const excluded = tables.has("session_v2") ? "AND NOT EXISTS (SELECT 1 FROM session_v2 v WHERE v.id = s.id)" : ""
      const counted = get(db, `SELECT COUNT(*) AS count FROM session s WHERE ${where} ${excluded}`)
      legacySessions = isRecord(counted) ? number(counted.count) : 0
    }

    return { sessions, legacySessions }
  } finally {
    db.close()
  }
}

function readMessageRow(row: unknown): { id: string; type: string; data: Record_ } {
  if (!isRecord(row) || typeof row.id !== "string" || typeof row.type !== "string")
    throw new Error("OpenCode returned a malformed session message.")

  const data = parseRecord(row.data)

  if (!data) throw new Error(`OpenCode message ${row.id} is not valid JSON.`)

  return { id: row.id, type: row.type, data }
}

function readParts(db: DatabaseSync, sessionID: string, messageIDs: readonly string[]) {
  const parts = new Map<string, Record_[]>()

  if (messageIDs.length === 0) return parts
  const placeholders = messageIDs.map(() => "?").join(", ")

  for (const row of all(
    db,
    `SELECT message_id, type, data FROM session_part WHERE session_id = ? AND message_id IN (${placeholders})
      ORDER BY message_id ASC, ordinal ASC`,
    sessionID,
    ...messageIDs,
  )) {
    if (!isRecord(row) || typeof row.message_id !== "string" || typeof row.type !== "string") continue
    const data = parseRecord(row.data)

    if (!data) throw new Error(`OpenCode session part for ${row.message_id} is not valid JSON.`)

    const part = typeof data.type === "string" ? data : { ...data, type: row.type }
    const list = parts.get(row.message_id)

    if (list) list.push(part)
    else parts.set(row.message_id, [part])
  }

  return parts
}

function takePrepared(token: string) {
  prunePrepared()
  const prepared = preparedSessions.get(token)

  if (!prepared) throw new Error("The OpenCode import expired. Choose the session again.")

  prepared.touched = Date.now()
  return prepared
}

function prunePrepared() {
  const now = Date.now()

  for (const [token, prepared] of preparedSessions)
    if (now - prepared.touched > PREPARED_TTL_MS) preparedSessions.delete(token)

  while (preparedSessions.size > MAX_PREPARED) {
    const oldest = [...preparedSessions.values()].sort((a, b) => a.touched - b.touched)[0]

    if (!oldest) return
    preparedSessions.delete(oldest.token)
  }
}

function emptyResult() {
  const credentials: OpenCodeCredential[] = []
  const errors: string[] = []

  return { credentials, errors }
}

function listDatabaseCredentials(database: string) {
  const db = new DatabaseSync(database, { readOnly: true })

  try {
    const tables = tableNames(db)

    if (!tables.has("credential")) return emptyResult()
    const columns = tableColumns(db, "credential")

    if (!columns.has("integration_id")) return emptyResult()

    const order = columns.has("time_created") ? "time_created ASC, id ASC" : "id ASC"

    const rows = all(
      db,
      `SELECT id, integration_id, label, active, value FROM credential WHERE integration_id IS NOT NULL ORDER BY ${order}`,
    )

    const credentials: OpenCodeCredential[] = []
    const errors: string[] = []

    for (const row of rows) {
      const id = text(row.id)
      const integrationID = text(row.integration_id)
      const raw = text(row.value)

      if (!id || !integrationID) continue

      if (!raw) {
        errors.push(`${path.basename(database)}: ${id} has no stored value`)
        continue
      }

      try {
        credentials.push({
          database,
          id,
          integrationID,
          label: text(row.label)?.trim() || integrationID,
          active: row.active === 1 || row.active === true || row.active === "1",
          value: decodeCredential(JSON.parse(raw)),
        })
      } catch (error) {
        errors.push(`${path.basename(database)}: ${id}: ${message(error)}`)
      }
    }

    return { credentials, errors }
  } finally {
    db.close()
  }
}

function tableNames(db: DatabaseSync) {
  return new Set(
    all(db, "SELECT name FROM sqlite_master WHERE type = 'table'")
      .map((row) => text(row.name))
      .filter((name): name is string => name !== undefined),
  )
}

function tableColumns(db: DatabaseSync, table: string) {
  return new Set(
    all(db, `PRAGMA table_info(${table})`)
      .map((row) => text(row.name))
      .filter((name): name is string => name !== undefined),
  )
}

function hydrateMedia(db: DatabaseSync, messages: ReadonlyArray<{ data: Record_ }>, hasBlob: boolean) {
  const hashes = new Set<string>()

  for (const message of messages) {
    if (Array.isArray(message.data.files)) for (const file of message.data.files) collectMedia(file, hashes)
    if (Array.isArray(message.data.content))
      for (const part of message.data.content) {
        if (!isRecord(part) || part.type !== "tool" || !isRecord(part.state)) continue
        if (part.state.status !== "completed" && part.state.status !== "error") continue
        if (!Array.isArray(part.state.content)) continue
        for (const item of part.state.content) collectMedia(item, hashes)
      }
  }

  if (hashes.size === 0) return

  const blobs = new Map<string, { mime: string; data: string }>()

  if (hasBlob)
    for (const hash of hashes) {
      const row = get(db, "SELECT mime, data FROM blob WHERE hash = ? LIMIT 1", hash)

      if (!isRecord(row)) continue
      const bytes = row.data

      if (!(bytes instanceof Uint8Array)) continue

      blobs.set(hash, {
        mime: text(row.mime) ?? "application/octet-stream",
        data: Buffer.from(bytes).toString("base64"),
      })
    }

  for (const message of messages) {
    if (Array.isArray(message.data.files))
      message.data.files = message.data.files.map((file) => hydrateFile(file, blobs))
    if (Array.isArray(message.data.content))
      for (const part of message.data.content) {
        if (!isRecord(part) || part.type !== "tool" || !isRecord(part.state)) continue
        if (part.state.status !== "completed" && part.state.status !== "error") continue
        if (!Array.isArray(part.state.content)) continue
        part.state.content = part.state.content.map((item) => hydrateToolItem(item, blobs))
      }
  }
}

function collectMedia(value: unknown, hashes: Set<string>) {
  if (!isRecord(value) || typeof value.uri !== "string") return
  const hash = mediaRef.exec(value.uri)?.[1]
  if (hash) hashes.add(hash)
}

function hydrateFile(value: unknown, blobs: ReadonlyMap<string, { mime: string; data: string }>) {
  if (!isRecord(value) || typeof value.uri !== "string") return value
  const hash = mediaRef.exec(value.uri)?.[1]
  if (!hash) return value
  const rest = omitMediaFields(value)
  const mime = text(rest.mime) ?? "application/octet-stream"
  const blob = blobs.get(hash)
  if (!blob)
    return {
      ...rest,
      source: { type: "inline" },
      data: Buffer.from(unavailable(mime, text(rest.name))).toString("base64"),
      mime: "text/plain",
    }
  return { ...rest, source: isRecord(rest.source) ? rest.source : { type: "inline" }, data: blob.data }
}

function omitMediaFields(value: Record_) {
  const result = { ...value }
  delete result.uri
  delete result.bytes
  delete result.width
  delete result.height
  return result
}

function hydrateToolItem(value: unknown, blobs: ReadonlyMap<string, { mime: string; data: string }>) {
  if (!isRecord(value) || value.type !== "file" || typeof value.uri !== "string") return value
  const hash = mediaRef.exec(value.uri)?.[1]
  if (!hash) return value
  const blob = blobs.get(hash)
  if (!blob) return { type: "text", text: unavailable(text(value.mime) ?? "unknown", text(value.name)) }
  const { uri: _, ...rest } = value
  return { ...rest, uri: `data:${blob.mime};base64,${blob.data}` }
}

function unavailable(mime: string, name?: string) {
  return `[media unavailable: ${name === undefined ? mime : `${name} (${mime})`}]`
}

function sessionInfo(
  row: Record_,
  directory: string,
  ids: ReadonlyMap<string, string>,
): ExperimentalSessionImportInput["info"] {
  const model = parseRecord(row.model)
  const metadata = parseRecord(row.metadata)
  const outcome = text(row.idle_outcome)
  const permissions = row.permission === null || row.permission === undefined ? undefined : decodePermissions(parseJson(row.permission))
  const revert = row.revert === null || row.revert === undefined ? undefined : remapRevert(decodeRevert(parseJson(row.revert)), ids)

  return {
    id: Session.ID.create(),
    // The server resolves the destination project from `location`; the source id is
    // only carried so the payload names a project like every other session info.
    projectID: text(row.project_id) ?? "global",
    ...(text(row.agent) ? { agent: text(row.agent)! } : {}),
    ...(model && text(model.id) && text(model.providerID)
      ? {
          model: {
            id: text(model.id)!,
            providerID: text(model.providerID)!,
            variant: text(model.variant) ?? "default",
          },
        }
      : {}),
    cost: number(row.cost),
    tokens: {
      input: number(row.tokens_input),
      output: number(row.tokens_output),
      reasoning: number(row.tokens_reasoning),
      cache: { read: number(row.tokens_cache_read), write: number(row.tokens_cache_write) },
    },
    ...(outcome === "succeeded" || outcome === "failed" || outcome === "interrupted" ? { outcome } : {}),
    time: {
      created: number(row.time_created),
      updated: number(row.time_updated),
      ...timeValue("busy", row.time_busy),
      ...timeValue("idle", row.time_idle),
      ...timeValue("viewed", row.time_viewed),
    },
    ...(title(row.title) ? { title: title(row.title) } : {}),
    ...(metadata ? { metadata: metadata as NonNullable<ExperimentalSessionImportInput["info"]["metadata"]> } : {}),
    ...(permissions ? { permissions } : {}),
    ...(revert ? { revert } : {}),
    location: { directory },
  }
}

/** Fresh message ids mean staged revert state has to point at the imported copy of the same message. */
function remapRevert(revert: ReturnType<typeof decodeRevert>, ids: ReadonlyMap<string, string>) {
  const next = ids.get(revert.messageID)

  // A revert only makes sense against a message that came with the transcript. A dangling pointer would block the
  // imported session from running, so it is dropped instead.
  if (!next) return undefined

  return { ...revert, messageID: SessionMessage.ID.make(next) }
}

function timeValue(key: "busy" | "idle" | "viewed", value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? { [key]: value } : {}
}

function openReadOnly(file: string) {
  return new DatabaseSync(file, { readOnly: true })
}

function parseJson(value: unknown) {
  return typeof value === "string" ? (JSON.parse(value) as unknown) : value
}

function parseRecord(value: unknown) {
  if (typeof value !== "string") return isRecord(value) ? value : undefined

  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record_ {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

function title(value: unknown) {
  const result = text(value)?.trim()
  return result ? result : "Untitled session"
}

function preview(value: unknown) {
  const result = text(value)?.replace(/\s+/g, " ").trim()
  return result ? result : undefined
}

// SAFETY: node:sqlite returns one dictionary per row; callers read columns by name and `text` narrows each cell.
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type -- see SAFETY above */
function all(db: DatabaseSync, sql: string, ...params: SQLValue[]) {
  return db.prepare(sql).all(...params) as Record<string, unknown>[]
}
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type */

function get(db: DatabaseSync, sql: string, ...params: SQLValue[]) {
  return db.prepare(sql).get(...params)
}

// SAFETY: SQLite cells are untrusted storage; a column is a string only when its value is one.
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- see SAFETY above */
function text(value: unknown) {
  return typeof value === "string" ? value : undefined
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */

// SAFETY: caught values are arbitrary throws; import errors only report an Error's message.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- see SAFETY above
function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function resolve(file: string) {
  return path.resolve(file)
}

function canonical(file: string) {
  try {
    return realpathSync.native(file)
  } catch {
    return resolve(file)
  }
}

function isFile(file: string) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

function isInside(file: string, root: string) {
  const target = resolve(file).toLowerCase()
  const base = resolve(root).toLowerCase()

  return target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep)
}
