import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { classifyProviderFailure } from "@opencode/ai/route"

// Always-on, redacted diagnostics for HTTP 413 responses. A 413 is rare and
// the evidence matters, so it bypasses LARPCODE_DIAG. Never include the
// request prompt, attachments, or request body here.

export interface Http413DiagnosticInput {
  readonly url: string
  readonly headers: Readonly<Record<string, string | undefined>> | { get(name: string): string | null }
  readonly body?: string | undefined
  readonly model?: string | undefined
}

function headerValue(
  headers: Http413DiagnosticInput["headers"] | undefined,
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

function classification(body: string | undefined): string {
  const reason = classifyProviderFailure({ message: "Provider request failed with HTTP 413", status: 413, rawBody: body })
  if (reason._tag === "InvalidRequest") return reason.classification ?? "payload-too-large"
  return "payload-too-large"
}

export function formatHttp413Diagnostic(input: Http413DiagnosticInput): string {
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
  const contentLength = headerValue(input.headers, "content-length") ?? String(input.body?.length ?? 0)
  const bodyBytes = Buffer.byteLength(input.body ?? "", "utf8")
  const server = headerValue(input.headers, "server")
  const cfRay = headerValue(input.headers, "cf-ray")
  return [
    "[provider] http=413",
    `host=${token(host)}`,
    `path=${token(path)}`,
    `request_id=${token(requestID)}`,
    `content_length=${token(contentLength)}`,
    `body_bytes=${bodyBytes}`,
    `model=${token(input.model)}`,
    `classification=${classification(input.body)}`,
    `server=${token(server)}`,
    `cf_ray=${token(cfRay)}`,
  ].join(" ")
}

export function diagLogPath(): string {
  const data = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(data, "opencode", "log", "larpcode-diag.log")
}

export function recordHttp413(input: Http413DiagnosticInput): string {
  const line = formatHttp413Diagnostic(input)
  try {
    const file = diagLogPath()
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { encoding: "utf8" })
  } catch {
    /* diagnostics must never break the request */
  }
  return line
}
