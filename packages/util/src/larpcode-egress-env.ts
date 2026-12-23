// Proxy environment isolation for app-scoped tunnel processes.
//
// The user's proxy environment is for Direct requests and dependency downloads
// only. Tunnel sidecars (`usque`, `wgcf`, `wireproxy`, `tor`) run inside the
// tunnel route and must not inherit it: Go's net/http otherwise sends
// Cloudflare registration through an ambient or stale HTTP proxy, which can
// answer the HTTPS request with plain HTTP ("http: server gave HTTP response to
// HTTPS client"). Strip every proxy/NO_PROXY spelling, case-insensitively for
// Windows environments.

const PROXY_ENV_KEYS = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"])

/** Copy an environment without HTTP(S)/ALL/NO proxy variables. */
export function withoutProxyEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || PROXY_ENV_KEYS.has(key.toUpperCase())) continue
    result[key] = value
  }
  return result
}
