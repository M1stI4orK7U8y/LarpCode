import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js"
import type { EgressMode } from "@opencode/util/larpcode-egress-state"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { useServerSDK } from "@/runtime/server/client"
import { isPublicEgressState } from "@/larpcode-egress-state"

/**
 * The current server's egress mode, updated by `larpcode.egress.updated`. It stays undefined while loading and
 * when the server does not report a state, so callers never show a mode the server did not publish.
 */
export function useLarpcodeEgressMode(): Accessor<EgressMode | undefined> {
  const sdk = useServerSDK()
  const [mode, setMode] = createSignal<EgressMode>()
  let observed = false

  createEffect(() => {
    const http = sdk.http
    observed = false
    const controller = new AbortController()
    const headers = http.password
      ? { authorization: `Basic ${authTokenFromCredentials({ password: http.password })}` }
      : undefined
    void fetch(new URL("/_larpcode/egress", http.url), { headers, signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const body = (await response.json()) as { ok?: boolean; state?: unknown }
        if (!body.ok || !isPublicEgressState(body.state)) throw new Error("invalid egress state")
        if (!controller.signal.aborted && !observed) setMode(body.state.mode)
      })
      .catch(() => {
        if (!controller.signal.aborted && !observed) setMode(undefined)
      })
    onCleanup(() => controller.abort())
  })

  createEffect(() => {
    const stop = sdk.event.on("larpcode.egress.updated", (event) => {
      if (!isPublicEgressState(event.data.state)) return
      observed = true
      setMode(event.data.state.mode)
    })
    onCleanup(stop)
  })

  return mode
}
