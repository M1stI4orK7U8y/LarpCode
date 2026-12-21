import { describe, expect, test } from "bun:test"
import {
  selectUsageResetView,
  startUsageReset,
  transitionUsageReset,
  USAGE_RESET_FAILURE_MS,
  type UsageResetEvent,
  type UsageResetState,
} from "./reset-machine"

function replay(events: UsageResetEvent[], start = startUsageReset()) {
  return events.reduce<ReturnType<typeof transitionUsageReset>>(
    (step, event) => transitionUsageReset(step.state, event),
    start,
  )
}

function run(state: UsageResetState, event: UsageResetEvent) {
  return transitionUsageReset(state, event)
}

describe("usage reset machine", () => {
  test("starts idle and claims the click synchronously before the request runs", () => {
    const start = startUsageReset()
    expect(selectUsageResetView(start.state)).toEqual({
      status: "idle",
      labelKey: "usage.reset.action",
      disabled: false,
    })

    const requested = run(start.state, { type: "reset.requested", supported: true })
    expect(requested.state).toEqual({ status: "running", attempt: 1 })
    expect(requested.effects).toEqual([{ type: "request", attempt: 1 }])
    expect(selectUsageResetView(requested.state)).toEqual({
      status: "running",
      labelKey: "usage.reset.running",
      disabled: true,
    })
    expect(run(requested.state, { type: "reset.requested", supported: true })).toEqual({
      state: requested.state,
      effects: [],
    })
  })

  test("a plugin server without a loopback HTTP endpoint cannot get stuck running", () => {
    const start = startUsageReset()
    const unsupported = run(start.state, { type: "reset.requested", supported: false })
    expect(unsupported.state).toBe(start.state)
    expect(unsupported.effects).toEqual([])
    expect(selectUsageResetView(unsupported.state).status).toBe("idle")
  })

  test("success shows the done label and refreshes cached data", () => {
    const running = run(startUsageReset().state, { type: "reset.requested", supported: true }).state
    const succeeded = run(running, { type: "reset.succeeded", attempt: 1 })
    expect(succeeded.state).toEqual({ status: "done", attempt: 1 })
    expect(succeeded.effects).toEqual([{ type: "refresh" }])
    expect(selectUsageResetView(succeeded.state)).toEqual({
      status: "done",
      labelKey: "usage.reset.done",
      disabled: false,
    })

    // The request settling twice cannot refresh again.
    expect(run(succeeded.state, { type: "reset.succeeded", attempt: 1 })).toEqual({
      state: succeeded.state,
      effects: [],
    })
  })

  test("failure dwells, then returns to idle; retrying before the dwell stops its timer", () => {
    const running = run(startUsageReset().state, { type: "reset.requested", supported: true }).state
    const failed = run(running, { type: "reset.failed", attempt: 1 })
    expect(failed.state).toEqual({ status: "failed", attempt: 1 })
    expect(failed.effects).toEqual([{ type: "failure.timer.start", attempt: 1, timeoutMs: USAGE_RESET_FAILURE_MS }])
    expect(selectUsageResetView(failed.state)).toEqual({
      status: "failed",
      labelKey: "usage.reset.failed",
      disabled: false,
    })

    expect(run(failed.state, { type: "failure.dwelled", attempt: 2 }).state).toBe(failed.state)
    const dwelled = run(failed.state, { type: "failure.dwelled", attempt: 1 })
    expect(dwelled.state).toEqual({ status: "idle", attempt: 1 })
    expect(dwelled.effects).toEqual([])
    expect(selectUsageResetView(dwelled.state).status).toBe("idle")

    const retried = run(failed.state, { type: "reset.requested", supported: true })
    expect(retried.state).toEqual({ status: "running", attempt: 2 })
    expect(retried.effects).toEqual([{ type: "failure.timer.stop" }, { type: "request", attempt: 2 }])
  })

  test("late results from an earlier attempt are ignored", () => {
    const first = run(startUsageReset().state, { type: "reset.requested", supported: true }).state
    const failed = run(first, { type: "reset.failed", attempt: 1 }).state
    const second = run(failed, { type: "reset.requested", supported: true }).state
    expect(second).toEqual({ status: "running", attempt: 2 })

    expect(run(second, { type: "reset.succeeded", attempt: 1 })).toEqual({ state: second, effects: [] })
    expect(run(second, { type: "reset.failed", attempt: 1 })).toEqual({ state: second, effects: [] })
    const done = run(second, { type: "reset.succeeded", attempt: 2 })
    expect(done.state).toEqual({ status: "done", attempt: 2 })
    expect(done.effects).toEqual([{ type: "refresh" }])
  })

  test("disposing stops the failure timer and ignores later events", () => {
    const running = run(startUsageReset().state, { type: "reset.requested", supported: true }).state
    const failed = run(running, { type: "reset.failed", attempt: 1 }).state
    const disposed = run(failed, { type: "disposed" })
    expect(disposed.state).toEqual({ status: "disposed" })
    expect(disposed.effects).toEqual([{ type: "failure.timer.stop" }])

    expect(run(disposed.state, { type: "disposed" })).toEqual({ state: disposed.state, effects: [] })
    expect(run(disposed.state, { type: "reset.requested", supported: true })).toEqual({
      state: disposed.state,
      effects: [],
    })
    expect(run(disposed.state, { type: "reset.succeeded", attempt: 1 })).toEqual({
      state: disposed.state,
      effects: [],
    })
    expect(selectUsageResetView(disposed.state).disabled).toBe(true)
  })

  test("disposing while a request runs ignores its result", () => {
    const running = run(startUsageReset().state, { type: "reset.requested", supported: true }).state
    const disposed = run(running, { type: "disposed" })
    expect(disposed.effects).toEqual([])
    expect(run(disposed.state, { type: "reset.succeeded", attempt: 1 })).toEqual({
      state: disposed.state,
      effects: [],
    })
  })

  test("replaying a successful reset clears a prior failure", () => {
    const states = replay([
      { type: "reset.requested", supported: true },
      { type: "reset.failed", attempt: 1 },
      { type: "reset.requested", supported: true },
      { type: "reset.succeeded", attempt: 2 },
    ])
    expect(states.state).toEqual({ status: "done", attempt: 2 })
    expect(states.effects).toEqual([{ type: "refresh" }])
  })
})
