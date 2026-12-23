import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { createRequire } from "node:module"
import { createComponent, render } from "solid-js/web"
import { LARPCODE_COPY } from "@/larpcode-copy"

// Compile the component with the same Solid Babel preset as Vite so reactive JSX updates work in happy-dom,
// while leaving the preload's hyperscript runtime active for the other TSX modules in the tree.
const require = createRequire(import.meta.url)
const solid = createRequire(require.resolve("vite-plugin-solid"))
const { transformSync } = solid("@babel/core")

Bun.plugin({
  name: "larpcode-console-account-solid",
  setup(build) {
    build.onLoad({ filter: /[\\/]larpcode-console-account\.tsx$/ }, async (args) => ({
      contents: transformSync(await Bun.file(args.path).text(), {
        filename: args.path,
        presets: [solid.resolve("babel-preset-solid"), solid.resolve("@babel/preset-typescript")],
      }).code,
      loader: "js",
    }))
  },
})

type FakeConnection = { key: string }
type FakeAccount = { type: "credential"; id: string; label: string }

let liveCtx: object | undefined
let integrations: Array<{ id: string; connections: FakeAccount[] }> = []
let integrationHookCalls = 0
let actionHookCalls = 0
let removed: unknown[] = []
let opened: Array<string | undefined> = []

const copy = LARPCODE_COPY as Record<string, string>
const t = (key: string, params?: Record<string, string>) => {
  const template = copy[key] ?? key
  return params ? template.replace(/\{\{(\w+)\}\}/g, (match, name) => params[name] ?? match) : template
}

mock.module("@/runtime/i18n/language", () => ({
  useLanguage: () => ({ t }),
}))

mock.module("@/settings/command", () => ({
  useSettingsDialog: (defaultValue?: string) => () => {
    opened.push(defaultValue)
  },
}))

mock.module("@/providers/connect/dialog-machine", () => ({
  CONSOLE_INTEGRATION: "opencode",
}))

mock.module("@/runtime/server/registry", () => ({
  ServerConnection: { key: (conn: FakeConnection) => conn.key },
}))

mock.module("@/runtime/server/runtime", () => ({
  useGlobal: () => ({
    serverCtx: (key: string) => (liveCtx ? { key, ...liveCtx } : undefined),
    serverSignedOut: () => undefined,
  }),
}))

mock.module("@/providers/catalog/integrations", () => ({
  useIntegrations: () => {
    integrationHookCalls += 1
    return { list: () => integrations }
  },
}))

mock.module("@/settings/providers/account-actions", () => ({
  useProviderAccountActions: () => {
    actionHookCalls += 1
    return {
      remove: (input: unknown) => {
        removed.push(input)
        return Promise.resolve()
      },
    }
  },
}))

const { LarpcodeConsoleAccount } = await import("@/larpcode-console-account")

beforeEach(() => {
  liveCtx = undefined
  integrations = []
  integrationHookCalls = 0
  actionHookCalls = 0
  removed = []
  opened = []
})

afterEach(() => {
  document.body.innerHTML = ""
})

function mount(props: { variant: "sidebar" | "about"; conn?: FakeConnection; collapsed?: boolean }) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => createComponent(LarpcodeConsoleAccount, props), host)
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

describe("LarpcodeConsoleAccount without a ServerProvider", () => {
  test("renders the sidebar signed-out row without calling server-bound hooks", () => {
    const view = mount({ variant: "sidebar" })
    try {
      const row = view.host.querySelector<HTMLElement>(".larpcode-sidebar-account")!
      expect(row).toBeTruthy()
      expect(row.dataset.signedIn).toBeUndefined()
      expect(row.textContent).toContain("Not signed in")
      expect(integrationHookCalls).toBe(0)
      expect(actionHookCalls).toBe(0)
      expect(row.querySelector('[aria-label="Sign out"]')).toBeNull()

      row.querySelector<HTMLButtonElement>('[data-action="sidebar-console-account"]')!.click()
      expect(opened).toEqual(["providers"])
    } finally {
      view.dispose()
    }
  })

  test("renders the collapsed sidebar row without labels or sign-out", () => {
    const view = mount({ variant: "sidebar", collapsed: true })
    try {
      const row = view.host.querySelector<HTMLElement>(".larpcode-sidebar-account")!
      expect(row.querySelector(".larpcode-sidebar-account-text")).toBeNull()
      expect(row.querySelector('[aria-label="Sign out"]')).toBeNull()
    } finally {
      view.dispose()
    }
  })

  test("renders the Settings About signed-out row without server-bound hooks", () => {
    const view = mount({ variant: "about" })
    try {
      const row = view.host.querySelector<HTMLElement>(".settings-about-console")!
      expect(row.textContent).toContain("Not signed in")
      expect(row.textContent).toContain("Open account settings")
      expect(row.querySelectorAll("button")).toHaveLength(1)
      expect(integrationHookCalls).toBe(0)
      expect(actionHookCalls).toBe(0)

      row.querySelector<HTMLButtonElement>("button")!.click()
      expect(opened).toEqual(["providers"])
    } finally {
      view.dispose()
    }
  })

  test("renders signed-in account state when a live server context exists", async () => {
    liveCtx = { connected: true }
    integrations = [
      {
        id: "opencode",
        connections: [{ type: "credential", id: "cred_1", label: "user@example.com" }],
      },
    ]

    const view = mount({ variant: "sidebar", conn: { key: "local" } })
    try {
      await settle()
      const row = view.host.querySelector<HTMLElement>(".larpcode-sidebar-account")!
      expect(row.dataset.signedIn).toBe("true")
      expect(row.textContent).toContain("Signed in as user@example.com")
      expect(integrationHookCalls).toBe(1)
      expect(actionHookCalls).toBe(1)

      const signOut = row.querySelector<HTMLButtonElement>('[aria-label="Sign out"]')!
      signOut.click()
      await settle()
      expect(removed).toHaveLength(1)
      expect(removed[0]).toMatchObject({
        integrationID: "opencode",
        account: { id: "cred_1", label: "user@example.com" },
        final: true,
      })
    } finally {
      view.dispose()
    }
  })

  test("renders the Settings About signed-in row with sign-out when a live server context exists", async () => {
    liveCtx = { connected: true }
    integrations = [
      {
        id: "opencode",
        connections: [{ type: "credential", id: "cred_1", label: "user@example.com" }],
      },
    ]

    const view = mount({ variant: "about", conn: { key: "local" } })
    try {
      await settle()
      const row = view.host.querySelector<HTMLElement>(".settings-about-console")!
      expect(row.textContent).toContain("Signed in as user@example.com")
      expect(row.querySelectorAll("button")).toHaveLength(2)

      row.querySelectorAll<HTMLButtonElement>("button")[0]!.click()
      await settle()
      expect(removed).toHaveLength(1)
    } finally {
      view.dispose()
    }
  })
})
