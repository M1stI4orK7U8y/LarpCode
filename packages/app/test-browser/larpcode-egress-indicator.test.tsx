import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { createRequire } from "node:module"
import { createComponent, render } from "solid-js/web"
import type { PublicEgressState } from "@opencode/util/larpcode-egress-state"
import { LARPCODE_COPY } from "@/larpcode-copy"

// Bun's shared test preload uses the hyperscript runtime, which cannot update reactive JSX. Compile the indicator
// with the same Solid Babel preset as Vite, replacing the preload for this isolated test file.
const require = createRequire(import.meta.url)
const solid = createRequire(require.resolve("vite-plugin-solid"))
const { transformSync } = solid("@babel/core")

Bun.plugin.clearAll()
Bun.plugin({
  name: "larpcode-egress-indicator-solid",
  setup(build) {
    build.onLoad({ filter: /[\\/]larpcode-egress-indicator\.tsx$/ }, async (args) => ({
      contents: transformSync(await Bun.file(args.path).text(), {
        filename: args.path,
        presets: [solid.resolve("babel-preset-solid"), solid.resolve("@babel/preset-typescript")],
      }).code,
      loader: "js",
    }))
  },
})

type FakeServer = { http: { url: string; password?: string } }

type EgressListener = { type: string; handler: (event: { data: { state?: unknown } }) => void }

type Request = { url: string; init?: RequestInit }

let servers: FakeServer[] = []
let listeners: EgressListener[] = []
let opened: Array<string | undefined> = []
let requests: Request[] = []
let respond: (request: Request) => Promise<Response> = async () => json({ ok: true, state: directState })

const directState: PublicEgressState = { mode: "direct", phase: "off" }
const originalFetch = globalThis.fetch
const copy = LARPCODE_COPY as Record<string, string>

const json = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response

// Mirrors the app runtime's interpolation of `{{name}}` placeholders against the real English copy.
const t = (key: string, params?: Record<string, string>) => {
  const template = copy[key] ?? key
  return params ? template.replace(/\{\{(\w+)\}\}/g, (match, name) => params[name] ?? match) : template
}

mock.module("@/runtime/i18n/language", () => ({
  useLanguage: () => ({ t }),
}))

mock.module("@/runtime/server/registry", () => ({
  ServerConnection: { http: (conn: FakeServer) => conn.http },
  useServers: () => ({
    get list() {
      return servers
    },
  }),
}))

mock.module("@/runtime/server/runtime", () => ({
  useServerCtx: () => () =>
    servers.length
      ? {
          sdk: {
            event: {
              on: (type: string, handler: EgressListener["handler"]) => {
                const entry = { type, handler }
                listeners.push(entry)
                return () => {
                  const index = listeners.indexOf(entry)
                  if (index !== -1) listeners.splice(index, 1)
                }
              },
            },
          },
        }
      : undefined,
}))

mock.module("@/settings/command", () => ({
  useSettingsDialog: (defaultValue?: string) => () => {
    opened.push(defaultValue)
  },
}))

const { LarpcodeEgressIndicator } = await import("@/larpcode-egress-indicator")

beforeEach(() => {
  servers = [{ http: { url: "http://127.0.0.1:4096", password: "secret" } }]
  listeners = []
  opened = []
  requests = []
  respond = async () => json({ ok: true, state: directState })
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const request = { url: String(input), init }
    requests.push(request)
    return respond(request)
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

function mount() {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => createComponent(LarpcodeEgressIndicator, {}), host)
  const button = () => host.querySelector<HTMLButtonElement>(".larpcode-egress-indicator")!
  return {
    host,
    button,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

const settle = async () => {
  for (let index = 0; index < 10; index++) await Promise.resolve()
}

const viewOf = (button: HTMLButtonElement) => ({
  state: button.dataset.state,
  tone: button.dataset.tone,
  label: button.getAttribute("aria-label"),
  text: button.querySelector(".larpcode-egress-indicator-label")?.textContent,
  title: button.getAttribute("title"),
  action: button.dataset.action,
})

describe("titlebar egress indicator", () => {
  test("shows loading until the server answers, then opens Network settings on click", async () => {
    const pending = Promise.withResolvers<Response>()
    respond = () => pending.promise
    const view = mount()

    try {
      expect(viewOf(view.button())).toEqual({
        state: "loading",
        tone: "neutral",
        label: "Checking network…",
        text: "Checking network…",
        title: "Network settings",
        action: "titlebar-network",
      })
      expect(requests).toHaveLength(1)
      expect(requests[0]!.url).toBe("http://127.0.0.1:4096/_larpcode/egress")
      expect(requests[0]!.init?.headers).toEqual({ authorization: `Basic ${btoa("opencode:secret")}` })

      pending.resolve(json({ ok: true, state: directState }))
      await settle()
      expect(view.button().dataset.state).toBe("direct")
      expect(view.button().dataset.tone).toBe("neutral")
      expect(view.button().getAttribute("aria-label")).toBe("Direct")

      view.button().click()
      expect(opened).toEqual(["network"])
    } finally {
      view.dispose()
    }
  })

  test("shows unavailable without a server and never fetches", async () => {
    servers = []
    const view = mount()

    try {
      await settle()
      expect(viewOf(view.button())).toEqual({
        state: "unavailable",
        tone: "warning",
        label: "Network unavailable",
        text: "Network unavailable",
        title: "Network settings",
        action: "titlebar-network",
      })
      expect(requests).toEqual([])
      expect(listeners).toEqual([])

      view.button().click()
      expect(opened).toEqual(["network"])
    } finally {
      view.dispose()
    }
  })

  test.each<[string, () => Promise<Response>]>([
    ["server error", async () => json({}, 503)],
    ["rejected fetch", async () => Promise.reject(new Error("offline"))],
    ["not ok body", async () => json({ ok: false, state: directState })],
    ["invalid state", async () => json({ ok: true, state: { mode: "vpn", phase: "ready" } })],
  ])("shows unavailable on %s", async (_name, response) => {
    respond = response
    const view = mount()

    try {
      await settle()
      expect(view.button().dataset.state).toBe("unavailable")
      expect(view.button().dataset.tone).toBe("warning")
      expect(view.button().getAttribute("aria-label")).toBe("Network unavailable")
    } finally {
      view.dispose()
    }
  })

  test.each<{
    name: string
    state: PublicEgressState
    label: string
    tone: string
    dataState: string
  }>([
    {
      name: "Direct",
      state: { mode: "direct", phase: "off" },
      label: "Direct",
      tone: "neutral",
      dataState: "direct",
    },
    {
      name: "WARP starting",
      state: { mode: "warp", phase: "starting" },
      label: "WARP starting…",
      tone: "warning",
      dataState: "warp-starting",
    },
    {
      name: "WARP rotating",
      state: { mode: "warp", phase: "rotating", exitIp: "203.0.113.5" },
      label: "WARP starting…",
      tone: "warning",
      dataState: "warp-starting",
    },
    {
      name: "WARP ready",
      state: { mode: "warp", phase: "ready", exitIp: "203.0.113.5" },
      label: "WARP ready · 203.0.113.5",
      tone: "accent",
      dataState: "warp-ready",
    },
    {
      name: "WARP active",
      state: { mode: "warp", phase: "active", exitIp: "203.0.113.5" },
      label: "WARP active · 203.0.113.5",
      tone: "accent",
      dataState: "warp-active",
    },
    {
      name: "WARP failed",
      state: { mode: "warp", phase: "failed", error: "blocked" },
      label: "WARP failed",
      tone: "danger",
      dataState: "warp-failed",
    },
    {
      name: "WARP off",
      state: { mode: "warp", phase: "off" },
      label: "WARP failed",
      tone: "danger",
      dataState: "warp-failed",
    },
    {
      name: "Tor starting",
      state: { mode: "tor", phase: "starting" },
      label: "Tor starting…",
      tone: "warning",
      dataState: "tor-starting",
    },
    {
      name: "Tor ready",
      state: { mode: "tor", phase: "ready", exitIp: "198.51.100.9" },
      label: "Tor ready · 198.51.100.9",
      tone: "accent",
      dataState: "tor-ready",
    },
    {
      name: "Tor active",
      state: { mode: "tor", phase: "active", exitIp: "198.51.100.9" },
      label: "Tor active · 198.51.100.9",
      tone: "accent",
      dataState: "tor-active",
    },
    {
      name: "Tor failed",
      state: { mode: "tor", phase: "failed", error: "bootstrap" },
      label: "Tor failed",
      tone: "danger",
      dataState: "tor-failed",
    },
  ])("renders $name with its verified state and tone", async ({ state, label, tone, dataState }) => {
    respond = async () => json({ ok: true, state })
    const view = mount()

    try {
      await settle()
      expect(viewOf(view.button())).toEqual({
        state: dataState,
        tone,
        label,
        text: label,
        title: "Network settings",
        action: "titlebar-network",
      })
    } finally {
      view.dispose()
    }
  })

  test("falls back to an em dash when a tunnel has no verified exit IP yet", async () => {
    respond = async () => json({ ok: true, state: { mode: "warp", phase: "ready" } })
    const view = mount()

    try {
      await settle()
      expect(view.button().dataset.state).toBe("warp-ready")
      expect(view.button().getAttribute("aria-label")).toBe("WARP ready · —")
    } finally {
      view.dispose()
    }
  })

  test("follows server egress events and ignores malformed ones", async () => {
    const view = mount()

    try {
      await settle()
      expect(view.button().dataset.state).toBe("direct")
      expect(listeners.map((entry) => entry.type)).toEqual(["larpcode.egress.updated"])

      const listener = listeners[0]!.handler
      listener({ data: { state: { mode: "tor", phase: "active", exitIp: "198.51.100.9" } } })
      await settle()
      expect(view.button().dataset.state).toBe("tor-active")
      expect(view.button().dataset.tone).toBe("accent")
      expect(view.button().getAttribute("aria-label")).toBe("Tor active · 198.51.100.9")

      listener({ data: { state: { mode: "tor" } } })
      await settle()
      expect(view.button().dataset.state).toBe("tor-active")
    } finally {
      view.dispose()
      expect(listeners).toEqual([])
    }
  })
})
