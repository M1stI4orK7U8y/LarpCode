import { describe, expect, test } from "bun:test"
import {
  credentialsFor,
  initialState,
  loginCredentials,
  publicState,
  targetFor,
  transition,
  type Event,
  type Observation,
  type State,
  type TorEndpoint,
  type WarpEndpoint,
} from "./egress-proxy-machine"

const prior = { mode: "system" } as const
const endpoint: WarpEndpoint = { host: "127.0.0.1", port: 43123, username: "user", password: "secret" }
const torEndpoint: TorEndpoint = { host: "127.0.0.1", port: 43125 }

function replay(events: readonly Event[], from: State = initialState(prior)) {
  return events.reduce(transition, from)
}

describe("desktop egress proxy machine", () => {
  test("restores the captured prior proxy config in direct mode", () => {
    const applied = replay(
      [
        { type: "observed", seq: 1, observation: { kind: "warp", phase: "ready", exitIp: "203.0.113.5", endpoint } },
        { type: "proxy.applied", attempt: 1 },
      ],
      initialState(prior),
    )
    expect(applied.status).toBe("applied")
    expect(targetFor(applied)).toEqual({ kind: "warp", host: endpoint.host, port: endpoint.port })

    const restored = replay([{ type: "observed", seq: 2, observation: { kind: "direct" } }], applied)
    expect(restored.status).toBe("no-proxy")
    expect(targetFor(restored)).toEqual({ kind: "prior", config: prior })
    expect(publicState(restored)).toEqual({ status: "no-proxy" })
  })

  test("applies the Tor bridge only after setProxy succeeds and rejects while Tor is not ready", () => {
    const starting = transition(initialState(prior), {
      type: "observed",
      seq: 1,
      observation: { kind: "tor", phase: "starting", step: "Bootstrapping Tor" },
    })
    expect(starting.status).toBe("waiting")
    expect(starting.status === "waiting" && starting.reason).toBe("server-starting")
    expect(targetFor(starting)).toEqual({ kind: "tor-reject" })

    const failed = transition(starting, {
      type: "observed",
      seq: 2,
      observation: { kind: "tor", phase: "failed", step: "trace", error: "tor=off" },
    })
    expect(failed.status).toBe("waiting")
    expect(failed.status === "waiting" && failed.reason).toBe("server-failed")
    expect(targetFor(failed)).toEqual({ kind: "tor-reject" })

    const waiting = transition(failed, {
      type: "observed",
      seq: 3,
      observation: { kind: "tor", phase: "ready", exitIp: "198.51.100.7", endpoint: torEndpoint },
    })
    expect(waiting.status).toBe("waiting")
    expect(waiting.status === "waiting" && waiting.reason).toBe("applying")
    expect(waiting.attempt).toBe(3)
    expect(targetFor(waiting)).toEqual({ kind: "tor-reject" })

    const applied = transition(waiting, { type: "proxy.applied", attempt: waiting.attempt })
    expect(applied.status).toBe("applied")
    expect(targetFor(applied)).toEqual({ kind: "tor", host: torEndpoint.host, port: torEndpoint.port })
    expect(publicState(applied)).toEqual({
      status: "applied",
      host: torEndpoint.host,
      port: torEndpoint.port,
      exitIp: "198.51.100.7",
      phase: "ready",
    })
    expect(credentialsFor(applied, torEndpoint.host, torEndpoint.port)).toBeUndefined()

    const failedApply = transition(waiting, { type: "proxy.failed", attempt: waiting.attempt, error: "boom" })
    expect(failedApply.status).toBe("failed")
    expect(failedApply.status === "failed" && failedApply.code).toBe("apply-failed")
    expect(targetFor(failedApply)).toEqual({ kind: "tor-reject" })

    const rotated = transition(applied, {
      type: "observed",
      seq: 4,
      observation: { kind: "tor", phase: "ready", exitIp: "198.51.100.8", endpoint: { ...torEndpoint, port: 43126 } },
    })
    expect(rotated.status).toBe("waiting")
    expect(rotated.status === "waiting" && rotated.reason).toBe("applying")
    expect(rotated.attempt).toBe(4)

    const restored = transition(applied, { type: "observed", seq: 5, observation: { kind: "direct" } })
    expect(restored.status).toBe("no-proxy")
    expect(targetFor(restored)).toEqual({ kind: "prior", config: prior })
  })

  test("fails closed when Tor is ready without a bridge endpoint", () => {
    const noEndpoint = transition(initialState(prior), {
      type: "observed",
      seq: 1,
      observation: { kind: "tor", phase: "ready", exitIp: "198.51.100.7" },
    })
    expect(noEndpoint.status).toBe("failed")
    expect(noEndpoint.status === "failed" && noEndpoint.code).toBe("descriptor-failed")
    expect(targetFor(noEndpoint)).toEqual({ kind: "tor-reject" })
  })

  test("waits with fail-closed reject proxy while WARP starts, rotates, or fails", () => {
    const states = [
      { phase: "starting", step: "starting wireproxy", reason: "server-starting" },
      { phase: "rotating", step: "registering wgcf device", reason: "server-rotating" },
      { phase: "failed", step: "trace", error: "warp=off", reason: "server-failed" },
    ] as const

    let seq = 0
    let state = initialState(prior)
    for (const entry of states) {
      seq += 1
      state = transition(state, {
        type: "observed",
        seq,
        observation: { kind: "warp", phase: entry.phase, step: entry.step, error: "error" in entry ? entry.error : undefined },
      })
      expect(state.status).toBe("waiting")
      expect(state.status === "waiting" && state.reason).toBe(entry.reason)
      expect(targetFor(state)).toEqual({ kind: "reject" })
    }
    expect(publicState(state)).toEqual({
      status: "waiting",
      reason: "server-failed",
      step: "trace",
      error: "warp=off",
      exitIp: undefined,
    })
  })

  test("applies only after the desktop proxy reports success and carries credentials privately", () => {
    const waiting = replay(
      [
        { type: "observed", seq: 1, observation: { kind: "warp", phase: "ready", exitIp: "203.0.113.5", endpoint } },
        { type: "observed", seq: 2, observation: { kind: "warp", phase: "ready", exitIp: "203.0.113.5", endpoint } },
      ],
      initialState(prior),
    )
    expect(waiting.status).toBe("waiting")
    expect(waiting.attempt).toBe(1)
    expect(targetFor(waiting)).toEqual({ kind: "reject" })
    expect(credentialsFor(waiting, endpoint.host, endpoint.port)).toBeUndefined()

    const applied = transition(waiting, { type: "proxy.applied", attempt: waiting.attempt })
    expect(applied.status).toBe("applied")
    expect(targetFor(applied)).toEqual({ kind: "warp", host: endpoint.host, port: endpoint.port })
    expect(credentialsFor(applied, endpoint.host, endpoint.port)).toEqual(endpoint)
    expect(credentialsFor(applied, "127.0.0.1", 1)).toBeUndefined()
    expect(loginCredentials(applied, { isProxy: true, host: endpoint.host, port: endpoint.port })).toEqual(endpoint)
    expect(loginCredentials(applied, { isProxy: false, host: endpoint.host, port: endpoint.port })).toBeUndefined()
    expect(loginCredentials(applied, { isProxy: true, host: "example.com", port: 443 })).toBeUndefined()
    expect(publicState(applied)).toEqual({
      status: "applied",
      host: endpoint.host,
      port: endpoint.port,
      exitIp: "203.0.113.5",
      phase: "ready",
    })
    expect("password" in publicState(applied)).toBe(false)
  })

  test("ignores stale observations and stale apply results", () => {
    const waiting = replay([
      { type: "observed", seq: 2, observation: { kind: "warp", phase: "ready", endpoint } },
    ])
    expect(waiting.attempt).toBe(1)

    const staleObservation = transition(waiting, {
      type: "observed",
      seq: 2,
      observation: { kind: "direct" },
    })
    expect(staleObservation).toBe(waiting)

    const staleApplied = transition(waiting, { type: "proxy.applied", attempt: 99 })
    expect(staleApplied).toBe(waiting)

    const staleFailed = transition(waiting, { type: "proxy.failed", attempt: 0, error: "old" })
    expect(staleFailed).toBe(waiting)

    const newerWaiting = transition(waiting, {
      type: "observed",
      seq: 3,
      observation: { kind: "warp", phase: "ready", endpoint: { ...endpoint, port: 43124 } },
    })
    expect(newerWaiting.attempt).toBe(2)
    const ignoredFirst = transition(newerWaiting, { type: "proxy.applied", attempt: 1 })
    expect(ignoredFirst).toBe(newerWaiting)
  })

  test("fails closed when applying the proxy fails and only retries on an explicit retry or new endpoint", () => {
    const waiting = replay([
      { type: "observed", seq: 1, observation: { kind: "warp", phase: "active", endpoint } },
    ])
    const failed = transition(waiting, { type: "proxy.failed", attempt: waiting.attempt, error: "setProxy failed" })
    expect(failed.status).toBe("failed")
    expect(failed.status === "failed" && failed.code).toBe("apply-failed")
    expect(targetFor(failed)).toEqual({ kind: "reject" })
    expect(publicState(failed)).toEqual({
      status: "failed",
      code: "apply-failed",
      error: "setProxy failed",
      step: undefined,
      exitIp: undefined,
    })

    const sameEndpoint = transition(failed, {
      type: "observed",
      seq: 2,
      observation: { kind: "warp", phase: "ready", endpoint },
    })
    expect(sameEndpoint.status).toBe("failed")

    const retry = transition(failed, { type: "retry" })
    expect(retry.status).toBe("waiting")
    const reapplied = replay(
      [
        { type: "observed", seq: 3, observation: { kind: "warp", phase: "ready", endpoint } },
        { type: "proxy.applied", attempt: retry.attempt + 1 },
      ],
      retry,
    )
    expect(reapplied.status).toBe("applied")
  })

  test("reports descriptor failures and sidecar loss, and recovers when the sidecar returns", () => {
    const applied = replay([
      { type: "observed", seq: 1, observation: { kind: "warp", phase: "ready", exitIp: "203.0.113.5", endpoint } },
      { type: "proxy.applied", attempt: 1 },
    ])
    const crashed = transition(applied, {
      type: "observed",
      seq: 2,
      observation: { kind: "unavailable", error: "connect ECONNREFUSED" },
    })
    expect(crashed.status).toBe("failed")
    expect(crashed.status === "failed" && crashed.code).toBe("sidecar-down")
    expect(targetFor(crashed)).toEqual({ kind: "reject" })

    const stillDown = transition(crashed, {
      type: "observed",
      seq: 3,
      observation: { kind: "unavailable", error: "connect ECONNREFUSED" },
    })
    expect(stillDown.status).toBe("failed")
    expect(stillDown.attempt).toBe(crashed.attempt)

    const recovered = transition(stillDown, {
      type: "observed",
      seq: 4,
      observation: { kind: "warp", phase: "ready", endpoint },
    })
    expect(recovered.status).toBe("waiting")
    expect(recovered.status === "waiting" && recovered.reason).toBe("applying")

    const noEndpoint = replay([
      { type: "observed", seq: 5, observation: { kind: "warp", phase: "ready" } },
    ])
    expect(noEndpoint.status).toBe("failed")
    expect(noEndpoint.status === "failed" && noEndpoint.code).toBe("descriptor-failed")
  })

  test("stays no-proxy while the sidecar is unavailable before WARP was ever selected", () => {
    const state = replay([
      { type: "observed", seq: 1, observation: { kind: "unavailable" } },
    ])
    expect(state.status).toBe("no-proxy")
    expect(targetFor(state)).toEqual({ kind: "prior", config: prior })
  })
})
