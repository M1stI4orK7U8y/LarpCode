export * as EgressProxyMachine from "./egress-proxy-machine"

import type {
  EgressProxyFailureCode,
  EgressProxyPublic,
  EgressProxyWaitingReason,
} from "../../shared/egress-proxy"

export type ProxyConfig = {
  readonly mode?: "direct" | "auto_detect" | "pac_script" | "fixed_servers" | "system"
  readonly pacScript?: string
  readonly proxyRules?: string
  readonly proxyBypassRules?: string
}

export type WarpEndpoint = {
  readonly host: string
  readonly port: number
  readonly username: string
  readonly password: string
}

export type TorEndpoint = {
  readonly host: string
  readonly port: number
}

export type Observation =
  | { readonly kind: "direct" }
  | { readonly kind: "unavailable"; readonly error?: string }
  | {
      readonly kind: "warp"
      readonly phase: "starting" | "rotating" | "failed" | "ready" | "active"
      readonly step?: string
      readonly error?: string
      readonly exitIp?: string
      readonly endpoint?: WarpEndpoint
    }
  | {
      readonly kind: "tor"
      readonly phase: "starting" | "rotating" | "failed" | "ready" | "active"
      readonly step?: string
      readonly error?: string
      readonly exitIp?: string
      readonly endpoint?: TorEndpoint
    }

export type Event =
  | { readonly type: "observed"; readonly seq: number; readonly observation: Observation }
  | { readonly type: "proxy.applied"; readonly attempt: number }
  | { readonly type: "proxy.failed"; readonly attempt: number; readonly error: string }
  | { readonly type: "retry" }

type PendingProxy =
  | { readonly kind: "warp"; readonly endpoint: WarpEndpoint }
  | { readonly kind: "tor"; readonly endpoint: TorEndpoint }

type StateBase = {
  readonly seq: number
  readonly attempt: number
  readonly prior: ProxyConfig
  readonly mode?: "warp" | "tor"
}

export type State =
  | (StateBase & { readonly status: "no-proxy" })
  | (StateBase & {
      readonly status: "waiting"
      readonly reason: EgressProxyWaitingReason
      readonly step?: string
      readonly error?: string
      readonly exitIp?: string
      readonly phase?: "ready" | "active"
      readonly pending?: PendingProxy
    })
  | (StateBase & {
      readonly status: "applied"
      readonly kind: "warp"
      readonly host: string
      readonly port: number
      readonly username: string
      readonly password: string
      readonly exitIp?: string
      readonly phase: "ready" | "active"
    })
  | (StateBase & {
      readonly status: "applied"
      readonly kind: "tor"
      readonly host: string
      readonly port: number
      readonly exitIp?: string
      readonly phase: "ready" | "active"
    })
  | (StateBase & {
      readonly status: "failed"
      readonly code: EgressProxyFailureCode
      readonly error?: string
      readonly step?: string
      readonly exitIp?: string
      readonly target?: {
        readonly kind: "warp" | "tor"
        readonly host: string
        readonly port: number
      }
    })

export type ProxyTarget =
  | { readonly kind: "prior"; readonly config: ProxyConfig }
  | { readonly kind: "reject" }
  | { readonly kind: "tor-reject" }
  | { readonly kind: "warp"; readonly host: string; readonly port: number }
  | { readonly kind: "tor"; readonly host: string; readonly port: number }

export function initialState(prior: ProxyConfig): State {
  return { status: "no-proxy", seq: 0, attempt: 0, prior }
}

function sameWarpEndpoint(left: WarpEndpoint | undefined, right: WarpEndpoint | undefined) {
  return (
    left !== undefined &&
    right !== undefined &&
    left.host === right.host &&
    left.port === right.port &&
    left.username === right.username &&
    left.password === right.password
  )
}

function sameTorEndpoint(left: TorEndpoint | undefined, right: TorEndpoint | undefined) {
  return left !== undefined && right !== undefined && left.host === right.host && left.port === right.port
}

function observedDirect(state: State, seq: number, prior: ProxyConfig): State {
  return { status: "no-proxy", seq: Math.max(state.seq, seq), attempt: state.attempt, prior }
}

function observedUnavailable(state: State, seq: number, error: string | undefined): State {
  if (state.status === "no-proxy") return { ...state, seq: Math.max(state.seq, seq) }
  return {
    status: "failed",
    seq: Math.max(state.seq, seq),
    attempt: state.status === "failed" && state.code === "sidecar-down" ? state.attempt : state.attempt + 1,
    prior: state.prior,
    mode: state.mode,
    code: "sidecar-down",
    error: error ?? (state.status === "waiting" || state.status === "failed" ? state.error : undefined),
  }
}

function observedWarp(
  state: State,
  seq: number,
  observation: Extract<Observation, { kind: "warp" }>,
): State {
  const nextSeq = Math.max(state.seq, seq)
  if (observation.phase === "starting" || observation.phase === "rotating" || observation.phase === "failed") {
    const reason: EgressProxyWaitingReason =
      observation.phase === "starting"
        ? "server-starting"
        : observation.phase === "rotating"
          ? "server-rotating"
          : "server-failed"
    const attempt =
      state.status === "waiting" &&
      !state.pending &&
      state.reason === reason &&
      state.mode === "warp"
        ? state.attempt
        : state.attempt + 1
    return {
      status: "waiting",
      seq: nextSeq,
      attempt,
      prior: state.prior,
      mode: "warp",
      reason,
      step: observation.step,
      error: observation.error,
      exitIp: observation.exitIp,
    }
  }

  const phase = observation.phase
  if (!observation.endpoint) {
    return {
      status: "failed",
      seq: nextSeq,
      attempt: state.attempt + 1,
      prior: state.prior,
      mode: "warp",
      code: "descriptor-failed",
      error: observation.error,
      step: observation.step,
      exitIp: observation.exitIp,
    }
  }

  const endpoint = observation.endpoint
  if (state.status === "applied" && state.kind === "warp" && sameWarpEndpoint(state, endpoint)) {
    return { ...state, seq: nextSeq, exitIp: observation.exitIp, phase }
  }

  if (
    state.status === "waiting" &&
    state.reason === "applying" &&
    state.pending?.kind === "warp" &&
    sameWarpEndpoint(state.pending.endpoint, endpoint)
  ) {
    return { ...state, seq: nextSeq, step: observation.step, error: observation.error, exitIp: observation.exitIp, phase }
  }

  if (
    state.status === "failed" &&
    state.code === "apply-failed" &&
    state.target?.kind === "warp" &&
    state.target.host === endpoint.host &&
    state.target.port === endpoint.port
  ) {
    return { ...state, seq: nextSeq, exitIp: observation.exitIp, step: observation.step }
  }

  return {
    status: "waiting",
    seq: nextSeq,
    attempt: state.attempt + 1,
    prior: state.prior,
    mode: "warp",
    reason: "applying",
    step: observation.step,
    error: observation.error,
    exitIp: observation.exitIp,
    phase,
    pending: { kind: "warp", endpoint },
  }
}

function observedTor(state: State, seq: number, observation: Extract<Observation, { kind: "tor" }>): State {
  const nextSeq = Math.max(state.seq, seq)
  if (observation.phase === "starting" || observation.phase === "rotating" || observation.phase === "failed") {
    const reason: EgressProxyWaitingReason =
      observation.phase === "starting"
        ? "server-starting"
        : observation.phase === "rotating"
          ? "server-rotating"
          : "server-failed"
    const attempt =
      state.status === "waiting" &&
      !state.pending &&
      state.reason === reason &&
      state.mode === "tor"
        ? state.attempt
        : state.attempt + 1
    return {
      status: "waiting",
      seq: nextSeq,
      attempt,
      prior: state.prior,
      mode: "tor",
      reason,
      step: observation.step,
      error: observation.error,
      exitIp: observation.exitIp,
    }
  }

  const phase = observation.phase
  if (!observation.endpoint) {
    return {
      status: "failed",
      seq: nextSeq,
      attempt: state.attempt + 1,
      prior: state.prior,
      mode: "tor",
      code: "descriptor-failed",
      error: observation.error,
      step: observation.step,
      exitIp: observation.exitIp,
    }
  }

  const endpoint = observation.endpoint
  if (state.status === "applied" && state.kind === "tor" && sameTorEndpoint(state, endpoint)) {
    return { ...state, seq: nextSeq, exitIp: observation.exitIp, phase }
  }

  if (
    state.status === "waiting" &&
    state.reason === "applying" &&
    state.pending?.kind === "tor" &&
    sameTorEndpoint(state.pending.endpoint, endpoint)
  ) {
    return { ...state, seq: nextSeq, step: observation.step, error: observation.error, exitIp: observation.exitIp, phase }
  }

  if (
    state.status === "failed" &&
    state.code === "apply-failed" &&
    state.target?.kind === "tor" &&
    state.target.host === endpoint.host &&
    state.target.port === endpoint.port
  ) {
    return { ...state, seq: nextSeq, exitIp: observation.exitIp, step: observation.step }
  }

  return {
    status: "waiting",
    seq: nextSeq,
    attempt: state.attempt + 1,
    prior: state.prior,
    mode: "tor",
    reason: "applying",
    step: observation.step,
    error: observation.error,
    exitIp: observation.exitIp,
    phase,
    pending: { kind: "tor", endpoint },
  }
}

export function transition(state: State, event: Event): State {
  if (event.type === "retry") {
    if (state.status !== "failed") return state
    return {
      status: "waiting",
      seq: state.seq,
      attempt: state.attempt + 1,
      prior: state.prior,
      mode: state.mode,
      reason: "server-starting",
      exitIp: state.exitIp,
    }
  }

  if (event.type === "observed") {
    if (event.seq <= state.seq) return state
    const observation = event.observation
    if (observation.kind === "direct") {
      return observedDirect(state, event.seq, state.prior)
    }
    if (observation.kind === "tor") {
      return observedTor(state, event.seq, observation)
    }
    if (observation.kind === "unavailable") return observedUnavailable(state, event.seq, observation.error)
    return observedWarp(state, event.seq, observation)
  }

  if (event.type === "proxy.applied") {
    if (state.status !== "waiting" || state.reason !== "applying" || !state.pending) return state
    if (event.attempt !== state.attempt) return state
    if (state.pending.kind === "warp") {
      const endpoint = state.pending.endpoint
      return {
        status: "applied",
        seq: state.seq,
        attempt: state.attempt,
        prior: state.prior,
        mode: "warp",
        kind: "warp",
        host: endpoint.host,
        port: endpoint.port,
        username: endpoint.username,
        password: endpoint.password,
        exitIp: state.exitIp,
        phase: state.phase ?? "ready",
      }
    }
    const endpoint = state.pending.endpoint
    return {
      status: "applied",
      seq: state.seq,
      attempt: state.attempt,
      prior: state.prior,
      mode: "tor",
      kind: "tor",
      host: endpoint.host,
      port: endpoint.port,
      exitIp: state.exitIp,
      phase: state.phase ?? "ready",
    }
  }

  if (event.type === "proxy.failed") {
    if (state.status !== "waiting" || state.reason !== "applying" || !state.pending) return state
    if (event.attempt !== state.attempt) return state
    const endpoint = state.pending.endpoint
    return {
      status: "failed",
      seq: state.seq,
      attempt: state.attempt,
      prior: state.prior,
      mode: state.mode,
      code: "apply-failed",
      error: event.error,
      exitIp: state.exitIp,
      step: state.step,
      target: { kind: state.pending.kind, host: endpoint.host, port: endpoint.port },
    }
  }

  return state
}

/** What the Electron session proxy should point at for this state. */
export function targetFor(state: State): ProxyTarget {
  if (state.status === "no-proxy") return { kind: "prior", config: state.prior }
  if (state.status === "applied") {
    if (state.kind === "warp") return { kind: "warp", host: state.host, port: state.port }
    return { kind: "tor", host: state.host, port: state.port }
  }
  if (state.mode === "tor") return { kind: "tor-reject" }
  return { kind: "reject" }
}

/** Credentials for the proxy login prompt, only for the listener currently applied. */
export function credentialsFor(state: State, host: string, port: number): WarpEndpoint | undefined {
  if (state.status !== "applied" || state.kind !== "warp") return undefined
  if (state.host !== host || state.port !== port) return undefined
  return { host: state.host, port: state.port, username: state.username, password: state.password }
}

/** Answers Electron's app `login` event only for our applied loopback proxy listener. */
export function loginCredentials(
  state: State,
  auth: { readonly isProxy: boolean; readonly host: string; readonly port: number },
): WarpEndpoint | undefined {
  if (!auth.isProxy) return undefined
  return credentialsFor(state, auth.host, auth.port)
}

export function publicState(state: State): EgressProxyPublic {
  if (state.status === "no-proxy") return { status: "no-proxy" }
  if (state.status === "applied") {
    return {
      status: "applied",
      host: state.host,
      port: state.port,
      exitIp: state.exitIp,
      phase: state.phase,
    }
  }
  if (state.status === "waiting") {
    return {
      status: "waiting",
      reason: state.reason,
      step: state.step,
      error: state.error,
      exitIp: state.exitIp,
    }
  }
  return {
    status: "failed",
    code: state.code,
    error: state.error,
    step: state.step,
    exitIp: state.exitIp,
  }
}
