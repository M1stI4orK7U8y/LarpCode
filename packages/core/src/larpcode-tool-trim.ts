// Tool-list trim retry for opencode.ai's free tier.
//
// opencode.ai sometimes refuses a request only because of the tool list the
// client sent, and words the refusal like a usage limit (HTTP 429). The
// accepted list is not published, so when a request with tools is refused we
// retry once with only the standard coding tools (plus any tool the request
// explicitly forces or allowlists), remember the trimmed list so the next
// request goes straight there, and forget it if the trimmed request is refused
// too.

import { createHash } from "node:crypto"

// Tool names OpenCode's own client sends, which the free tier accepts together.
export const CORE_TOOLS = new Set([
  "bash",
  "shell",
  "read",
  "edit",
  "write",
  "glob",
  "grep",
  "list",
  "patch",
  "apply_patch",
  "multiedit",
  "webfetch",
  "websearch",
  "codesearch",
  "task",
  "todowrite",
  "todoread",
  "skill",
  "question",
  "lsp",
  "batch",
  "invalid",
])

const REMEMBER_MS = 6 * 60 * 60 * 1000
const MAX_LEARNED = 200
const learned = new Map<string, number>()

/** Test seam: clear learned trim decisions. */
export function resetToolTrim(): void {
  learned.clear()
}

type ChatBody = Record<string, unknown> & { tools?: unknown[] }

function nameOf(tool: unknown): string {
  if (!tool || typeof tool !== "object") return ""
  const record = tool as { function?: { name?: unknown }; name?: unknown }
  return String(record.function?.name ?? record.name ?? "")
}

function keyOf(providerID: string, tools: unknown[]): string {
  const names = tools.map(nameOf).sort().join("|")
  return `${providerID}:${createHash("sha1").update(names).digest("hex")}`
}

/**
 * The request body with only the standard tools (plus any tool explicitly
 * forced or allowlisted by tool_choice/function_call), and the names that were
 * left out; undefined when there is nothing to trim.
 */
export function coreOnly(body: unknown): { chat: ChatBody; dropped: string[] } | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined
  const chat = body as ChatBody
  const tools: unknown[] = Array.isArray(chat.tools) ? chat.tools : []
  if (tools.length === 0) return undefined
  const required = new Set<string>()
  const choice = chat.tool_choice as
    | { function?: { name?: unknown }; name?: unknown; type?: unknown; allowed_tools?: { tools?: unknown }; tools?: unknown }
    | undefined
  const forcedName = choice?.function?.name ?? choice?.name
  if (typeof forcedName === "string" && forcedName) required.add(forcedName)
  const legacyCall = chat.function_call as { name?: unknown } | undefined
  if (typeof legacyCall?.name === "string" && legacyCall.name) required.add(legacyCall.name)
  if (choice?.type === "allowed_tools") {
    const allowed = choice.allowed_tools?.tools ?? choice.tools
    if (Array.isArray(allowed)) {
      for (const tool of allowed) {
        const name = nameOf(tool)
        if (name) required.add(name)
      }
    }
  }
  const keep = tools.filter((tool) => {
    const name = nameOf(tool)
    return CORE_TOOLS.has(name) || required.has(name)
  })
  if (keep.length === 0 || keep.length === tools.length) return undefined
  const kept = new Set(keep.map(nameOf))
  // Never silently downgrade a forced tool or allowed_tools constraint when a
  // required tool could not be kept.
  for (const name of required) if (!kept.has(name)) return undefined
  return {
    chat: { ...chat, tools: keep },
    dropped: tools.map(nameOf).filter((name) => !kept.has(name)),
  }
}

export function learnTrim(providerID: string, body: unknown): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) return
  const tools = (body as ChatBody).tools
  if (!Array.isArray(tools) || tools.length === 0) return
  learned.set(keyOf(providerID, tools), Date.now())
  if (learned.size > MAX_LEARNED) {
    const now = Date.now()
    for (const [key, at] of learned) {
      if (now - at > REMEMBER_MS || learned.size > MAX_LEARNED) learned.delete(key)
    }
  }
}

export function knownTrim(providerID: string, body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false
  const tools = (body as ChatBody).tools
  if (!Array.isArray(tools) || tools.length === 0) return false
  const key = keyOf(providerID, tools)
  const at = learned.get(key)
  if (!at) return false
  if (Date.now() - at > REMEMBER_MS) {
    learned.delete(key)
    return false
  }
  return true
}

export function forgetTrim(providerID: string, body: unknown): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) return
  const tools = (body as ChatBody).tools
  if (Array.isArray(tools) && tools.length > 0) learned.delete(keyOf(providerID, tools))
}
