export * as LarpcodeImpersonateFetch from "./larpcode-impersonate-fetch.js"

// LarpCode TLS-fingerprint impersonation for opencode.ai.
//
// The sidecar is compiled with Bun, whose native fetch rides BoringSSL with
// a fixed ClientHello. That gives every LarpCode install the SAME JA3/JA4
// fingerprint on the wire, and Cloudflare's Bot Management (which fronts
// opencode.ai) correlates that fingerprint across IP changes — the Reset
// pill can rotate nonces, UA strings, client labels, Tor exit IPs, and WARP
// registrations all it wants, but Cloudflare still buckets every request
// into the same "free-tier abuse" quota because the ClientHello is
// unchanged. Empirically verified 2026-11-09 with Earlier builds: two brand-
// new Tor exits (185.129.61.5, 185.220.101.31) both returned QuotaExceeded
// in <700ms, fresh sessionID / client label / project / UA on every pill.
//
// Fix: shell every opencode.ai request out to the bundled curl-impersonate
// binary (lexiforest/curl-impersonate v2.3.2, bundled under
// deps/impersonate by installer/desktop packages and standalone CLI builds). That binary emits a real Chrome /
// Firefox / Safari / Edge ClientHello with the right cipher order, extension
// ordering, ALPN set, GREASE values, and HTTP/2 SETTINGS frame — Cloudflare
// cannot distinguish it from an actual browser. We pick a different
// impersonation profile per sidecar boot (bound to the rotated fingerprint
// nonce) so sequential pills look like different browsers coming from
// different Tor exits.
//
// Egress IP is chosen by the shared egress router. WARP and Tor pass the
// tunnel proxy explicitly with curl's -x flag; Direct resolves the user's own
// HTTP proxy from the environment (reference own_proxy semantics) or goes
// direct. The spawned curl always runs with proxy env vars removed so it
// cannot second-guess the router's decision (or use unsupported socks/https
// env proxies or NO_PROXY rules that differ from the router).

import { spawn } from "node:child_process"
import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname as pathDirname, join as pathJoin } from "node:path"
import { resolveDependency } from "./larpcode-dependencies.js"


function currentDiagPath(): string {
  const data = process.env.XDG_DATA_HOME || pathJoin(homedir(), ".local", "share")
  return pathJoin(data, "opencode", "log", "larpcode-diag.log")
}
function diag(line: string): void {
  try {
    const file = currentDiagPath()
    mkdirSync(pathDirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { encoding: "utf8" })
  } catch {
    /* ignore */
  }
}

function classifyHttp429(text: string): string {
  if (/FreeUsageLimit|free[-_\s]?usage[-_\s]?limit/i.test(text)) return "free-usage-limit"
  if (/GoUsageLimit|go[-_\s]?usage[-_\s]?limit/i.test(text)) return "go-usage-limit"
  if (/BudgetLimit|budget[-_\s]?limit/i.test(text)) return "budget-limit"
  if (
    /insufficient[-_\s]?(?:quota|balance)|quota[-_\s]?exceeded|budget exceeded|usage limit|limit exhausted|plan does not yet include/i.test(
      text,
    )
  )
    return "quota-exceeded"
  if (/rate[-_\s]?limit|too[_\s]?many[_\s]?requests/i.test(text)) return "rate-limit"
  return "unknown"
}

function headerToken(value: string | null | undefined): string {
  const trimmed = value?.trim()
  if (!trimmed) return "-"
  return trimmed.replace(/\s+/g, "_").slice(0, 200)
}

// Resolve through the shared dependency resolver so routing, the dependency
// report, and the subprocess transport agree on one lookup order:
// env override -> bundled deps/impersonate -> managed user data -> PATH.
// Disabled values ("" / "0" / "none") and explicit missing paths fail closed
// here: no other candidate is considered. Resolution stays uncached so tests
// and live environment changes are observed immediately; only the diagnostic
// line is deduplicated until the resolved state changes.
let _lastImpersonateLog: string | undefined

function logImpersonateResolution(line: string, signature: string): void {
  if (_lastImpersonateLog === signature) return
  _lastImpersonateLog = signature
  diag(line)
}

function resolveImpersonateBin(): string | null {
  const resolved = resolveDependency("impersonate")
  if ("reason" in resolved) {
    if (resolved.reason === "disabled") {
      logImpersonateResolution(
        `[impersonate] disabled by LARPCODE_CURL_IMPERSONATE — no fallback to another binary`,
        `disabled:${resolved.envValue ?? ""}`,
      )
      return null
    }
    if (resolved.reason === "invalid-env") {
      logImpersonateResolution(
        `[impersonate] LARPCODE_CURL_IMPERSONATE points to a missing binary at ${resolved.envValue ?? ""} — fails closed (no fallback)`,
        `invalid-env:${resolved.envValue ?? ""}`,
      )
      return null
    }
    logImpersonateResolution(
      `[impersonate] binary NOT found — no bundled, managed, or PATH candidate (impersonation unavailable)`,
      "missing",
    )
    return null
  }
  const via = resolved.source === "env" ? "LARPCODE_CURL_IMPERSONATE" : resolved.source
  logImpersonateResolution(
    `[impersonate] binary resolved from ${via} at ${resolved.path}`,
    `${resolved.source}:${resolved.path}`,
  )
  return resolved.path
}

// Browser profiles curl-impersonate v2.3.2 supports. Kept to a moderate pool
// of common desktop fingerprints — Chrome and Firefox dominate real traffic,
// Safari and Edge round it out. Each sidecar boot picks one deterministically
// from the fingerprint nonce so (a) the chosen profile is stable through one
// sidecar lifetime (no mid-session JA3 flip) and (b) different pills land
// on different browsers.
const PROFILE_POOL = [
  "chrome131",
  "chrome136",
  "chrome133a",
  "firefox133",
  "firefox135",
  "safari180",
  "edge101",
] as const
type Profile = (typeof PROFILE_POOL)[number]

function pickProfile(seed: string): Profile {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0
  return PROFILE_POOL[Math.abs(h) % PROFILE_POOL.length]
}

// Load the active fingerprint's nonce — the ua-spoof side of the house keeps
// nonce + ua + clientLabel in larpcode-fingerprint.json, we use the nonce
// as our profile-selection seed so the TLS layer rotates together with the
// application-level identity.
function activeNonce(): string {
  try {
    const data = process.env.XDG_DATA_HOME || pathJoin(homedir(), ".local", "share")
    const fp = pathJoin(data, "opencode", "larpcode-fingerprint.json")
    const raw = require("node:fs").readFileSync(fp, "utf8") as string
    const parsed = JSON.parse(raw) as { nonce?: string }
    if (typeof parsed.nonce === "string" && parsed.nonce.length >= 16) return parsed.nonce
  } catch {
    /* fall through */
  }
  // Fallback: boot timestamp as a weak seed.
  return String(Date.now())
}

let _activeProfile: Profile | null = null
function currentProfile(): Profile {
  if (!_activeProfile) {
    _activeProfile = pickProfile(activeNonce())
    diag(`[impersonate] profile selected: ${_activeProfile}`)
  }
  return _activeProfile
}

// v11: bearer token derived from the fingerprint nonce. The bearer rewrite was
// reverted: opencode.ai validates the literal "public" value, so a generated
// wrk_* token is rejected as invalid credentials. Kept as a comment only.
function isOpencodeHost(hostname: string | undefined): boolean {
  if (!hostname) return false
  const h = hostname.toLowerCase()
  return h === "opencode.ai" || h.endsWith(".opencode.ai")
}

// Convert a Headers / plain-object / entries-iterable into a flat
// [key, value] list. We avoid Headers#entries() iteration semantics bugs by
// doing the normalisation ourselves — some runtimes drop duplicate keys.
function toHeaderPairs(h: unknown): [string, string][] {
  if (!h) return []
  if (h instanceof Headers) {
    const out: [string, string][] = []
    h.forEach((v, k) => out.push([k, v]))
    return out
  }
  if (Array.isArray(h)) return h.map(([k, v]) => [String(k), String(v)])
  return Object.entries(h as Record<string, string>).map(([k, v]) => [k, String(v)])
}

// Read a body (ReadableStream | Buffer | string | undefined) into a Buffer
// we can hand to curl via stdin. Streams are fully consumed first.
async function bodyToBuffer(body: unknown): Promise<Buffer | null> {
  if (body == null) return null
  if (typeof body === "string") return Buffer.from(body, "utf8")
  if (body instanceof Uint8Array) return Buffer.from(body)
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (body instanceof Buffer) return body
  // Blob / FormData / URLSearchParams / ReadableStream — route through the
  // Response constructor to get a uniform arrayBuffer().
  try {
    const ab = await new Response(body as ConstructorParameters<typeof Response>[0]).arrayBuffer()
    return Buffer.from(ab)
  } catch (e) {
    diag(`[impersonate] body coercion failed: ${(e as Error).message}`)
    return null
  }
}

// Parse the response-head section of curl -i output (status line + headers
// up to the blank line that terminates the origin response). Returns the
// headers + the byte offset where the body starts, so the caller can split a
// buffered prefix from the rest of the stream without re-scanning. Returns
// null if the head isn't complete yet — caller should keep reading.
type ResponseHead = { status: number; statusText: string; headers: [string, string][]; bodyOffset: number }

// curl -i prints the proxy's CONNECT acknowledgement before the real
// response when -x is in play and --suppress-connect-headers is unavailable.
// That block is `HTTP/1.1 200 Connection established` with its own blank
// line. Parsing it as the response is what made every proxied 429 look like
// a 200: the SDK saw status 200, no content-type, and a body whose first
// bytes were the real `HTTP/1.1 429` status line plus the JSON error. The
// SSE decoder found no `data:` frames and reported "stream ended without
// finish_reason" instead of the provider's actual quota error.
//
// Skip 1xx blocks and proxy CONNECT blocks, then parse the first final
// response block. bodyOffset points just past that block's terminator.
export function parseResponseHead(out: Buffer, proxy = false): ResponseHead | null {
  let offset = 0
  while (offset < out.length) {
    let split = out.indexOf("\r\n\r\n", offset)
    let sepLen = 4
    if (split < 0) {
      split = out.indexOf("\n\n", offset)
      sepLen = 2
    }
    if (split < 0) return null
    const headPart = out.subarray(offset, split).toString("utf8")
    const lines = headPart.split(/\r?\n/)
    // The final response in this block is its LAST status line — curl may
    // emit an informational response immediately before the real one.
    let statusLineIdx = -1
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/^HTTP\/[\d.]+\s+\d{3}/.test(lines[i])) {
        statusLineIdx = i
        break
      }
    }
    if (statusLineIdx < 0) return null
    const statusLine = lines[statusLineIdx]
    const match = /^HTTP\/[\d.]+\s+(\d{3})(?:\s+(.*))?$/.exec(statusLine)
    if (!match) return null
    const status = parseInt(match[1], 10)
    const statusText = (match[2] ?? "").trim()
    const hasContentType = lines.some((line) => /^content-type\s*:/i.test(line))
    // Some proxies answer CONNECT with a bare `HTTP/1.1 200 OK` (Cloudflare
    // WARP does). When a proxy is in use and this block has no content-type
    // and is immediately followed by another status line, it is the tunnel
    // acknowledgement, not the origin response.
    const followedByStatus = /^HTTP\//.test(out.subarray(split + sepLen, split + sepLen + 5).toString("ascii"))
    if (
      (status >= 100 && status < 200) ||
      /connection established/i.test(statusText) ||
      (proxy && status >= 200 && status < 300 && !hasContentType && followedByStatus)
    ) {
      offset = split + sepLen
      continue
    }
    const headers: [string, string][] = []
    for (let i = statusLineIdx + 1; i < lines.length; i++) {
      const line = lines[i]
      if (!line) continue
      const colon = line.indexOf(":")
      if (colon <= 0) continue
      const k = line.slice(0, colon).trim()
      const v = line.slice(colon + 1).trim()
      // Drop hop-by-hop + encoding-sensitive headers curl may have decoded.
      // With --compressed, curl decodes gzip/br/zstd on its side and emits
      // plain text to stdout, so keeping Content-Encoding here would make
      // the AI SDK try to decode again and corrupt the body. Content-Length
      // on the wire describes the ENCODED body length (pre-decompression);
      // once curl decompresses, the actual byte count the SDK will read
      // from the stream differs, so leaving the original header makes the
      // SDK truncate early or hang waiting for bytes that will never come.
      const kl = k.toLowerCase()
      if (kl === "content-encoding" || kl === "transfer-encoding" || kl === "content-length" || kl === "connection")
        continue
      headers.push([k, v])
    }
    return { status, statusText, headers, bodyOffset: split + sepLen }
  }
  return null
}


async function impersonateFetchViaSubprocess(
  bin: string,
  url: string,
  method: string,
  headerPairs: [string, string][],
  body: Buffer | null,
  timeoutMs = 0,
  proxyOption?: string | null,
): Promise<Response> {
  const profile = currentProfile()
  // --compressed: curl-impersonate advertises Chrome's Accept-Encoding
  // (gzip, deflate, br, zstd) in the ClientHello because real Chrome does.
  // Without --compressed, opencode.ai's br/gzip response body reaches us
  // raw and we pass raw compressed bytes back to the AI SDK's SSE parser,
  // which sees "stream ended without finish reason" because the parser
  // can't make sense of compressed bytes. With --compressed, curl decodes
  // on the client side and stdout is plain-text SSE events the SDK can
  // parse end-to-end. We also strip Content-Encoding on the way back out
  // (parseHttpResponse drops it) so the SDK doesn't try to decode again.
  // --no-buffer: curl flushes each stream chunk as it arrives instead of
  // waiting for its 16 KB buffer to fill. Without this, opencode.ai's
  // streaming inference chunks arrive at the SDK in one big blob after
  // the stream completes — functional but defeats token-at-a-time UI.
  const args: string[] = [
    "--impersonate",
    profile,
    "-s",
    "-i",
    // With -x, curl prints the proxy's `HTTP/1.1 200 Connection established`
    // block before the TLS response. Without this flag the parser used to
    // take that block as the response, so a real 429 reached the AI SDK as
    // status 200 + a JSON body it could not decode as SSE.
    "--suppress-connect-headers",
    "--compressed",
    "--no-buffer",
    "-X",
    method,
  ]
  // A remote endpoint can accept a connection and then sit on it. A
  // bounded total time turns that into a retry/error instead of a spinner
  // that never resolves. Primary opencode.ai requests keep no cap.
  if (timeoutMs > 0) args.push("--max-time", String(Math.ceil(timeoutMs / 1000)))

  // The egress router decides the proxy: a URL routes explicitly, `null`
  // disables proxies, `undefined` uses the user's own HTTP proxy or direct.
  const proxyPlan = impersonateProxyArgs(url, proxyOption)
  const proxy = proxyPlan.proxy
  args.push(...proxyPlan.args)

  // Drop Accept-Encoding so curl can pick its own browser-matching value.
  // Content-Length is recomputed by curl from the stdin body length; passing
  // the caller's value here mismatches when the body is a stream-read Buffer.
  const dropped = new Set(["accept-encoding", "content-length", "host"])
  // v12: bearer rewrite was reverted — opencode.ai validates the literal
  // string "public" and rejects randomized wrk_* tokens as "invalid
  // credentials". The FreeUsageLimit bucket must be keyed by something OTHER
  // than the bearer value. Keep the request-header logging so the real
  // identifier can be spotted on the wire.
  const isInferenceReq = /\/inference\//.test(url)
  const sentHeaders: string[] = []
  for (const [k, v] of headerPairs) {
    if (dropped.has(k.toLowerCase())) continue
    args.push("-H", `${k}: ${v}`)
    // Collect for diag — strip the bearer VALUE so the log doesn't leak the
    // token, keep header shape visible. Also log cookie sizes without values.
    if (k.toLowerCase() === "authorization") {
      sentHeaders.push(`${k}: ${v.replace(/Bearer\s+\S+/i, "Bearer <" + (v.slice(7, 12) || "?") + "...>")}`)
    } else if (k.toLowerCase() === "cookie" || k.toLowerCase() === "set-cookie") {
      sentHeaders.push(`${k}: <${v.length}B: ${v.slice(0, 80)}...>`)
    } else {
      sentHeaders.push(`${k}: ${v.slice(0, 200)}`)
    }
  }
  if (isInferenceReq) {
    diag(
      `[impersonate] req-headers profile=${profile} ${method} ${url.slice(0, 120)}: ${sentHeaders.join(" | ").slice(0, 2000)}`,
    )
  }

  if (body && body.length > 0) {
    args.push("--data-binary", "@-")
  }
  args.push(url)

  return new Promise<Response>((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: cleanProxyEnv(),
    })
    const stderrChunks: Buffer[] = []
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk as Buffer))
    child.on("error", (e) => {
      diag(`[impersonate] spawn error: ${e.message}`)
      reject(e)
    })

    // Buffer stdout until we've seen the end of headers, then stream the
    // rest into the Response body. Streaming matters for /inference/*
    // SSE endpoints — the AI SDK renders tokens as they arrive. Without
    // streaming the user stares at a blank screen until the whole
    // completion lands.
    const headBuf: Buffer[] = []
    let headSeen = false
    let bodyController: ReadableStreamDefaultController<Uint8Array> | null = null
    let settled = false
    let totalBodyBytes = 0
    // Body sampler: capture up to 4KB of head + 4KB of tail for small
    // responses (<=16KB) so we can diag account-layer error envelopes that
    // return 200 + tiny SSE body. Added v10 to decode the 552B error pattern
    // seen on v8/v9 post-JA3 bypass.
    const SAMPLE_CAP = 4096
    const sampleHead: Buffer[] = []
    const sampleTail: Buffer[] = []
    let sampleHeadLen = 0
    let responseStatus = 0
    let responseContentType = ""
    // A 429 carries a small JSON body. Buffer it briefly so diagnostics can
    // identify the upstream error before the AI SDK sees the status.
    let errorBuffering = false
    let errorStatus = 0
    let errorHeaders: Headers | null = null
    let errorBytes = 0
    let errorStored = 0
    const errorChunks: Buffer[] = []
    const settleBufferedError = async (): Promise<Response> => {
      const text = Buffer.concat(errorChunks).toString("utf8")
      const headers = errorHeaders ?? new Headers({ "content-type": "application/json" })
      diag(
        `[impersonate] http=429 profile=${profile} bytes=${errorBytes} ` +
          `classification=${classifyHttp429(text)} ` +
          `cf_ray=${headerToken(headers.get("cf-ray"))} ` +
          `retry_after=${headerToken(headers.get("retry-after"))} ` +
          `request_id=${headerToken(headers.get("x-request-id"))} ` +
          `server=${headerToken(headers.get("server"))}`,
      )
      return new Response(text, { status: errorStatus, headers })
    }

    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      if (err) {
        diag(`[impersonate] stream error profile=${profile} url=${url.slice(0, 120)}: ${err.message}`)
        if (bodyController) {
          try {
            bodyController.error(err)
          } catch {
            /* ignore */
          }
        } else {
          reject(err)
        }
        return
      }
      if (bodyController) {
        try {
          bodyController.close()
        } catch {
          /* ignore */
        }
      }
    }

    const bodyStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        bodyController = ctrl
      },
      cancel(reason) {
        diag(`[impersonate] body stream cancelled: ${String(reason)}`)
        try {
          child.kill()
        } catch {
          /* ignore */
        }
      },
    })

    const emitBody = (chunk: Buffer) => {
      if (chunk.length === 0) return
      totalBodyBytes += chunk.length
      if (errorBuffering) {
        errorBytes += chunk.length
        if (errorStored < 64 * 1024) {
          const take = chunk.subarray(0, 64 * 1024 - errorStored)
          errorChunks.push(take)
          errorStored += take.length
        }
        return
      }
      // Sampler: fill head up to cap, then rotate tail ring.
      if (sampleHeadLen < SAMPLE_CAP) {
        const room = SAMPLE_CAP - sampleHeadLen
        const take = chunk.length <= room ? chunk : chunk.subarray(0, room)
        sampleHead.push(take)
        sampleHeadLen += take.length
        if (chunk.length > room) {
          sampleTail.push(chunk.subarray(room))
        }
      } else {
        sampleTail.push(chunk)
      }
      // Trim tail ring to SAMPLE_CAP bytes (keep only the last 4KB).
      let tailBytes = 0
      for (const b of sampleTail) tailBytes += b.length
      while (tailBytes > SAMPLE_CAP && sampleTail.length > 1) {
        tailBytes -= sampleTail[0].length
        sampleTail.shift()
      }
      if (bodyController) {
        try {
          bodyController.enqueue(new Uint8Array(chunk))
        } catch {
          /* consumer gone */
        }
      }
    }

    child.stdout.on("data", (chunk: Buffer) => {
      if (headSeen) {
        emitBody(chunk)
        return
      }
      headBuf.push(chunk)
      const combined = Buffer.concat(headBuf)
      const parsed = parseResponseHead(combined, Boolean(proxy))
      if (!parsed) {
        // Head not complete yet — keep buffering. Guard against pathological
        // responses that never close the head section.
        if (combined.length > 1024 * 1024) {
          finish(new Error("curl-impersonate: response head exceeded 1 MiB without terminator"))
          try {
            child.kill()
          } catch {
            /* ignore */
          }
        }
        return
      }
      headSeen = true
      responseStatus = parsed.status
      const headers = new Headers()
      for (const [k, v] of parsed.headers) {
        try {
          headers.append(k, v)
        } catch {
          /* ignore invalid header char */
        }
        if (k.toLowerCase() === "content-type") responseContentType = v
      }
      diag(
        `[impersonate] profile=${profile} ${method} ${url.slice(0, 120)} -> ${parsed.status} ` +
          `(streaming, proxy=${proxy || "none"}, ct=${responseContentType || "n/a"})`,
      )
      if (parsed.status === 429) {
        // Hold the response until close so the error body can be logged once.
        errorBuffering = true
        errorStatus = parsed.status
        errorHeaders = headers
      } else {
        resolve(
          new Response(bodyStream, {
            status: parsed.status,
            statusText: parsed.statusText,
            headers,
          }),
        )
      }
      // Any body bytes already buffered past the head terminator get
      // flushed into the stream before we return control to the event loop.
      const tail = combined.subarray(parsed.bodyOffset)
      if (tail.length > 0) emitBody(tail)
    })

    child.on("close", (code) => {
      const errText = Buffer.concat(stderrChunks).toString("utf8").slice(0, 2048)
      if (!headSeen) {
        // Process exited without ever emitting a complete head — hand the
        // promise a failure so the AI SDK sees a proper error instead of
        // "stream ended without finish reason".
        const combined = Buffer.concat(headBuf)
        const msg =
          code === 0
            ? `curl-impersonate produced no parseable HTTP head (stdoutLen=${combined.length}, stderr=${errText.slice(0, 200)})`
            : `curl-impersonate exit ${code}: ${errText}`
        diag(`[impersonate] early-exit profile=${profile} url=${url.slice(0, 120)} code=${code} ${msg.slice(0, 300)}`)
        reject(new Error(msg))
        return
      }
      if (errorBuffering) {
        if (code !== 0) {
          diag(`[impersonate] 429 stream exit ${code} profile=${profile} url=${url.slice(0, 120)} bytes=${errorBytes}`)
        }
        void settleBufferedError()
          .then(resolve)
          .catch((e) => {
            diag(`[impersonate] 429 settle failed: ${(e as Error).message}`)
            resolve(new Response("response body could not be read", { status: 502 }))
          })
        return
      }
      if (code !== 0) {
        diag(
          `[impersonate] stream aborted profile=${profile} url=${url.slice(0, 120)} code=${code} bytes=${totalBodyBytes} stderr=${errText.slice(0, 200)}`,
        )
        finish(new Error(`curl-impersonate exit ${code}: ${errText}`))
        return
      }
      diag(
        `[impersonate] stream done profile=${profile} url=${url.slice(0, 120)} status=${responseStatus} bytes=${totalBodyBytes}`,
      )
      // Body sampler: for short responses (<= 16KB) or any response on the
      // inference endpoint, log the head and tail of the body so account-
      // layer errors masquerading as 200 are visible in diag. Replace raw
      // newlines with \n so the log stays one line per entry.
      const isInference = /\/inference\/|\/chat\/completions/.test(url)
      const shouldSample = totalBodyBytes <= 16 * 1024 || isInference
      if (shouldSample) {
        const headText = Buffer.concat(sampleHead, Math.min(sampleHeadLen, SAMPLE_CAP))
          .toString("utf8")
          .replace(/\r?\n/g, "\\n")
          .slice(0, 2000)
        const tailBuf = Buffer.concat(sampleTail)
        const tailText = tailBuf.length > 0 ? tailBuf.toString("utf8").replace(/\r?\n/g, "\\n").slice(-1000) : ""
        diag(
          `[impersonate] body-sample profile=${profile} status=${responseStatus} bytes=${totalBodyBytes} HEAD="${headText}"${tailText && tailText !== headText ? ` TAIL="${tailText}"` : ""}`,
        )
      }
      finish()
    })

    if (body && body.length > 0) {
      child.stdin.write(body)
    }
    child.stdin.end()
  })
}

export type ImpersonateOptions = {
  /** Explicit proxy URL, `null` to disable all proxies, `undefined` to use the user's own HTTP proxy (Direct). */
  readonly proxy?: string | null
}

// Reference net.rs own_proxy: env lookup order, trim/ignore empty values, add
// http:// when no scheme is present, accept only http:// proxies (socks5://
// and https:// are ignored), and ignore loopback endpoints on LarpCode's own
// historical proxy/gate ports.
const PROXY_ENV_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] as const
const APP_OWNED_PROXY_PORTS = new Set([18118, 18119, 18120, 19050, 40000, 40001])
const CHILD_PROXY_ENV_DROP = new Set<string>([...PROXY_ENV_KEYS, "NO_PROXY", "no_proxy"])

export function ownProxy(env: Record<string, string | undefined> = process.env): string | undefined {
  let raw: string | undefined
  for (const key of PROXY_ENV_KEYS) {
    const value = env[key]
    if (typeof value !== "string") continue
    const trimmed = value.trim()
    if (trimmed.length > 0) {
      raw = trimmed
      break
    }
  }
  if (!raw) return undefined
  const withScheme = raw.includes("://") ? raw : `http://${raw}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return undefined
  }
  if (url.protocol !== "http:") return undefined
  const host = url.hostname.toLowerCase()
  const local = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1"
  const port = url.port ? Number(url.port) : 80
  if (local && APP_OWNED_PROXY_PORTS.has(port)) return undefined
  return withScheme
}

/** Child env with every proxy/NO_PROXY spelling removed (reference run_clean plus NO_PROXY ownership). */
export function cleanProxyEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || CHILD_PROXY_ENV_DROP.has(key)) continue
    out[key] = value
  }
  return out
}

/** Proxy arguments for the curl-impersonate child. Direct (`undefined`) resolves ownProxy. */
export function impersonateProxyArgs(
  url: string,
  proxyOption: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): { args: string[]; proxy?: string } {
  const local = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/)/i.test(url)
  const proxy =
    proxyOption === null ? undefined : proxyOption === undefined ? ownProxy(env) : proxyOption.trim() || undefined
  if (!proxy || local) return { args: ["--noproxy", "*"], proxy: undefined }
  return { args: ["-x", proxy], proxy }
}

export function isOpencodeHostname(hostname: string | undefined): boolean {
  return isOpencodeHost(hostname)
}

export function impersonateAvailable(): boolean {
  return resolveImpersonateBin() !== null
}

export async function impersonateFetch(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  options: ImpersonateOptions = {},
): Promise<Response> {
  const bin = resolveImpersonateBin()
  if (!bin) throw new Error("curl-impersonate binary is unavailable")
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url
  const parsedUrl = new URL(url)
  if (!isOpencodeHost(parsedUrl.hostname)) throw new Error("impersonation is only used for opencode.ai hosts")
  const request = input instanceof Request ? input : undefined
  const method = (init?.method ?? request?.method ?? "GET").toUpperCase()
  const headerPairs = toHeaderPairs(init?.headers ?? request?.headers)
  const bodySource =
    init?.body ??
    (request && method !== "GET" && method !== "HEAD" ? await request.clone().arrayBuffer() : null)
  const bodyBuf = await bodyToBuffer(bodySource)
  return impersonateFetchViaSubprocess(bin, url, method, headerPairs, bodyBuf, 0, options.proxy)
}
