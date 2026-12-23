import { describe, expect, test } from "bun:test"
import {
  errorOf,
  infoOf,
  initialState,
  isInstalling,
  transition,
  type Event,
  type State,
} from "./larpcode-update-machine"

function replay(events: readonly Event[], from: State = initialState()) {
  return events.reduce(transition, from)
}

describe("update machine", () => {
  test("ignores a duplicate version and never interrupts an install", () => {
    const ready = replay([{ type: "available", info: { version: "1.0.3" } }])
    expect(infoOf(ready)).toEqual({ version: "1.0.3" })
    expect(transition(ready, { type: "available", info: { version: "1.0.3" } })).toBe(ready)

    const installing = transition(ready, { type: "install", attempt: 1 })
    expect(isInstalling(installing)).toBe(true)
    expect(transition(installing, { type: "available", info: { version: "1.0.4" } })).toBe(installing)
    expect(transition(installing, { type: "install", attempt: 2 })).toBe(installing)
  })

  test("accepts a newer version while ready", () => {
    const state = replay([
      { type: "available", info: { version: "1.0.3" } },
      { type: "available", info: { version: "1.0.4" } },
    ])
    expect(infoOf(state)).toEqual({ version: "1.0.4" })
  })

  test("rejects stale install results and timeouts", () => {
    const installing = replay([
      { type: "available", info: { version: "1.0.3" } },
      { type: "install", attempt: 2 },
    ])
    expect(transition(installing, { type: "failed", attempt: 1, error: "old" })).toBe(installing)
    expect(transition(installing, { type: "installed", attempt: 1 })).toBe(installing)
    expect(transition(installing, { type: "clear-error", attempt: 2 })).toBe(installing)

    const failed = transition(installing, { type: "failed", attempt: 2, error: "The install didn't finish." })
    expect(failed.status).toBe("failed")
    expect(errorOf(failed)).toBe("The install didn't finish.")
    expect(infoOf(failed)).toEqual({ version: "1.0.3" })

    const retry = transition(failed, { type: "install", attempt: 3 })
    expect(isInstalling(retry)).toBe(true)
    const ready = transition(retry, { type: "failed", attempt: 3, error: "still stuck" })
    expect(transition(ready, { type: "clear-error", attempt: 3 })).toEqual({
      status: "ready",
      info: { version: "1.0.3" },
    })
  })

  test("disposing an install returns to the ready offer", () => {
    const installing = replay([
      { type: "available", info: { version: "1.0.3" } },
      { type: "install", attempt: 1 },
    ])
    expect(transition(installing, { type: "disposed" })).toEqual({
      status: "ready",
      info: { version: "1.0.3" },
    })
    expect(transition(initialState(), { type: "install", attempt: 1 })).toEqual(initialState())
  })
})
