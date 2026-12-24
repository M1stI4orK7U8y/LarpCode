import { afterEach, describe, expect, test } from "bun:test"
import { createRequire } from "node:module"
import { createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import { createComponent, render } from "solid-js/web"
import type { SessionDocument } from "@opencode/session-ui/document"
import type { SessionMessageInfo } from "@opencode/client/promise"
import type { SessionUserActions } from "@opencode/session-ui/actions"

const require = createRequire(import.meta.url)
const solid = createRequire(require.resolve("vite-plugin-solid"))
const { transformSync } = solid("@babel/core")

// Compile the timeline components with Solid's Babel preset so their context providers and reactive JSX work.
Bun.plugin.clearAll()
Bun.plugin({
  name: "larpcode-free-limit-warp-solid",
  setup(build) {
    build.onLoad(
      { filter: /[\\/](?:session-ui|ui)[\\/]src[\\/].*\.tsx$/ },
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

const { DataProvider } = await import("@opencode/session-ui/context")
const { SessionTimeline } = await import("@opencode/session-ui/timeline")
const { timelinePresets } = await import("@opencode/session-ui/timeline/detail")
const { TimelineRow } = await import("@opencode/session-ui/timeline/projection")
const { createNextTimelineProjection, createNextTimelineRowRenderer } = await import(
  "@opencode/session-ui/timeline-next"
)

const freeLimit = { type: "provider.free-limit", message: "Free usage limit reached.", retryAfterMs: 60_000 }
const goLimit = { type: "provider.go-limit", message: "Go usage limit reached.", retryAfterMs: 60_000 }

function documentFor(error: { type: string; message: string; retryAfterMs: number }): SessionDocument {
  return {
    sessionID: "session",
    messages: [
      {
        id: "msg_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "big-pickle", providerID: "opencode" },
        content: [],
        finish: "error",
        error,
        time: { created: 1, completed: 2 },
      },
    ] satisfies SessionMessageInfo[],
    status: { type: "idle" },
    diffs: [],
  }
}

let sessionDocument = documentFor(freeLimit)
let opened = 0
let actions: SessionUserActions = { egressMode: "direct", openNetworkSettings: () => opened++ }
const originalMatchMedia = globalThis.matchMedia

const data = {
  agent: [],
  session: [],
  session_status: {},
  session_diff: {},
}

function NextRow(props: { actions: SessionUserActions }) {
  const projection = createNextTimelineProjection({
    sessionMessages: () => sessionDocument.messages,
    status: () => sessionDocument.status,
    timelineDetail: () => timelinePresets[0]!.value,
  })

  const [disclosure, setDisclosure] = createStore<Record<string, boolean | undefined>>({})

  const renderer = createNextTimelineRowRenderer({
    sessionID: () => sessionDocument.sessionID,
    status: () => sessionDocument.status,
    projection,
    presentation: () => undefined,
    actions: props.actions,
    timelineDetail: () => timelinePresets[0]!.value,
    disclosure: {
      value: (key) => disclosure[key],
      set: (key, open) => setDisclosure(key, open),
    },
  })

  const key = createMemo(() => TimelineRow.key(projection.rows()[0]!))
  const row = createMemo(() => projection.rowByKey().get(key())!)

  return createComponent(renderer.Row, { row })
}

function Root(props: { next?: boolean }) {
  return createComponent(DataProvider, {
    data,
    directory: "C:/workspace",
    sessionID: "session",
    get children() {
      return props.next
        ? createComponent(NextRow, { actions })
        : createComponent(SessionTimeline, { document: sessionDocument, actions })
    },
  })
}

function mount(next = false) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => createComponent(Root, { next }), host)
  const hint = () => host.querySelector<HTMLButtonElement>('[role="status"] button')
  const status = () => host.querySelector<HTMLElement>('[role="status"]')
  return {
    host,
    hint,
    status,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

afterEach(() => {
  sessionDocument = documentFor(freeLimit)
  opened = 0
  actions = { egressMode: "direct", openNetworkSettings: () => opened++ }
  globalThis.matchMedia = originalMatchMedia
})

describe.each([
  ["current", false],
  ["next", true],
] as const)("%s timeline free-limit WARP hint", (_, next) => {
  test("shows the hint for a Direct-mode refusal and opens Network settings", () => {
    globalThis.matchMedia = ((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as typeof matchMedia
    const view = mount(next)

    try {
      expect(view.status()?.textContent).toContain("used today's free messages")
      expect(view.hint()?.textContent).toBe("Switch to WARP mode → Network settings")
      view.hint()?.click()
      expect(opened).toBe(1)
    } finally {
      view.dispose()
    }
  })

  test.each([
    ["WARP", { egressMode: "warp", openNetworkSettings: () => opened++ }],
    ["Tor", { egressMode: "tor", openNetworkSettings: () => opened++ }],
    ["unavailable", { openNetworkSettings: () => opened++ }],
    ["Direct without the action", { egressMode: "direct" }],
    ["loading", {}],
  ] as const)("omits the hint when the mode is %s", (_, nextActions) => {
    actions = nextActions
    const view = mount(next)

    try {
      expect(view.status()?.textContent).toContain("used today's free messages")
      expect(view.hint()).toBeNull()
      expect(opened).toBe(0)
    } finally {
      view.dispose()
    }
  })

  test.each([
    ["Go-limit", goLimit],
    ["budget-limit", { type: "provider.budget-limit", message: "Budget reached.", retryAfterMs: 60_000 }],
  ] as const)("omits the hint for a %s refusal in Direct mode", (_, error) => {
    sessionDocument = documentFor(error)
    const view = mount(next)

    try {
      expect(view.status()).not.toBeNull()
      expect(view.hint()).toBeNull()
      expect(opened).toBe(0)
    } finally {
      view.dispose()
    }
  })
})
