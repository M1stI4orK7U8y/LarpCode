import { describe, expect, test } from "bun:test"
import {
  initialRotateState,
  isRotating,
  transitionRotate,
  type RotateEvent,
  type RotateState,
} from "./egress-rotate-machine"

function replay(events: readonly RotateEvent[], from: RotateState = initialRotateState()) {
  return events.reduce(
    (current, event) => {
      const next = transitionRotate(current.state, event)
      current.effects.push(...next.effects)
      return { state: next.state, effects: current.effects }
    },
    { state: from, effects: [] as ReturnType<typeof transitionRotate>["effects"][number][] },
  )
}

describe("manual egress rotation machine", () => {
  test("claims a rotation synchronously and ignores a second request while it runs", () => {
    const started = transitionRotate(initialRotateState(), { type: "rotate.requested" })

    expect(started.state).toEqual({ status: "rotating", attempt: 1 })
    expect(isRotating(started.state)).toBe(true)
    expect(started.effects).toEqual([{ type: "toast.pending.show" }, { type: "rotate.run", attempt: 1 }])

    const repeated = transitionRotate(started.state, { type: "rotate.requested" })

    expect(repeated.state).toBe(started.state)
    expect(repeated.effects).toEqual([])
  })

  test.each([
    ["rotated", { type: "toast.rotated" }],
    ["same_ip", { type: "toast.same_ip" }],
    ["unverified", { type: "toast.unverified" }],
  ] as const)("settles %s with a matching notice", (outcome, notice) => {
    const running = transitionRotate(initialRotateState(), { type: "rotate.requested" }).state
    const settled = transitionRotate(running, { type: "rotate.succeeded", attempt: 1, outcome })

    expect(settled.state).toEqual({ status: "idle", issued: 1 })
    expect(settled.effects).toEqual([{ type: "toast.pending.dismiss" }, notice])
  })

  test("settles a failure and allows a later retry with a new attempt", () => {
    const running = transitionRotate(initialRotateState(), { type: "rotate.requested" }).state
    const failed = transitionRotate(running, { type: "rotate.failed", attempt: 1, error: "no route" })

    expect(failed.state).toEqual({ status: "idle", issued: 1 })
    expect(failed.effects).toEqual([
      { type: "toast.pending.dismiss" },
      { type: "toast.failed", error: "no route" },
    ])

    const retried = transitionRotate(failed.state, { type: "rotate.requested" })

    expect(retried.state).toEqual({ status: "rotating", attempt: 2 })
  })

  test("ignores stale results after a retry", () => {
    const first = transitionRotate(initialRotateState(), { type: "rotate.requested" }).state
    const disposed = transitionRotate(first, { type: "disposed" })
    const second = transitionRotate(disposed.state, { type: "rotate.requested" }).state

    const stale = transitionRotate(second, { type: "rotate.succeeded", attempt: 1, outcome: "rotated" })
    expect(stale.state).toBe(second)
    expect(stale.effects).toEqual([])

    const current = transitionRotate(second, { type: "rotate.succeeded", attempt: 2, outcome: "rotated" })
    expect(current.state).toEqual({ status: "idle", issued: 2 })
  })

  test("disposing while rotating dismisses the pending toast and ignores the late reply", () => {
    const running = transitionRotate(initialRotateState(), { type: "rotate.requested" }).state
    const disposed = transitionRotate(running, { type: "disposed" })

    expect(disposed.state).toEqual({ status: "idle", issued: 1 })
    expect(disposed.effects).toEqual([{ type: "toast.pending.dismiss" }])

    const late = transitionRotate(disposed.state, { type: "rotate.succeeded", attempt: 1, outcome: "rotated" })
    expect(late.state).toBe(disposed.state)
    expect(late.effects).toEqual([])

    const idle = transitionRotate(initialRotateState(), { type: "disposed" })
    expect(idle.state.status).toBe("idle")
    expect(idle.effects).toEqual([])
  })

  test("replays a full rotation without carrying a stale notice", () => {
    const result = replay([
      { type: "rotate.requested" },
      { type: "rotate.succeeded", attempt: 1, outcome: "same_ip" },
      { type: "rotate.requested" },
      { type: "rotate.failed", attempt: 2, error: "cooling down" },
    ])

    expect(result.state).toEqual({ status: "idle", issued: 2 })
    expect(result.effects).toEqual([
      { type: "toast.pending.show" },
      { type: "rotate.run", attempt: 1 },
      { type: "toast.pending.dismiss" },
      { type: "toast.same_ip" },
      { type: "toast.pending.show" },
      { type: "rotate.run", attempt: 2 },
      { type: "toast.pending.dismiss" },
      { type: "toast.failed", error: "cooling down" },
    ])
  })
})
