import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { createRequire } from "node:module"
import { createComponent, render } from "solid-js/web"

// Compile the real dialog and server scope with Solid's Babel preset so their JSX reacts inside happy-dom.
const require = createRequire(import.meta.url)
const solid = createRequire(require.resolve("vite-plugin-solid"))
const { transformSync } = solid("@babel/core")

Bun.plugin.clearAll()
Bun.plugin({
  name: "dialog-connect-provider-solid",
  setup(build) {
    build.onLoad(
      { filter: /[\\/](?:providers[\\/]connect[\\/]dialog|runtime[\\/]server[\\/]current|packages[\\/]ui[\\/]src[\\/]context[\\/]helper)\.tsx$/ },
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

// Re-add the repository's hyperscript JSX runtime for any other TSX modules loaded by the dialog tree.
const hyperscript = new Bun.Transpiler({
  loader: "tsx",
  trimUnusedImports: true,
  tsconfig: { compilerOptions: { jsx: "react-jsx", jsxImportSource: "solid-js/h" } },
})
Bun.plugin({
  name: "dialog-connect-provider-hyperscript-fallback",
  setup(build) {
    build.onLoad({ filter: /\.[jt]sx$/ }, async (args) => ({
      contents:
        `import { jsx as jsx_w77yafs4, jsxs as jsxs_eh6c78nj, Fragment as Fragment_8vg9x3sq } from "solid-js/h/jsx-runtime"\n` +
        hyperscript.transformSync(await Bun.file(args.path).text()),
      loader: "js",
    }))
  },
})

type FakeConnection = { key: string; current?: boolean }
type ServerContext = { ctx: { sdk: unknown; data: unknown } }

let live: Record<string, ServerContext> = {}
let servers: FakeConnection[] = []
let useServerHook: (() => { key: string; ctx: { sdk: unknown; data: unknown } }) | undefined
let controllerCalls = 0
let controllerServerKey: string | undefined

mock.module("@/runtime/server/runtime", () => ({
  useGlobal: () => ({
    serverCtx: (key: string) => live[key],
    serverSignedOut: () => undefined,
  }),
}))

mock.module("@/runtime/server/registry", () => ({
  ServerConnection: { key: (conn: FakeConnection) => conn.key },
  useServers: () => ({
    get list() {
      return servers
    },
    current: (conn: FakeConnection) => !!conn.current,
  }),
}))

mock.module("@/runtime/server/client", () => ({
  useServerSDK: () => {
    if (!useServerHook) throw new Error("Server context must be used within a context provider")
    return useServerHook().ctx.sdk
  },
}))

mock.module("@/providers/connect/controller", () => ({
  createProviderDialogController: () => {
    if (!useServerHook) throw new Error("Server context must be used within a context provider")
    controllerServerKey = useServerHook().key
    controllerCalls += 1
    return {
      view: () => ({
        frame: "picker",
        provider: undefined,
        title: "picker",
        canBack: false,
        completed: false,
        chatgptWelcome: false,
        preventBackdropDismiss: false,
      }),
      providerName: () => "",
      select: () => {},
      back: () => {},
    }
  },
  modelKey: () => "model",
}))

mock.module("@/runtime/i18n/language", () => ({
  useLanguage: () => ({ t: (key: string) => key }),
}))

mock.module("@/runtime/platform/platform", () => ({
  usePlatform: () => ({}),
}))

mock.module("@/providers/catalog/console", () => ({
  consoleProviderName: (name?: string) => name ?? "",
}))

mock.module("@/providers/catalog/integrations", () => ({
  useIntegrations: () => ({ list: () => [], ready: () => true }),
}))

mock.module("@/providers/models/provider-group", () => ({
  ProviderModelGroup: () => null,
  ProviderModelIcon: () => null,
}))

mock.module("@/runtime/persistence/base64", () => ({
  decode64: () => undefined,
}))

mock.module("@/runtime/persistence/storage", () => ({
  Persist: { global: () => ({}) },
  persisted: () => [
    { seen: false },
    () => {},
    undefined,
    { promise: Promise.resolve() },
  ],
}))

mock.module("@/runtime/persistence/schema", () => ({
  Persistence: { struct: () => ({}) },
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

mock.module("@/settings/list", () => ({
  SettingsList: mockElement("div"),
}))

mock.module("@/settings/providers/accounts", () => ({
  providerAccounts: () => [],
}))

mock.module("@/settings/providers/account-name", () => ({
  AccountNameInput: () => null,
}))

mock.module("@/providers/connect/dialog-machine", () => ({
  CONSOLE_INTEGRATION: "opencode",
}))

mock.module("@/providers/connect/machine", () => ({
  connectMethods: () => [],
  selectProviderConnectView: () => ({ status: "disposed" }),
}))

mock.module("@/providers/connect/console", () => ({
  ConsoleAuthorization: () => null,
}))

mock.module("@/providers/connect/chatgpt-welcome", () => ({
  DialogChatGPTPlanWelcome: () => null,
}))

mock.module("@/providers/connect/remote", () => ({
  authServerName: () => "server",
  RemoteAuthNotice: () => null,
}))

mock.module("@solidjs/router", () => ({
  useParams: () => ({}),
}))

mock.module("@opencode/ui/context/dialog", () => ({
  useDialog: () => ({ active: false, show: () => {}, close: () => {} }),
}))

mock.module("@opencode/ui/button", () => ({
  Button: mockElement("button"),
}))

mock.module("@opencode/ui/badge", () => ({
  Badge: text,
}))

mock.module("@opencode/ui/icon", () => ({
  Icon: () => null,
}))

mock.module("@opencode/ui/radio", () => ({
  RadioGroup: text,
  RadioItem: text,
}))

mock.module("@opencode/ui/checkbox", () => ({
  Checkbox: () => null,
}))

mock.module("@opencode/ui/loader", () => ({
  Loader: () => null,
}))

mock.module("@opencode/ui/text-field", () => ({
  TextField: () => null,
}))

mock.module("@opencode/ui/dialog", () => ({
  Dialog: mockElement("div", { "data-testid": "connect-dialog" }),
  DialogHeader: text,
  DialogBody: text,
  DialogTitle: text,
  DialogTitleGroup: text,
}))

mock.module("@opencode/ui/redirect-paste", () => ({
  RedirectPasteForm: () => null,
}))

mock.module("@opencode/ui/text-input", () => ({
  TextInput: (props: { placeholder?: string }) => {
    const input = document.createElement("input")
    input.placeholder = props.placeholder ?? ""
    return input
  },
}))

mock.module("@opencode/ui/icon-button", () => ({
  IconButton: () => null,
}))

mock.module("@opencode/ui/menu", () => ({
  Menu: text,
}))

const current = await import("@/runtime/server/current")
useServerHook = current.useServer
const { DialogConnectProvider } = await import("@/providers/connect/dialog")

beforeEach(() => {
  live = {}
  servers = []
  controllerCalls = 0
  controllerServerKey = undefined
})

afterEach(() => {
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

describe("DialogConnectProvider server scope", () => {
  test("binds to the current server when opened outside a ServerProvider", async () => {
    servers = [
      { key: "other" },
      { key: "sidecar", current: true },
    ]
    live = { sidecar: { ctx: { sdk: {}, data: {} } } }

    const view = mount(() => createComponent(DialogConnectProvider, { defaultLocation: true }))

    try {
      await settle()
      expect(view.host.querySelector('[data-testid="connect-dialog"]')).toBeTruthy()
      expect(controllerCalls).toBe(1)
      expect(controllerServerKey).toBe("sidecar")
    } finally {
      view.dispose()
    }
  })

  test("uses an ambient ServerProvider instead of picking a server", async () => {
    servers = [{ key: "sidecar", current: true }]
    live = {
      sidecar: { ctx: { sdk: {}, data: {} } },
      route: { ctx: { sdk: {}, data: {} } },
    }

    const view = mount(() =>
      createComponent(current.ServerProvider, {
        conn: { key: "route" },
        get children() {
          return createComponent(DialogConnectProvider, {})
        },
      }),
    )

    try {
      await settle()
      expect(view.host.querySelector('[data-testid="connect-dialog"]')).toBeTruthy()
      expect(controllerCalls).toBe(1)
      expect(controllerServerKey).toBe("route")
    } finally {
      view.dispose()
    }
  })
})
