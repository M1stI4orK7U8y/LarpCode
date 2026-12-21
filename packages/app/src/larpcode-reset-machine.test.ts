import { describe, expect, test } from "bun:test"
import {
  doneRecord,
  errorOf,
  initialState,
  isRunning,
  lastRecord,
  normalizeResetRecord,
  rotationResultOf,
  toneOf,
  transition,
  type ResetRecord,
  type RotationResult,
  type State,
} from "./larpcode-reset-machine"

const record = (warp?: RotationResult): ResetRecord => ({ at: 1_700_000_000_000, servers: 2, warp })

function replay(events: Parameters<typeof transition>[1][], from: State = initialState()) {
  return events.reduce(transition, from)
}

describe("reset and rotate machine", () => {
  test("claims the run synchronously and keeps the previous record visible", () => {
    const previous = record({ status: "rotated", ip_before: "198.51.100.1", ip_after: "203.0.113.5" })
    const restored = transition(initialState(), { type: "restore", last: previous })
    expect(lastRecord(restored)).toEqual(previous)
    expect(toneOf(restored)).toBe("neutral")

    const running = transition(restored, { type: "start", attempt: 1 })
    expect(isRunning(running)).toBe(true)
    expect(lastRecord(running)).toEqual(previous)
    expect(toneOf(running)).toBe("warning")

    // A second start while running is ignored rather than replacing the attempt.
    expect(transition(running, { type: "start", attempt: 2 })).toBe(running)
  })

  test("applies only the current attempt result", () => {
    const running = replay([
      { type: "start", attempt: 1 },
      { type: "done", attempt: 0, record: record({ status: "rotated" }) },
      { type: "failed", attempt: 0, error: "stale" },
    ])
    expect(isRunning(running)).toBe(true)

    const done = transition(running, { type: "done", attempt: 1, record: record({ status: "same_ip" }) })
    expect(done.status).toBe("done")
    expect(doneRecord(done)?.warp?.status).toBe("same_ip")
    expect(toneOf(done)).toBe("warning")
  })

  test("reports failures and keeps the last successful rotation", () => {
    const previous = record({ status: "rotated" })
    let state = replay([
      { type: "restore", last: previous },
      { type: "start", attempt: 1 },
      { type: "failed", attempt: 1, error: "reset endpoint failed" },
    ])
    expect(state.status).toBe("failed")
    expect(errorOf(state)).toBe("reset endpoint failed")
    expect(lastRecord(state)).toEqual(previous)
    expect(toneOf(state)).toBe("danger")

    state = transition(state, { type: "dismiss" })
    expect(state.status).toBe("idle")
    expect(errorOf(state)).toBeUndefined()
    expect(lastRecord(state)).toEqual(previous)
  })

  test("maps rotation outcomes to honest tone", () => {
    for (const status of ["rotated", "same_ip", "unverified", "skipped", "failed"]) {
      const state = replay([
        { type: "start", attempt: 1 },
        { type: "done", attempt: 1, record: record({ status }) },
      ])
      expect(toneOf(state)).toBe(
        status === "failed" ? "danger" : status === "rotated" ? "accent" : "warning",
      )
    }
    expect(toneOf(replay([{ type: "start", attempt: 1 }, { type: "done", attempt: 1, record: record() }]))).toBe(
      "accent",
    )
  })

  test("Direct reset never reports a failed rotation", () => {
    const direct = {
      status: "failed",
      mode: "direct",
      step: "mode",
      error: "Direct mode has no tunnel to rotate.",
    }
    const warp = { status: "failed", mode: "warp", step: "register", error: "wgcf register failed" }
    const rateLimited = {
      status: "failed",
      mode: "warp",
      step: "rate-limit",
      error: "Rotation limit reached (30/30 in the last hour). Try again in 14 min.",
    }

    expect(rotationResultOf(direct)).toBeUndefined()
    expect(rotationResultOf(undefined)).toBeUndefined()
    expect(rotationResultOf(warp)).toEqual(warp)
    expect(rotationResultOf(rateLimited)).toBeUndefined()

    const legacy = { at: 1, servers: 1, warp: direct }
    expect(normalizeResetRecord(legacy)).toEqual({ at: 1, servers: 1 })
    expect(normalizeResetRecord({ at: 1, servers: 1, warp })).toMatchObject({ warp })
    expect(normalizeResetRecord({ at: 1, servers: 1, warp: rateLimited })).toEqual({ at: 1, servers: 1 })
    expect(
      toneOf(
        replay([
          { type: "start", attempt: 1 },
          { type: "done", attempt: 1, record: { at: 1, servers: 1, warp: rateLimited } },
        ]),
      ),
    ).toBe("accent")

    const done = replay([
      { type: "start", attempt: 1 },
      { type: "done", attempt: 1, record: normalizeResetRecord(legacy) },
    ])
    expect(toneOf(done)).toBe("accent")
    expect(doneRecord(done)?.warp).toBeUndefined()
    expect(toneOf(replay([{ type: "start", attempt: 1 }, { type: "done", attempt: 1, record: legacy }]))).toBe("accent")
  })

  test("disposing a running request cancels it without inventing a result", () => {
    const previous = record({ status: "rotated" })
    const state = replay([
      { type: "restore", last: previous },
      { type: "start", attempt: 1 },
      { type: "disposed" },
      { type: "done", attempt: 1, record: record({ status: "failed" }) },
    ])
    expect(state.status).toBe("idle")
    expect(lastRecord(state)).toEqual(previous)
    expect(doneRecord(state)).toBeUndefined()
  })
})
