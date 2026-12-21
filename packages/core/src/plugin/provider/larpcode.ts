import { Effect } from "effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { define } from "@opencode/plugin/effect/plugin"

const providerID = Provider.ID.make("larpcode")
const BASE_URL = "https://api.kilo.ai/api/gateway"
const PACKAGE = "@opencode/ai/providers/openai-compatible"

// The LarpCode provider is keyless and backed by Kilo's `kilo-auto/free`
// gateway route. It is never auto-selected.
export const LarpcodePlugin = define({
  id: "opencode.provider.larpcode",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.provider.transform((providers) => {
      providers.add({
        info: {
          id: providerID,
          name: "LarpCode",
          activation: "enabled",
          package: PACKAGE,
          settings: { baseURL: BASE_URL, apiKey: false },
          headers: { "X-Title": "LarpCode" },
        },
        models: [
          {
            ...Model.Info.default(providerID, Model.ID.make("free")),
            modelID: Model.ID.make("kilo-auto/free"),
            name: "Kilo Free",
            type: "chat",
            package: PACKAGE,
            capabilities: { tools: true, input: ["text"], output: ["text"], temperature: true },
            limit: { context: 256_000, output: 32_768 },
            variants: [],
          },
        ],
      })
    })
  }),
})
