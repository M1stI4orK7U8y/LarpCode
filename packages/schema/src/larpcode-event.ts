export * as LarpcodeEvent from "./larpcode-event.js"

import { Schema } from "effect"
import { Event } from "./event.js"

// LarpCode-specific ephemeral events. The automatic free-provider fallback
// event was removed; egress state changes are published here so clients can
// update the Network indicator and settings without polling.
export const EgressUpdated = Event.ephemeral({
  type: "larpcode.egress.updated",
  schema: {
    state: Schema.Json,
  },
})

export const Definitions = Event.inventory(EgressUpdated)
