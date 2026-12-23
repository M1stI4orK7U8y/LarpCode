// Renderer-safe projection of the desktop main egress proxy state. Credentials and
// captured proxy configs never cross this boundary.

export type EgressProxyWaitingReason =
  | "server-starting"
  | "server-rotating"
  | "server-failed"
  | "sidecar-down"
  | "applying"

export type EgressProxyFailureCode = "apply-failed" | "descriptor-failed" | "sidecar-down"

export type EgressProxyPublic =
  | { readonly status: "no-proxy" }
  | {
      readonly status: "waiting"
      readonly reason: EgressProxyWaitingReason
      readonly step?: string
      readonly error?: string
      readonly exitIp?: string
    }
  | {
      readonly status: "applied"
      readonly host: string
      readonly port: number
      readonly exitIp?: string
      readonly phase?: "ready" | "active"
    }
  | {
      readonly status: "failed"
      readonly code: EgressProxyFailureCode
      readonly error?: string
      readonly step?: string
      readonly exitIp?: string
    }

export const EGRESS_PROXY_CHANNEL = "larpcode:egress-proxy"
export const EGRESS_PROXY_STATUS_CHANNEL = "larpcode:egress-proxy-status"
export const EGRESS_PROXY_RETRY_CHANNEL = "larpcode:egress-proxy-retry"
