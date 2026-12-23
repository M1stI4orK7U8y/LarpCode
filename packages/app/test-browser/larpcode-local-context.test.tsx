import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { createRequire } from "node:module"
import { createComponent, render } from "solid-js/web"
import { LARPCODE_COPY } from "@/larpcode-copy"

// Compile the real Auto JB components with Solid's Babel preset so their JSX reacts inside happy-dom.
const require = createRequire(import.meta.url)
const solid = createRequire(require.resolve("vite-plugin-solid"))
const { transformSync } = solid("@babel/core")

Bun.plugin.clearAll()
Bun.plugin({
  name: "larpcode-local-context-solid",
  setup(build) {
    build.onLoad(
      {
        filter:
          /[\\/](?:larpcode-abliterated-toggle|settings[\\/]general[\\/]larpcode-auto-jb|providers[\\/]models[\\/]selection)\.tsx$/,
      },
      async (args) => ({
        contents: transformSync(await Bun.file(args.path).text(), {
          filename: args.path,
          presets: [solid.resolve("babel-preset-solid"), solid.resolve("@babel/preset-typescript")],
        }).code,
        loader: "js",
      }),
    )
  },
})

// Re-add the repository's hyperscript JSX runtime for any other TSX modules loaded by the components.
const hyperscript = new Bun.Transpiler({
  loader: "tsx",
  trimUnusedImports: true,
  tsconfig: { compilerOptions: { jsx: "react-jsx", jsxImportSource: "solid-js/h" } },
})
Bun.plugin({
  name: "larpcode-local-context-hyperscript-fallback",
  setup(build) {
    build.onLoad({ filter: /\.[jt]sx$/ }, async (args) => ({
      contents:
        `import { jsx as jsx_w77yafs4, jsxs as jsxs_eh6c78nj, Fragment as Fragment_8vg9x3sq } from "solid-js/h/jsx-runtime"\n` +
        hyperscript.transformSync(await Bun.file(args.path).text()),
      loader: "js",
    }))
  },
})

type FakeServer = { http: { url: string; password?: string } }

let servers: FakeServer[] = []
let opened: string[] = []
const originalFetch = globalThis.fetch
const copy = LARPCODE_COPY as Record<string, string>

const t = (key: string, params?: Record<string, string>) => {
  const template = copy[key] ?? key
  return params ? template.replace(/\{\{(\w+)\}\}/g, (match, name) => params[name] ?? match) : template
}

mock.module("@/runtime/i18n/language", () => ({
  useLanguage: () => ({ t, locale: () => "en" }),
}))

mock.module("@/runtime/server/registry", () => ({
  ServerConnection: { http: (conn: FakeServer) => conn.http },
  useServers: () => ({
    get list() {
      return servers
    },
  }),
}))

mock.module("@opencode/ui/context/dialog", () => ({
  DialogProvider: (props: { children?: unknown }) => props.children,
  useDialog: () => ({ active: false, show: () => {}, close: () => {} }),
  useDialogLayer: () => ({}),
}))

function mockElement(tag: string, attrs: Record<string, string> = {}) {
  return (props: { children?: unknown }) => {
    const element = document.createElement(tag)
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value)
    const append = (child: unknown): void => {
      if (child == null || typeof child === "boolean") return
      if (typeof child === "function") return append((child as () => unknown)())
      if (Array.isArray(child)) {
        child.forEach(append)
        return
      }
      if (child instanceof Node) {
        element.appendChild(child)
        return
      }
      element.appendChild(document.createTextNode(String(child)))
    }
    append(props.children)
    return element
  }
}

const text = mockElement("span")

mock.module("@opencode/ui/dialog", () => ({
  Dialog: mockElement("div", { "data-testid": "auto-jb-dialog" }),
  DialogBody: mockElement("div"),
  DialogFooter: mockElement("div"),
  DialogHeader: mockElement("div"),
  DialogTitle: text,
  DialogTitleGroup: text,
}))

const { LarpcodeAbliteratedToggle, AutoJbEditor } = await import("@/larpcode-abliterated-toggle")
const { SettingsAutoJb } = await import("@/settings/general/larpcode-auto-jb")

const payload = {
  ok: true,
  enabled: false,
  custom: false,
  selection: "auto",
  profiles: [],
  content: "",
  max: 1_000_000,
  maxName: 80,
  catalog: {
    url: "https://example.test/auto-jb/catalog.json",
    ttlHours: 6,
    localDir: "/tmp/auto-jb",
    remoteCount: 0,
    localCount: 0,
    localErrors: [],
  },
}

beforeEach(() => {
  servers = [{ http: { url: "http://127.0.0.1:4096", password: "secret" } }]
  opened = []
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  document.body.innerHTML = ""
})

function mount(renderTree: () => unknown) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => renderTree() as never, host)
  return {
    host,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

const settle = async () => {
  for (let index = 0; index < 10; index++) await Promise.resolve()
}

describe("Auto JB components without a LocalProvider", () => {
  test("renders the composer toggle without throwing", async () => {
    const view = mount(() => createComponent(LarpcodeAbliteratedToggle, {}))
    try {
      await settle()
      expect(view.host.querySelector('[data-slot="larpcode-abliterated-toggle"]')).toBeTruthy()
    } finally {
      view.dispose()
    }
  })

  test("renders Settings Auto JB without throwing", async () => {
    const view = mount(() => createComponent(SettingsAutoJb, {}))
    try {
      await settle()
      expect(view.host.querySelector('[data-component="settings-list"]')).toBeTruthy()
    } finally {
      view.dispose()
    }
  })

  test("renders the Auto JB editor without throwing", async () => {
    const view = mount(() =>
      createComponent(AutoJbEditor, {
        url: "http://127.0.0.1:4096",
        headers: { authorization: "Basic token" },
        onSaved: () => {},
      }),
    )
    try {
      await settle()
      expect(view.host.querySelector('[data-testid="auto-jb-dialog"]')).toBeTruthy()
    } finally {
      view.dispose()
    }
  })
})
