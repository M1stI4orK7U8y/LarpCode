import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { classifyProviderFailure } from "@opencode/ai/route"

// Always-on, redacted diagnostics for HTTP 429 responses. Free-pool refusals
// are hard to distinguish from request-shape or TLS-triggered errors, so the
// evidence lands in larpcode-diag.log even when LARPCODE_DIAG is unset. Never
// include the prompt, attachments, query string, or request body here.

export type Http429Transport = "native" | "curl-impersonate" | "custom" | "unknown"

export interface Http429DiagnosticInput {
  readonly url: string
  readonly headers: Readonly<Record<string, string | undefined>> | { get(name: string): string | null }
  readonly body?: string | undefined
  readonly model?: string | undefined
  readonly transport?: Http429Transport | string | undefined
}

const TRANSPORTS = new Set<Http429Transport>(["native", "curl-impersonate", "custom", "unknown"])

function headerValue(
  headers: Http429DiagnosticInput["headers"] | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined
  if ("get" in headers && typeof headers.get === "function") {
    const value = headers.get(name)
    return value ?? undefined
  }
  const record = headers as Readonly<Record<string, string | undefined>>
  const direct = record[name] ?? record[name.toLowerCase()]
  if (direct !== undefined) return direct
  const key = Object.keys(record).find((item) => item.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : record[key]
}

function token(value: string | undefined): string {
  const trimmed = value?.trim()
  if (!trimmed) return "-"
  return trimmed.replace(/\s+/g, "_").slice(0, 200)
}

function transportValue(value: string | undefined): string {
  const normalized = value?.trim().toLowerCase()
  if (normalized && TRANSPORTS.has(normalized as Http429Transport)) return normalized
  return "unknown"
}

export function classifyHttp429Body(body: string | undefined): string {
  const text = body ?? ""
  if (/FreeUsageLimit|free[-_\s]?usage[-_\s]?limit/i.test(text)) return "free-usage-limit"
  if (/GoUsageLimit|go[-_\s]?usage[-_\s]?limit/i.test(text)) return "go-usage-limit"
  if (/BudgetLimit|budget[-_\s]?limit/i.test(text)) return "budget-limit"
  const reason = classifyProviderFailure({
    message: "Provider request failed with HTTP 429",
    status: 429,
    rawBody: body,
  })
  if (reason._tag === "QuotaExceeded") return "quota-exceeded"
  if (reason._tag === "RateLimit") return "rate-limit"
  return reason._tag
    .replace(/Error$/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
}

export function formatHttp429Diagnostic(input: Http429DiagnosticInput): string {
  let host = "-"
  let path = "-"
  try {
    const parsed = new URL(input.url)
    host = parsed.hostname.toLowerCase()
    path = parsed.pathname
  } catch {
    /* keep placeholders */
  }
  const requestID = headerValue(input.headers, "x-request-id")
  const retryAfter = headerValue(input.headers, "retry-after")
  const bodyBytes = Buffer.byteLength(input.body ?? "", "utf8")
  const server = headerValue(input.headers, "server")
  const cfRay = headerValue(input.headers, "cf-ray")
  return [
    "[provider] http=429",
    `host=${token(host)}`,
    `path=${token(path)}`,
    `request_id=${token(requestID)}`,
    `retry_after=${token(retryAfter)}`,
    `body_bytes=${bodyBytes}`,
    `model=${token(input.model)}`,
    `classification=${classifyHttp429Body(input.body)}`,
    `transport=${transportValue(input.transport)}`,
    `server=${token(server)}`,
    `cf_ray=${token(cfRay)}`,
  ].join(" ")
}

export function diagLogPath(): string {
  const data = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(data, "opencode", "log", "larpcode-diag.log")
}

export function recordHttp429(input: Http429DiagnosticInput): string {
  const line = formatHttp429Diagnostic(input)
  try {
    const file = diagLogPath()
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { encoding: "utf8" })
  } catch {
    /* diagnostics must never break the request */
  }
  return line
}
