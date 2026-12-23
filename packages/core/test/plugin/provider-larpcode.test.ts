import { describe, expect } from "bun:test"
import { Document, Info, type Entry } from "@opencode/schema/config"
import { Effect, Schema } from "effect"
import { Config } from "@opencode/core/config"
import { ConfigProviderPlugin } from "@opencode/core/config/plugin/provider"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ProviderPlugins } from "@opencode/core/plugin/provider"
import { KiloPlugin } from "@opencode/core/plugin/provider/kilo"
import { LarpcodePlugin } from "@opencode/core/plugin/provider/larpcode"
import { Provider } from "@opencode/core/provider"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const providerID = Provider.ID.make("larpcode")
const modelID = Model.ID.make("free")
const decode = Schema.decodeUnknownSync(Info)

const addLarpcode = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* LarpcodePlugin.effect(host)
})

const addKilo = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* KiloPlugin.effect(host)
})

const addConfig = (entries: Entry[]) =>
  Effect.gen(function* () {
    const plugin = yield* Plugin.Service
    const host = yield* PluginHost.make(plugin, "test")
    yield* ConfigProviderPlugin.Plugin.effect(host).pipe(Effect.provide(Config.testLayer(entries)))
  })

describe("LarpcodePlugin", () => {
  it.effect("is registered immediately after Kilo and before LLMGateway", () =>
    Effect.sync(() => {
      const ids = ProviderPlugins.map((item) => item.id)
      expect(ids).toContain("opencode.provider.larpcode")
      expect(ids.indexOf("opencode.provider.larpcode")).toBe(ids.indexOf("opencode.provider.kilo") + 1)
      expect(ids.indexOf("opencode.provider.larpcode")).toBeLessThan(ids.indexOf("opencode.provider.llmgateway"))
    }),
  )

  it.effect("adds one keyless provider and the kilo-auto/free model", () =>
    Effect.gen(function* () {
      yield* addLarpcode()
      const providers = yield* Provider.Service
      const models = yield* Model.Service

      const provider = yield* providers.get(providerID)
      expect(provider).toMatchObject({
        id: providerID,
        name: "LarpCode",
        activation: "enabled",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: "https://api.kilo.ai/api/gateway", apiKey: false },
        headers: { "X-Title": "LarpCode" },
      })
      expect(provider?.settings?.apiKey).toBe(false)
      expect(provider?.headers).toEqual({ "X-Title": "LarpCode" })
      expect(provider?.headers).not.toHaveProperty("Authorization")
      expect(provider?.headers).not.toHaveProperty("HTTP-Referer")

      const all = yield* models.all()
      const larpcode = all.filter((model) => model.providerID === providerID)
      expect(larpcode).toHaveLength(1)
      expect(larpcode[0]).toMatchObject({
        id: modelID,
        modelID: "kilo-auto/free",
        name: "Kilo Free",
        type: "chat",
        package: "@opencode/ai/providers/openai-compatible",
        capabilities: { tools: true, input: ["text"], output: ["text"], temperature: true },
        limit: { context: 256_000, output: 32_768 },
        status: "active",
        enabled: true,
        variants: [],
        cost: [],
      })
    }),
  )

  it.effect("lists the provider and model without any stored credentials", () =>
    Effect.gen(function* () {
      yield* addLarpcode()
      const providers = yield* Provider.Service
      const models = yield* Model.Service

      expect((yield* providers.available()).map((item) => item.id)).toContain(providerID)
      expect(
        (yield* models.available())
          .filter((model) => model.providerID === providerID)
          .map((model) => ({
            id: String(model.id),
            modelID: String(model.modelID),
            name: model.name,
            cost: model.cost,
          })),
      ).toEqual([{ id: String(modelID), modelID: "kilo-auto/free", name: "Kilo Free", cost: [] }])
    }),
  )

  it.effect("KiloPlugin skips larpcode while still updating a genuine Kilo provider", () =>
    Effect.gen(function* () {
      yield* addLarpcode()
      const providers = yield* Provider.Service
      yield* providers.transform((editor) => {
        editor.update(Provider.ID.make("custom-kilo"), (provider) => {
          provider.package = "@opencode/ai/providers/openai-compatible"
          provider.settings = { baseURL: "https://api.kilo.ai/api/gateway" }
          provider.headers = { Existing: "value" }
        })
      })

      yield* addKilo()

      expect((yield* providers.get(providerID))?.headers).toEqual({ "X-Title": "LarpCode" })
      expect((yield* providers.get(providerID))?.headers).not.toHaveProperty("HTTP-Referer")
      expect((yield* providers.get(Provider.ID.make("custom-kilo")))?.headers).toEqual({
        Existing: "value",
        "HTTP-Referer": "https://opencode.ai/",
        "X-Title": "opencode",
      })
    }),
  )

  it.effect("user config overlays larpcode and its model on top of the built-in definition", () =>
    Effect.gen(function* () {
      yield* addLarpcode()
      const providers = yield* Provider.Service
      const models = yield* Model.Service

      yield* addConfig([
        new Document({
          type: "document",
          info: decode({
            providers: {
              larpcode: {
                name: "Custom LarpCode",
                settings: { baseURL: "https://example.test/v1", timeout: 1000 },
                headers: { "X-Extra": "1" },
                models: {
                  free: {
                    name: "Custom Free",
                    limit: { context: 100_000 },
                    disabled: true,
                  },
                },
              },
            },
          }),
        }),
      ])

      const provider = yield* providers.get(providerID)
      expect(provider?.name).toBe("Custom LarpCode")
      expect(provider?.activation).toBe("enabled")
      expect(provider?.settings).toEqual({
        baseURL: "https://example.test/v1",
        apiKey: false,
        timeout: 1000,
      })
      expect(provider?.headers).toEqual({ "X-Title": "LarpCode", "X-Extra": "1" })

      const model = yield* models.get(providerID, modelID)
      expect(model?.name).toBe("Custom Free")
      expect(model?.limit).toEqual({ context: 100_000, output: 32_768 })
      expect(model?.enabled).toBe(false)
      expect(String(model?.modelID)).toBe("kilo-auto/free")
      expect((yield* models.available()).some((item) => item.providerID === providerID && item.id === modelID)).toBe(
        false,
      )
    }),
  )
})
