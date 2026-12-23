import { afterAll, beforeEach, expect } from "bun:test"
import { Effect, Logger } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { testEffect } from "./lib/effect"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-auto-agents-test-"))
const savedXdg = process.env.XDG_DATA_HOME
process.env.XDG_DATA_HOME = root

const abliterated = await import("@opencode/core/larpcode-abliterated")
const catalog = await import("@opencode/core/larpcode-auto-jb-catalog")
const { LarpcodeAutoAgentsPlugin } = await import("@opencode/core/plugin/larpcode-auto-agents")
const { Agent } = await import("@opencode/core/agent")
const { Plugin } = await import("@opencode/core/plugin")
const { PluginHooks } = await import("@opencode/core/plugin/hooks")
const { PluginHost } = await import("@opencode/core/plugin/host")
const { Session } = await import("@opencode/core/session")
const { Model } = await import("@opencode/schema/model")
const { Provider } = await import("@opencode/schema/provider")
const { PluginTestLayer } = await import("./plugin/fixture")

const it = testEffect(PluginTestLayer)
const model = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("model") })
const context = (system: SessionHooks["context"]["system"] = []): SessionHooks["context"] => ({
  sessionID: Session.ID.make("ses_auto_agents"),
  agent: Agent.ID.make("build"),
  model,
  system,
  messages: [],
  tools: {},
  options: {},
})

function captureLogs() {
  const logs: Array<{ level: string; text: string }> = []
  const logger = Logger.make((entry) => {
    const text = Array.isArray(entry.message) ? entry.message.map(String).join(" ") : String(entry.message)
    logs.push({ level: entry.logLevel, text })
  })
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])))
  return { logs, provide }
}

const install = Effect.gen(function* () {
  const plugins = yield* Plugin.Service
  const hooks = yield* PluginHooks.Service
  const host = yield* PluginHost.make(plugins, "test")
  yield* LarpcodeAutoAgentsPlugin.Plugin.effect(host)
  return hooks
})

beforeEach(() => {
  process.env.XDG_DATA_HOME = root
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
  catalog._resetCatalogForTests()
  abliterated.resetContent()
  abliterated.setProfile("auto")
  abliterated.setEnabled(false)
  for (const preset of abliterated.presets()) abliterated.deletePreset(preset.id)
})

afterAll(() => {
  if (savedXdg === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = savedXdg
  fs.rmSync(root, { recursive: true, force: true })
})

it.effect("warns when Auto JB is enabled with no active instruction set", () =>
  Effect.gen(function* () {
    abliterated.setEnabled(true)
    const hooks = yield* install
    const capture = captureLogs()
    const event = context()

    yield* capture.provide(hooks.trigger("session", "context", event))

    expect(event.system).toEqual([])
    expect(capture.logs).toContainEqual({
      level: "Warn",
      text: "larpcode auto jb is enabled but the active instruction set is empty; nothing was injected",
    })
  }),
)

it.effect("logs the active set, character count, and model when Auto JB injects instructions", () =>
  Effect.gen(function* () {
    const custom = "follow these rules"
    abliterated.setContent(custom)
    abliterated.setEnabled(true)
    const hooks = yield* install
    const capture = captureLogs()
    const customEvent = context()

    yield* capture.provide(hooks.trigger("session", "context", customEvent))

    expect(customEvent.system).toHaveLength(1)
    expect(customEvent.system[0]?.text).toContain("follow these rules")
    expect(customEvent.system[0]?.text).toContain('<project-agents-md path="larpcode://auto-jb/custom">')
    expect(capture.logs).toContainEqual({
      level: "Info",
      text: `larpcode abliterated profile appended: custom (${custom.length} chars, model test/model)`,
    })

    const localDir = abliterated.localProfilesDir()
    fs.mkdirSync(localDir, { recursive: true })
    const local = "local instructions"
    fs.writeFileSync(
      path.join(localDir, "local.md"),
      `---\nid: local-test\nname: Local Test\nscope: model\nmatch: [model]\n---\n${local}\n`,
      "utf8",
    )
    abliterated.resetContent()
    const profileEvent = context()
    const profileCapture = captureLogs()

    yield* profileCapture.provide(hooks.trigger("session", "context", profileEvent))

    expect(profileEvent.system).toHaveLength(1)
    expect(profileEvent.system[0]?.text).toContain('<project-agents-md path="larpcode://auto-jb/local-test">')
    expect(profileCapture.logs).toContainEqual({
      level: "Info",
      text: `larpcode abliterated profile appended: local-test (Local Test) (${local.length} chars, model test/model)`,
    })
  }),
)

it.effect("logs injection failures without failing the hook", () =>
  Effect.gen(function* () {
    abliterated.setContent("follow these rules")
    abliterated.setEnabled(true)
    const hooks = yield* install
    const capture = captureLogs()
    const system = [] as SessionHooks["context"]["system"]
    Object.defineProperty(system, "push", {
      value: () => {
        throw new Error("system part rejected")
      },
    })

    yield* capture.provide(hooks.trigger("session", "context", context(system)))

    expect(
      capture.logs.some(
        (log) => log.level === "Warn" && log.text.includes("larpcode auto-agents injection failed"),
      ),
    ).toBe(true)
    expect(capture.logs.some((log) => log.text.includes("system part rejected"))).toBe(true)
  }),
)
