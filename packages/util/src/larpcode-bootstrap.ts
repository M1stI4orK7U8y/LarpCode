export * as LarpcodeBootstrap from "./larpcode-bootstrap.js"

// Runs at CLI startup before any effect/http layer loads. Installs the one
// app-wide egress router and seeds the process snapshot from the persisted
// LarpCode mode so a selected tunnel fails closed until the server's
// EgressService proves readiness. Direct mode passes through untouched.
//
// No proxy environment variables are injected here: tool children inherit
// only the user's own environment, and WARP/Tor never touch Chrome or games.

import * as LarpcodeSettings from "./larpcode-settings.js"
import { installGlobalEgressFetch, seedEgressSnapshot } from "./larpcode-egress-router.js"

// MCP tools are exposed directly in the LarpCode CLI by default. Weaker
// free/fallback models do not reliably write Code Mode JavaScript, so a tool
// behind `execute` is a tool they cannot reach. `LARPCODE_MCP_DIRECT=0`
// restores the upstream Code Mode-only default; a server can still opt in
// with `codemode: true`.
process.env.LARPCODE_MCP_DIRECT ??= "1"

const seeded = LarpcodeSettings.resolved()
seedEgressSnapshot(seeded.egress)
installGlobalEgressFetch()
