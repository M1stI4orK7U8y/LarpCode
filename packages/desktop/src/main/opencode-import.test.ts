import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  listOpenCodeCredentials,
  listOpenCodeSessions,
  prepareOpenCodeSession,
  readOpenCodeSessionPage,
  releaseOpenCodeSession,
} from "./opencode-import"

const ENVIRONMENT = [
  "LARPCODE_OPENCODE_DB",
  "LARPCODE_OPENCODE_DATA",
  "APPDATA",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "OPENCODE_DB",
] as const

const saved = new Map<string, string | undefined>()

const roots: string[] = []

beforeEach(() => {
  for (const key of ENVIRONMENT) saved.set(key, process.env[key])
})

// Bun's node:sqlite shim can retain file handles on Windows after close; only these owned test directories are removed.
afterEach(async () => {
  setSystemTime()
  for (const key of ENVIRONMENT) {
    const value = saved.get(key)

    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  saved.clear()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }).catch(() => undefined)))
})

/** An isolated home and OpenCode data directory, so the reader only sees this test's databases. */
async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-import-"))
  roots.push(root)
  const data = path.join(root, "data")
  const home = path.join(root, "home")
  const appData = path.join(root, "appdata")

  await Promise.all([
    mkdir(data, { recursive: true }),
    mkdir(home, { recursive: true }),
    mkdir(appData, { recursive: true }),
  ])
  process.env.LARPCODE_OPENCODE_DATA = data
  process.env.APPDATA = appData
  process.env.XDG_DATA_HOME = path.join(root, "xdg-data")
  process.env.XDG_CONFIG_HOME = path.join(root, "xdg-config")
  delete process.env.LARPCODE_OPENCODE_DB
  delete process.env.OPENCODE_DB

  return { data, home }
}

type Row = {
  readonly id: string
  readonly integrationID: string
  readonly label?: string | null
  readonly active?: boolean
  readonly value: string | null
}

function createDatabase(file: string, rows: readonly Row[]) {
  const db = new DatabaseSync(file)

  try {
    db.exec(
      "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, active INTEGER NOT NULL DEFAULT 0, value TEXT, time_created INTEGER NOT NULL DEFAULT 0)",
    )

    const insert = db.prepare(
      "INSERT INTO credential (id, integration_id, label, active, value, time_created) VALUES (?, ?, ?, ?, ?, ?)",
    )

    for (const row of rows) insert.run(row.id, row.integrationID, row.label ?? null, row.active ? 1 : 0, row.value, 0)
  } finally {
    db.close()
  }
}

const sessionHash = "c".repeat(64)
const sessionMissingHash = "d".repeat(64)

const sessionSchema = `
  CREATE TABLE session_v2 (
    id text PRIMARY KEY, project_id text, parent_id text, title text, directory text, agent text, model text,
    cost real, tokens_input integer, tokens_output integer, tokens_reasoning integer,
    tokens_cache_read integer, tokens_cache_write integer, idle_outcome text, metadata text,
    time_created integer, time_updated integer, time_busy integer, time_idle integer, time_viewed integer,
    time_archived integer, permission text, revert text
  );
  CREATE TABLE session_message (
    id text PRIMARY KEY, session_id text, type text, seq integer, data text
  );
  CREATE TABLE session_part (
    message_id text, session_id text, ordinal integer, type text,
    call_id text, time_created integer, time_updated integer, data text
  );
  CREATE TABLE blob (hash text PRIMARY KEY, mime text, data blob);
  CREATE TABLE session (
    id text PRIMARY KEY, parent_id text, title text, directory text, time_created integer, time_updated integer
  );
`

const sessionColumns =
  "id, project_id, parent_id, title, directory, agent, model, cost, tokens_input, tokens_output, tokens_reasoning, " +
  "tokens_cache_read, tokens_cache_write, idle_outcome, metadata, time_created, time_updated, time_busy, time_idle, " +
  "time_viewed, time_archived, permission, revert"
const sessionValues = "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?"

function createSessionDatabase(
  file: string,
  options: {
    readonly permission?: string | null
    readonly revert?: string | null
    readonly danglingRevert?: string | null
  } = {},
) {
  const db = new DatabaseSync(file)

  try {
    db.exec(sessionSchema)
    const insertSession = db.prepare(`INSERT INTO session_v2 (${sessionColumns}) VALUES (${sessionValues})`)
    const model = JSON.stringify({ id: "gpt-5", providerID: "openai", variant: "default" })

    insertSession.run(
      "ses_root",
      "proj_source",
      null,
      "Imported transcript",
      "C:/work/source",
      "build",
      model,
      0.25,
      10,
      20,
      0,
      1,
      2,
      "succeeded",
      JSON.stringify({ origin: "opencode" }),
      1_700_000_000_000,
      1_700_000_100_000,
      1_700_000_000_500,
      1_700_000_100_000,
      1_700_000_050_000,
      null,
      options.permission ?? null,
      options.revert ?? null,
    )
    insertSession.run(
      "ses_newer",
      "proj_source",
      null,
      "Newer transcript",
      "C:/work/source",
      null,
      null,
      0,
      0,
      0,
      0,
      0,
      0,
      null,
      null,
      1_700_000_200_000,
      1_700_000_200_000,
      null,
      null,
      null,
      null,
      null,
      null,
    )
    insertSession.run(
      "ses_child",
      "proj_source",
      "ses_root",
      "Subagent transcript",
      "C:/work/source",
      null,
      null,
      0,
      0,
      0,
      0,
      0,
      0,
      null,
      null,
      1,
      2,
      null,
      null,
      null,
      null,
      null,
      null,
    )
    insertSession.run(
      "ses_archived",
      "proj_source",
      null,
      "Archived transcript",
      "C:/work/source",
      null,
      null,
      0,
      0,
      0,
      0,
      0,
      0,
      null,
      null,
      1,
      2,
      null,
      null,
      null,
      3,
      null,
      null,
    )

    if (options.danglingRevert !== undefined) {
      insertSession.run(
        "ses_dangling",
        "proj_source",
        null,
        "Dangling revert",
        "C:/work/source",
        null,
        null,
        0,
        0,
        0,
        0,
        0,
        0,
        null,
        null,
        100,
        100,
        null,
        null,
        null,
        null,
        null,
        options.danglingRevert,
      )
    }

    // Legacy rows exercise the migration notice and the exclusion of sessions already copied to session_v2.
    const insertLegacy = db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)")
    insertLegacy.run("ses_root", null, "Already upgraded", "/old", 1, 2)
    insertLegacy.run("ses_legacy", null, "Legacy session", "/old", 1, 2)
    insertLegacy.run("ses_legacy_child", "ses_legacy", "Legacy child", "/old", 1, 2)

    const insertMessage = db.prepare("INSERT INTO session_message (id, session_id, type, seq, data) VALUES (?, ?, ?, ?, ?)")
    insertMessage.run("ses_newer_msg", "ses_newer", "user", 1, JSON.stringify({ text: "Newer question", time: { created: 1_700_000_200_000 } }))
    insertMessage.run(
      "msg_user",
      "ses_root",
      "user",
      1,
      JSON.stringify({
        text: "Please fix the parser",
        time: { created: 1_700_000_000_000 },
        files: [
          {
            data: "",
            mime: "image/png",
            source: { type: "inline" },
            name: "shot.png",
            uri: `media:${sessionHash}`,
            bytes: 3,
          },
        ],
      }),
    )
    insertMessage.run(
      "msg_assistant",
      "ses_root",
      "assistant",
      2,
      JSON.stringify({
        agent: "build",
        model: { id: "gpt-5", providerID: "openai" },
        content: [{ type: "text", text: "inline text" }],
        time: { created: 1_700_000_000_100, completed: 1_700_000_000_200 },
      }),
    )
    insertMessage.run(
      "msg_compact",
      "ses_root",
      "compaction",
      3,
      JSON.stringify({
        status: "completed",
        reason: "manual",
        summary: "summary",
        metadata: { keepID: "msg_user" },
        time: { created: 1_700_000_000_300 },
      }),
    )
    insertMessage.run(
      "msg_running",
      "ses_root",
      "assistant",
      4,
      JSON.stringify({
        agent: "build",
        model: { id: "gpt-5", providerID: "openai" },
        content: [],
        time: { created: 1_700_000_000_400 },
      }),
    )
    if (options.danglingRevert !== undefined)
      insertMessage.run(
        "msg_dangling",
        "ses_dangling",
        "user",
        1,
        JSON.stringify({ text: "Reverted", time: { created: 100 } }),
      )

    const insertPart = db.prepare(
      "INSERT INTO session_part (message_id, session_id, ordinal, type, data) VALUES (?, ?, ?, ?, ?)",
    )
    insertPart.run("msg_assistant", "ses_root", 0, "text", JSON.stringify({ text: "part text" }))
    insertPart.run(
      "msg_assistant",
      "ses_root",
      1,
      "tool",
      JSON.stringify({
        id: "call_1",
        name: "read",
        state: {
          status: "completed",
          input: {},
          content: [{ type: "file", uri: `media:${sessionMissingHash}`, mime: "image/png", name: "missing.png" }],
        },
        time: { created: 1_700_000_000_150 },
      }),
    )
    insertPart.run(
      "msg_running",
      "ses_root",
      0,
      "reasoning",
      JSON.stringify({ text: "latest thought", time: { created: 1_700_000_000_400 } }),
    )
    insertPart.run(
      "msg_running",
      "ses_root",
      1,
      "tool",
      JSON.stringify({
        id: "call_latest",
        name: "shell",
        state: { status: "running", input: { command: "bun test" }, metadata: {} },
        time: { created: 1_700_000_000_450 },
      }),
    )

    db.prepare("INSERT INTO blob (hash, mime, data) VALUES (?, ?, ?)").run(
      sessionHash,
      "image/png",
      new Uint8Array([1, 2, 3]),
    )
  } finally {
    db.close()
  }
}

describe("OpenCode credential reader", () => {
  test("reads legacy key credentials without touching the source database", async () => {
    const { data, home } = await workspace()
    const file = path.join(data, "opencode.db")

    createDatabase(file, [
      {
        id: "cred_1",
        integrationID: "anthropic",
        label: "Work",
        active: true,
        // Before v2.1 key credentials kept their setup-form answers in `configuration`.
        value: JSON.stringify({ type: "key", key: "sk-ant", configuration: { account: "work" } }),
      },
    ])

    const before = await readFile(file)
    const entriesBefore = await readdir(data)

    const result = listOpenCodeCredentials({ home })

    expect(result.databases).toEqual([file])
    expect(result.credentials).toEqual([
      {
        database: file,
        id: "cred_1",
        integrationID: "anthropic",
        label: "Work",
        active: true,
        value: { type: "key", key: "sk-ant", metadata: { account: "work" } },
      },
    ])
    expect(result.errors).toEqual([])
    // The source belongs to OpenCode: reading leaves the file and its directory unchanged.
    expect(await readFile(file)).toEqual(before)
    expect(await readdir(data)).toEqual(entriesBefore)
  })

  test("deduplicates a credential across profiles, keeping the active copy", async () => {
    const { data, home } = await workspace()
    const inactive = path.join(data, "opencode-one.db")
    const active = path.join(data, "opencode-two.db")
    const value = JSON.stringify({ type: "key", key: "sk-shared" })

    createDatabase(inactive, [{ id: "cred_shared", integrationID: "anthropic", label: "Older", active: false, value }])
    createDatabase(active, [{ id: "cred_shared", integrationID: "anthropic", label: "Current", active: true, value }])

    const result = listOpenCodeCredentials({ home })

    expect(result.credentials).toHaveLength(1)
    expect(result.credentials[0]).toMatchObject({
      database: active,
      id: "cred_shared",
      label: "Current",
      active: true,
    })
  })

  test("reports a corrupt profile and a bad row without losing readable credentials", async () => {
    const { data, home } = await workspace()
    const valid = path.join(data, "opencode.db")

    createDatabase(valid, [
      {
        id: "cred_good",
        integrationID: "anthropic",
        label: "Work",
        value: JSON.stringify({ type: "key", key: "sk-ant" }),
      },
      { id: "cred_bad", integrationID: "openai", label: "Personal", value: "{not json" },
      { id: "cred_empty", integrationID: "openai", label: null, value: null },
    ])
    await Bun.write(path.join(data, "opencode-broken.db"), "not a SQLite database")

    const result = listOpenCodeCredentials({ home })

    expect(result.databases).toEqual([valid])
    expect(result.credentials).toHaveLength(1)
    expect(result.credentials[0]).toMatchObject({ id: "cred_good", integrationID: "anthropic" })
    expect(result.errors).toHaveLength(3)
    expect(result.errors.some((error) => error.startsWith("opencode-broken.db: "))).toBe(true)
    expect(result.errors.some((error) => error.startsWith("opencode.db: cred_bad: "))).toBe(true)
    expect(result.errors).toContain("opencode.db: cred_empty has no stored value")
  })
})

describe("OpenCode session reader", () => {
  test("lists root sessions and reports legacy sessions without touching the source", async () => {
    const { data, home } = await workspace()
    const file = path.join(data, "opencode.db")

    createSessionDatabase(file)
    const before = await readFile(file)
    const entriesBefore = await readdir(data)

    const result = listOpenCodeSessions({ home })

    expect(result.errors).toEqual([])
    expect(result.databases).toEqual([file])
    expect(result.legacySessions).toBe(1)
    expect(result.sessions.map((session) => session.id)).toEqual(["ses_newer", "ses_root"])
    expect(result.sessions[1]).toMatchObject({
      database: file,
      title: "Imported transcript",
      directory: "C:/work/source",
      timeCreated: 1_700_000_000_000,
      timeUpdated: 1_700_000_100_000,
      messageCount: 4,
      preview: "Please fix the parser",
    })
    expect(result.sessions[0]).toMatchObject({ messageCount: 1, preview: "Newer question" })
    expect(await readFile(file)).toEqual(before)
    expect(await readdir(data)).toEqual(entriesBefore)

    const legacy = path.join(data, "opencode-legacy.db")

    const db = new DatabaseSync(legacy)

    try {
      db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER)")
      db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)").run("ses_legacy", null, "Legacy", "/old", 1, 2)
    } finally {
      db.close()
    }

    expect(listOpenCodeSessions({ home })).toMatchObject({ sessions: result.sessions, legacySessions: 2 })
    expect(() =>
      prepareOpenCodeSession({ database: legacy, sessionID: "ses_legacy", directory: "C:/work/target" }),
    ).toThrow("legacy session format")
  })

  test("pages a transcript with fresh ids, merged parts, hydrated media and remapped compactions", async () => {
    const { data, home } = await workspace()
    const file = path.join(data, "opencode.db")

    createSessionDatabase(file)
    const before = await readFile(file)
    const entriesBefore = await readdir(data)
    const prepared = prepareOpenCodeSession({ database: file, sessionID: "ses_root", directory: "C:/work/target" })

    expect(prepared.token).toBeString()
    expect(prepared.total).toBe(4)
    expect(prepared.title).toBe("Imported transcript")
    expect(prepared.info).toMatchObject({
      projectID: "proj_source",
      agent: "build",
      model: { id: "gpt-5", providerID: "openai", variant: "default" },
      cost: 0.25,
      tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 1, write: 2 } },
      outcome: "succeeded",
      metadata: { origin: "opencode" },
      location: { directory: "C:/work/target" },
      time: {
        created: 1_700_000_000_000,
        updated: 1_700_000_100_000,
        busy: 1_700_000_000_500,
        idle: 1_700_000_100_000,
        viewed: 1_700_000_050_000,
      },
    })
    expect((prepared.info as Record<string, unknown>).id).toStartWith("ses_")

    const first = readOpenCodeSessionPage({ token: prepared.token, offset: 0, limit: 2 })

    expect(first.messages).toHaveLength(2)
    expect(first.next).toBe(2)

    const user = first.messages[0] as Record<string, any>
    const assistant = first.messages[1] as Record<string, any>

    expect(user.type).toBe("user")
    expect(user.id).toStartWith("msg_")
    expect(user.id).not.toBe("msg_user")
    expect(user.text).toBe("Please fix the parser")
    expect(user.time.created).toBe(1_700_000_000_000)
    expect(user.files[0]).toMatchObject({ data: "AQID", mime: "image/png", source: { type: "inline" } })
    expect(user.files[0].uri).toBeUndefined()

    expect(assistant.type).toBe("assistant")
    expect(assistant.content.map((part: { type: string }) => part.type)).toEqual(["text", "tool", "text"])
    expect(assistant.content[0].text).toBe("part text")
    expect(assistant.content[1].state.content[0]).toEqual({
      type: "text",
      text: "[media unavailable: missing.png (image/png)]",
    })
    expect(assistant.content[2].text).toBe("inline text")

    const second = readOpenCodeSessionPage({ token: prepared.token, offset: 2, limit: 2 })

    expect(second.messages).toHaveLength(2)
    expect(second.next).toBeUndefined()

    const compaction = second.messages[0] as Record<string, any>
    const running = second.messages[1] as Record<string, any>

    expect(compaction.type).toBe("compaction")
    expect(compaction.metadata.keepID).toBe(user.id)
    expect(running.type).toBe("assistant")
    expect(running.time.completed).toBeUndefined()
    expect(running.content[0]).toMatchObject({ type: "reasoning", text: "latest thought" })
    expect(running.content[1]).toMatchObject({
      type: "tool",
      name: "shell",
      state: { status: "running", input: { command: "bun test" } },
    })

    expect(readOpenCodeSessionPage({ token: prepared.token, offset: 4, limit: 2 })).toEqual({ messages: [] })

    const again = prepareOpenCodeSession({ database: file, sessionID: "ses_root", directory: "C:/work/target" })
    const againUser = readOpenCodeSessionPage({ token: again.token, offset: 0, limit: 1 }).messages[0] as Record<string, any>

    expect((again.info as Record<string, unknown>).id).not.toBe((prepared.info as Record<string, unknown>).id)
    expect(againUser.id).not.toBe(user.id)

    releaseOpenCodeSession(prepared.token)
    releaseOpenCodeSession(again.token)
    expect(() => readOpenCodeSessionPage({ token: prepared.token, offset: 0 })).toThrow("expired")
    expect(await readFile(file)).toEqual(before)
    expect(await readdir(data)).toEqual(entriesBefore)
  })

  test("carries permissions and a remapped staged revert", async () => {
    const { data } = await workspace()
    const file = path.join(data, "opencode.db")
    const permissions = [{ action: "bash", resource: "*", effect: "allow" }]
    const legacyRevert = {
      messageID: "msg_user",
      files: [{ path: "src/app.ts", status: "modified", additions: 1, deletions: 2, patch: "@@" }],
    }

    createSessionDatabase(file, {
      permission: JSON.stringify(permissions),
      revert: JSON.stringify(legacyRevert),
      danglingRevert: JSON.stringify({ messageID: "msg_missing" }),
    })

    const prepared = prepareOpenCodeSession({ database: file, sessionID: "ses_root", directory: "C:/work/target" })
    const user = readOpenCodeSessionPage({ token: prepared.token, offset: 0, limit: 1 }).messages[0] as Record<string, any>

    releaseOpenCodeSession(prepared.token)
    expect(prepared.info).toMatchObject({
      permissions,
      revert: {
        messageID: user.id,
        files: [{ file: "src/app.ts", status: "modified", additions: 1, deletions: 2, patch: "@@" }],
      },
    })

    const dangling = prepareOpenCodeSession({ database: file, sessionID: "ses_dangling", directory: "C:/work/target" })

    expect((dangling.info as Record<string, unknown>).revert).toBeUndefined()
    releaseOpenCodeSession(dangling.token)
  })

  test("releases, evicts and expires prepared transcripts", async () => {
    const { data } = await workspace()
    const file = path.join(data, "opencode.db")

    createSessionDatabase(file)
    const input = { database: file, sessionID: "ses_root", directory: "C:/work/target" }
    const tokens: string[] = []

    for (let index = 0; index < 9; index++) tokens.push(prepareOpenCodeSession(input).token)
    expect(new Set(tokens).size).toBe(9)
    expect(() => readOpenCodeSessionPage({ token: tokens[0]!, offset: 0 })).toThrow("expired")
    expect(readOpenCodeSessionPage({ token: tokens[8]!, offset: 0, limit: 1 }).messages).toHaveLength(1)
    for (const token of tokens) releaseOpenCodeSession(token)

    const expiring = prepareOpenCodeSession(input)

    setSystemTime(new Date(Date.now() + 16 * 60_000))
    expect(() => readOpenCodeSessionPage({ token: expiring.token, offset: 0 })).toThrow("expired")
    setSystemTime()
  })
})
