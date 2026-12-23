import { describe, expect, test } from "bun:test"
import type { SessionInfo } from "@opencode/client/promise"
import type { ServerConnection } from "@/runtime/server/registry"
import type { OpenCodeImportList, OpenCodeImportPrepared, OpenCodeImportSession } from "@/runtime/platform/platform"
import {
  INITIAL_OPENCODE_IMPORT_STATE,
  selectOpenCodeImportBusy,
  transitionOpenCodeImport,
  type OpenCodeImportEffect,
  type OpenCodeImportEvent,
  type OpenCodeImportState,
  type OpenCodeImportTarget,
} from "./opencode-import-machine"

const conn: ServerConnection.Any = { type: "sidecar", variant: "base", http: { url: "http://127.0.0.1:4096" } }

const target: OpenCodeImportTarget = { conn, directory: "/repo" }

const session: OpenCodeImportSession = {
  database: "/opencode.db",
  id: "ses_source",
  title: "Refactor importer",
  directory: "/source",
  timeCreated: 1_700_000_000_000,
  timeUpdated: 1_700_000_100_000,
  messageCount: 3,
  preview: "Fix the import",
}

const list: OpenCodeImportList = { databases: ["/opencode.db"], sessions: [session], legacySessions: 0, errors: [] }

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- the machine passes prepared info and sessions through untouched */
const info = { id: "ses_fresh", projectID: "prj", cost: 0, tokens: {} } as OpenCodeImportPrepared["info"]

const created = { id: "ses_created" } as SessionInfo
const final = { id: "ses_final" } as SessionInfo
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

function replay(events: OpenCodeImportEvent[], state: OpenCodeImportState = INITIAL_OPENCODE_IMPORT_STATE) {
  return events.reduce<{ state: OpenCodeImportState; effects: readonly OpenCodeImportEffect[] }>(
    (step, event) => transitionOpenCodeImport(step.state, event),
    { state, effects: [] },
  )
}

function steps(events: OpenCodeImportEvent[]) {
  const result: { state: OpenCodeImportState; effects: readonly OpenCodeImportEffect[] }[] = []
  let state = INITIAL_OPENCODE_IMPORT_STATE

  for (const event of events) {
    const next = transitionOpenCodeImport(state, event)
    result.push(next)
    state = next.state
  }

  return result
}

const opened: OpenCodeImportEvent[] = [
  { type: "import.requested", target },
  { type: "list.succeeded", attempt: 1, list },
]

const preparing: OpenCodeImportEvent[] = [...opened, { type: "session.selected", attempt: 1, session }]

const importing: OpenCodeImportEvent[] = [
  ...preparing,
  { type: "prepare.succeeded", attempt: 1, token: "tok_1", info, title: session.title, total: 3 },
]

describe("opencode import machine", () => {
  test("opening claims the dialog and loads the catalogue once, and retries the same attempt", () => {
    const [opening, blocked] = steps([
      { type: "import.requested", target },
      { type: "import.requested", target },
      { type: "list.succeeded", attempt: 1, list },
    ])

    expect(opening?.state).toEqual({ status: "loading", attempt: 1, target })
    expect(opening?.effects).toEqual([
      { type: "dialog.open", attempt: 1 },
      { type: "list.load", attempt: 1, target },
    ])
    expect(blocked?.state).toBe(opening?.state)
    expect(blocked?.effects).toEqual([])
    expect(opening?.state.status).toBe("loading")

    const failed = replay([{ type: "list.failed", attempt: 1, cause: "disk" }], opening?.state)
    expect(failed.state).toMatchObject({ status: "error", attempt: 1, target })
    const retried = replay([{ type: "retry.requested", attempt: 1 }], failed.state)
    expect(retried.state).toEqual({ status: "loading", attempt: 1, target })
    expect(retried.effects).toEqual([{ type: "list.load", attempt: 1, target }])

    const ready = replay([{ type: "list.succeeded", attempt: 1, list }], retried.state)
    expect(ready.state).toEqual({ status: "ready", attempt: 1, target, list })
    expect(ready.effects).toEqual([])
  })

  test("dismissing before a selection is quiet, and the next open starts a fresh attempt", () => {
    for (const events of [
      [{ type: "dialog.dismissed", attempt: 1 }] as OpenCodeImportEvent[],
      [{ type: "list.succeeded", attempt: 1, list }, { type: "dialog.dismissed", attempt: 1 }] as OpenCodeImportEvent[],
      [{ type: "list.failed", attempt: 1, cause: "disk" }, { type: "dialog.dismissed", attempt: 1 }] as OpenCodeImportEvent[],
    ]) {
      const ended = replay([{ type: "import.requested", target }, ...events])
      expect(ended.state).toEqual({ status: "idle", attempt: 1 })
      expect(ended.effects).toEqual([])
      expect(selectOpenCodeImportBusy(ended.state)).toBe(false)

      const reopened = replay([{ type: "import.requested", target }], ended.state)
      expect(reopened.state).toEqual({ status: "loading", attempt: 2, target })
    }
  })

  test("stale results and a mismatched dismissal never move the current attempt", () => {
    const loading = replay([{ type: "import.requested", target }]).state
    const ready = replay(opened).state

    for (const event of [
      { type: "list.succeeded", attempt: 2, list },
      { type: "list.failed", attempt: 2, cause: "late" },
      { type: "dialog.dismissed", attempt: 2 },
      { type: "retry.requested", attempt: 2 },
    ] as OpenCodeImportEvent[]) {
      const next = transitionOpenCodeImport(loading, event)
      expect(next.state).toBe(loading)
      expect(next.effects).toEqual([])
    }

    for (const event of [
      { type: "session.selected", attempt: 2, session },
      { type: "dialog.dismissed", attempt: 2 },
    ] as OpenCodeImportEvent[]) {
      const next = transitionOpenCodeImport(ready, event)
      expect(next.state).toBe(ready)
      expect(next.effects).toEqual([])
    }
  })

  test("selecting reserves the token, and a failed prepare returns to the list with an error", () => {
    const [, , selected, selectedAgain] = steps([
      ...opened,
      { type: "session.selected", attempt: 1, session },
      { type: "session.selected", attempt: 1, session: { ...session, id: "ses_other" } },
    ])

    expect(selected?.state).toEqual({ status: "preparing", attempt: 1, target, list, session })
    expect(selected?.effects).toEqual([{ type: "prepare.run", attempt: 1, target, session }])
    expect(selectOpenCodeImportBusy(selected!.state)).toBe(true)
    expect(selectedAgain?.state).toBe(selected?.state)

    const failed = replay([{ type: "prepare.failed", attempt: 1, cause: "gone" }], selected?.state)
    expect(failed.state).toEqual({ status: "ready", attempt: 1, target, list })
    expect(failed.effects).toEqual([{ type: "toast.failed", cause: "gone" }])
    expect(selectOpenCodeImportBusy(failed.state)).toBe(false)
  })

  test("a prepare that lands after cancellation or disposal still releases its token", () => {
    const cancelled = replay([
      ...preparing,
      { type: "dialog.dismissed", attempt: 1 },
      { type: "prepare.succeeded", attempt: 1, token: "tok_late", info, title: session.title, total: 3 },
    ])

    expect(cancelled.state).toEqual({ status: "idle", attempt: 1 })
    expect(cancelled.effects).toEqual([{ type: "token.release", token: "tok_late" }])

    const stale = replay([
      ...opened,
      { type: "prepare.succeeded", attempt: 2, token: "tok_stale", info, title: session.title, total: 3 },
    ])

    expect(stale.state).toEqual({ status: "ready", attempt: 1, target, list })
    expect(stale.effects).toEqual([{ type: "token.release", token: "tok_stale" }])

    const disposed = replay([
      ...preparing,
      { type: "disposed" },
      { type: "prepare.succeeded", attempt: 1, token: "tok_after_dispose", info, title: session.title, total: 3 },
    ])

    expect(disposed.state).toEqual({ status: "disposed" })
    expect(disposed.effects).toEqual([{ type: "token.release", token: "tok_after_dispose" }])
  })

  test("importing reports creation and progress, then opens the imported session", () => {
    const prepared = replay(importing)
    expect(prepared.state).toMatchObject({
      status: "importing",
      attempt: 1,
      target,
      token: "tok_1",
      title: session.title,
      total: 3,
      done: 0,
      imported: undefined,
    })
    expect(prepared.effects).toEqual([
      {
        type: "import.run",
        attempt: 1,
        target,
        token: "tok_1",
        info,
        title: session.title,
        total: 3,
      },
    ])
    expect(selectOpenCodeImportBusy(prepared.state)).toBe(true)

    const active = prepared.state
    const made = transitionOpenCodeImport(active, { type: "import.created", attempt: 1, session: created })
    expect(made.state).toMatchObject({ status: "importing", imported: created })
    expect(made.effects).toEqual([])
    expect(transitionOpenCodeImport(made.state, { type: "import.created", attempt: 1, session: created }).state).toBe(
      made.state,
    )
    expect(transitionOpenCodeImport(made.state, { type: "import.created", attempt: 2, session: final }).state).toBe(
      made.state,
    )

    const progressed = transitionOpenCodeImport(made.state, { type: "import.progress", attempt: 1, done: 2 })
    expect(progressed.state).toMatchObject({ status: "importing", done: 2 })
    expect(transitionOpenCodeImport(progressed.state, { type: "import.progress", attempt: 1, done: 2 }).state).toBe(
      progressed.state,
    )
    expect(transitionOpenCodeImport(progressed.state, { type: "import.progress", attempt: 2, done: 3 }).state).toBe(
      progressed.state,
    )

    const succeeded = transitionOpenCodeImport(progressed.state, {
      type: "import.succeeded",
      attempt: 1,
      session: final,
    })
    expect(succeeded.state).toEqual({ status: "idle", attempt: 1 })
    expect(succeeded.effects).toEqual([
      { type: "token.release", token: "tok_1" },
      { type: "dialog.close", attempt: 1 },
      { type: "session.imported", target, session: created },
      { type: "toast.success", title: session.title, count: 3 },
    ])
    expect(selectOpenCodeImportBusy(succeeded.state)).toBe(false)

    // Without the created event the completed response carries the session.
    const succeededFresh = replay([...importing, { type: "import.succeeded", attempt: 1, session: final }])
    expect(succeededFresh.effects).toContainEqual({ type: "session.imported", target, session: final })
  })

  test("a failed append releases the token, removes the partial session, and returns to the list", () => {
    const withPartial = replay([
      ...importing,
      { type: "import.created", attempt: 1, session: created },
      { type: "import.progress", attempt: 1, done: 100 },
      { type: "import.failed", attempt: 1, cause: "offline" },
    ])

    expect(withPartial.state).toEqual({ status: "ready", attempt: 1, target, list })
    expect(withPartial.effects).toEqual([
      { type: "token.release", token: "tok_1" },
      { type: "session.cleanup", target, sessionID: created.id },
      { type: "toast.failed", cause: "offline" },
    ])

    const beforeFirstBatch = replay([...importing, { type: "import.failed", attempt: 1, cause: "rejected" }])
    expect(beforeFirstBatch.state).toEqual({ status: "ready", attempt: 1, target, list })
    expect(beforeFirstBatch.effects).toEqual([
      { type: "token.release", token: "tok_1" },
      { type: "toast.failed", cause: "rejected" },
    ])

    // The still-open list can select again on the same attempt.
    const selected = replay([{ type: "session.selected", attempt: 1, session }], withPartial.state)
    expect(selected.state).toMatchObject({ status: "preparing", attempt: 1 })
  })

  test("dismissing while preparing cancels the prepare, and a late success releases the token", () => {
    const dismissed = replay([
      ...preparing,
      { type: "dialog.dismissed", attempt: 1 },
      { type: "prepare.succeeded", attempt: 1, token: "tok_late", info, title: session.title, total: 3 },
    ])

    expect(dismissed.state).toEqual({ status: "idle", attempt: 1 })
    expect(dismissed.effects).toEqual([{ type: "token.release", token: "tok_late" }])
  })

  test("dismissing while importing cancels the run, releases the token, and cleans up once a session exists", () => {
    const started = replay([...importing, { type: "dialog.dismissed", attempt: 1 }])
    expect(started.state).toEqual({ status: "idle", attempt: 1 })
    expect(started.effects).toEqual([
      { type: "import.cancel", attempt: 1 },
      { type: "token.release", token: "tok_1" },
    ])

    const partial = replay([
      ...importing,
      { type: "import.created", attempt: 1, session: created },
      { type: "dialog.dismissed", attempt: 1 },
    ])
    expect(partial.state).toEqual({ status: "idle", attempt: 1 })
    expect(partial.effects).toEqual([
      { type: "import.cancel", attempt: 1 },
      { type: "token.release", token: "tok_1" },
      { type: "session.cleanup", target, sessionID: created.id },
    ])

    // Results from the cancelled run are ignored after dismissal.
    for (const event of [
      { type: "import.created", attempt: 1, session: final },
      { type: "import.progress", attempt: 1, done: 1 },
      { type: "import.succeeded", attempt: 1, session: final },
      { type: "import.failed", attempt: 1, cause: "aborted" },
    ] as OpenCodeImportEvent[]) {
      const next = transitionOpenCodeImport(partial.state, event)
      expect(next.state).toBe(partial.state)
      expect(next.effects).toEqual([])
    }
  })

  test("disposal closes every open phase and cleans up an in-flight upload", () => {
    const fromIdle = replay([{ type: "disposed" }])
    expect(fromIdle.state).toEqual({ status: "disposed" })
    expect(fromIdle.effects).toEqual([])

    const fromLoading = replay([{ type: "import.requested", target }, { type: "disposed" }])
    expect(fromLoading.state).toEqual({ status: "disposed" })
    expect(fromLoading.effects).toEqual([{ type: "dialog.close", attempt: 1 }])

    const fromReady = replay([...opened, { type: "disposed" }])
    expect(fromReady.state).toEqual({ status: "disposed" })
    expect(fromReady.effects).toEqual([{ type: "dialog.close", attempt: 1 }])

    const fromError = replay([...opened.slice(0, 1), { type: "list.failed", attempt: 1, cause: "x" }, { type: "disposed" }])
    expect(fromError.state).toEqual({ status: "disposed" })
    expect(fromError.effects).toEqual([{ type: "dialog.close", attempt: 1 }])

    const fromPreparing = replay([...preparing, { type: "disposed" }])
    expect(fromPreparing.state).toEqual({ status: "disposed" })
    expect(fromPreparing.effects).toEqual([
      { type: "import.cancel", attempt: 1 },
      { type: "dialog.close", attempt: 1 },
    ])

    const fromImporting = replay([
      ...importing,
      { type: "import.created", attempt: 1, session: created },
      { type: "disposed" },
    ])
    expect(fromImporting.state).toEqual({ status: "disposed" })
    expect(fromImporting.effects).toEqual([
      { type: "import.cancel", attempt: 1 },
      { type: "token.release", token: "tok_1" },
      { type: "session.cleanup", target, sessionID: created.id },
      { type: "dialog.close", attempt: 1 },
    ])
  })

  test("a disposed machine ignores every later event", () => {
    const disposed = replay([...preparing, { type: "disposed" }]).state

    for (const event of [
      { type: "import.requested", target },
      { type: "list.succeeded", attempt: 1, list },
      { type: "list.failed", attempt: 1, cause: "late" },
      { type: "retry.requested", attempt: 1 },
      { type: "session.selected", attempt: 1, session },
      { type: "prepare.failed", attempt: 1, cause: "late" },
      { type: "import.created", attempt: 1, session: created },
      { type: "import.progress", attempt: 1, done: 1 },
      { type: "import.succeeded", attempt: 1, session: final },
      { type: "import.failed", attempt: 1, cause: "late" },
      { type: "dialog.dismissed", attempt: 1 },
      { type: "disposed" },
    ] as OpenCodeImportEvent[]) {
      const next = transitionOpenCodeImport(disposed, event)
      expect(next.state).toBe(disposed)
      expect(next.effects).toEqual([])
    }

    expect(selectOpenCodeImportBusy(disposed)).toBe(false)
  })
})
