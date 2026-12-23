import { Button } from "@opencode/ui/button"
import { Loader } from "@opencode/ui/loader"
import { Switch } from "@opencode/ui/switch"
import { createEffect, createMemo, For, on, onCleanup, onMount, Show } from "solid-js"
import { createStore, produce } from "solid-js/store"
import type {
  BurnedIpEntry,
  IpUsageEntry,
  PublicEgressState,
  RequestLogEntry,
  RotationHistoryEntry,
} from "@opencode/util/larpcode-egress-state"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { useServerCtx } from "@/runtime/server/runtime"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"
import {
  desktopOf,
  errorOf,
  initialState,
  isBusy,
  lastRotationView,
  noticeOf,
  readinessFixAction,
  rotationHistoryView,
  rotationView,
  routeNameView,
  routeReasonView,
  selectedMode,
  snapshotOf,
  statusView,
  transition,
  type Event,
  type NetworkAction,
  type NetworkMode,
  type NetworkNotice,
  type State,
} from "./larpcode-egress-machine"
import "@/settings/settings.css"
import "./larpcode-egress.css"

type Dependency = {
  id: string
  name: string
  version?: string
  installed: boolean
  path?: string
  detail: string
}

type ReadinessItem = {
  id: string
  ok: boolean
  label: string
  detail: string
  hint?: string
  fix?: string
}

type EgressReadiness = {
  ready: boolean
  mode: NetworkMode
  items: ReadinessItem[]
}

type RoutePreview = {
  ok: boolean
  url: string
  host?: string
  mode: NetworkMode
  route?: NetworkMode
  reason?: string
  needsTunnel?: boolean
  transport?: string
  ready: boolean
  error?: string
}

type EgressProbeResult = {
  url: string
  ok: boolean
  status?: number
  durationMs: number
  error?: string
  exitIp?: string
}

type EgressBody = {
  ok?: boolean
  state?: unknown
  error?: string
  outcome?: { status?: string; error?: string; ip_before?: string | null; ip_after?: string | null }
  probe?: unknown
}

type WarpProtocol = "masque" | "wireguard"

type RotationSettings = {
  autoRotate: boolean
  autoRotateMaxPerHour: number
  resumeAfterRotation: boolean
  egressIdentity: boolean
  warpProtocol: WarpProtocol
}

type SettingsBody = {
  ok?: boolean
  error?: string
  egressState?: unknown
  dependencies?: Dependency[]
  settings?: Partial<RotationSettings>
}

const EGRESS_DEPENDENCIES = new Set(["wireproxy", "wgcf", "usque", "tor"])

function isPublicEgressState(value: unknown): value is PublicEgressState {
  if (!value || typeof value !== "object") return false
  const state = value as Record<string, unknown>
  return (state.mode === "direct" || state.mode === "warp" || state.mode === "tor") && typeof state.phase === "string"
}

function isProbeResult(value: unknown): value is EgressProbeResult {
  if (!value || typeof value !== "object") return false
  const probe = value as Record<string, unknown>
  return typeof probe.url === "string" && typeof probe.ok === "boolean" && typeof probe.durationMs === "number"
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readRotationSettings(value: Partial<RotationSettings> | undefined, fallback?: RotationSettings): RotationSettings {
  const protocol =
    value?.warpProtocol === "wireguard" || value?.warpProtocol === "masque"
      ? value.warpProtocol
      : (fallback?.warpProtocol ?? "masque")
  return {
    autoRotate: typeof value?.autoRotate === "boolean" ? value.autoRotate : (fallback?.autoRotate ?? true),
    autoRotateMaxPerHour:
      typeof value?.autoRotateMaxPerHour === "number" ? value.autoRotateMaxPerHour : (fallback?.autoRotateMaxPerHour ?? 30),
    resumeAfterRotation:
      typeof value?.resumeAfterRotation === "boolean"
        ? value.resumeAfterRotation
        : (fallback?.resumeAfterRotation ?? true),
    egressIdentity:
      typeof value?.egressIdentity === "boolean" ? value.egressIdentity : (fallback?.egressIdentity ?? false),
    warpProtocol: protocol,
  }
}

function requiredDependencyIds(mode: NetworkMode, protocol: WarpProtocol): readonly string[] {
  if (mode === "tor") return ["tor"]
  if (mode === "warp") return protocol === "masque" ? ["usque"] : ["wireproxy", "wgcf"]
  return []
}

// First-class Network settings. The server owns the tunnel; this page chooses
// the mode, runs setup/test/rotate/stop, shows the readiness checklist,
// previews and probes destinations, and reports rotation history, burned
// addresses, per-IP usage, request logs, and the desktop app-session proxy.
export function SettingsNetwork() {
  const language = useLanguage()
  const platform = usePlatform()
  const servers = useServers()
  const [page, setPage] = createStore<{
    machine: State
    dependencies: Dependency[]
    rotation?: RotationSettings
    rotationBusy: boolean
    rotationError?: string
    readiness?: EgressReadiness
    history: RotationHistoryEntry[]
    burned: BurnedIpEntry[]
    usage: IpUsageEntry[]
    logs: RequestLogEntry[]
    burnedBusy: boolean
    burnedError?: string
  }>({
    machine: initialState(),
    dependencies: [],
    rotationBusy: false,
    history: [],
    burned: [],
    usage: [],
    logs: [],
    burnedBusy: false,
  })
  const [dest, setDest] = createStore<{
    url: string
    preview?: RoutePreview
    previewError?: string
    previewBusy: boolean
    probe?: EgressProbeResult
    probeError?: string
    probeBusy: boolean
  }>({
    url: "https://opencode.ai/",
    previewBusy: false,
    probeBusy: false,
  })

  const t = (key: string, params?: Record<string, string>) =>
    language.t(key as Parameters<typeof language.t>[0], params)

  const target = createMemo(() => {
    for (const conn of servers.list) {
      const http = ServerConnection.http(conn)
      if (http?.url) return { conn, http }
    }

    return undefined
  })
  const serverCtx = useServerCtx(() => target()?.conn)

  const dispatch = (event: Event) =>
    setPage(
      produce((value) => {
        value.machine = transition(value.machine, event)
      }),
    )

  const headers = (http: ServerConnection.HttpBase): Record<string, string> | undefined => {
    if (!http.password) return undefined
    return { authorization: `Basic ${authTokenFromCredentials({ password: http.password })}` }
  }

  const readEgress = async (http: ServerConnection.HttpBase, signal: AbortSignal) => {
    const response = await fetch(new URL("/_larpcode/egress", http.url), { headers: headers(http), signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    // SAFETY: the server's egress route returns `{ ok, state }`; the shape is
    // checked below before the value reaches the page.
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
    const body = (await response.json()) as { ok?: boolean; state?: unknown }
    if (!body.ok || !isPublicEgressState(body.state)) throw new Error(t("settings.network.error.malformed"))
    return body.state
  }

  const readSettings = async (http: ServerConnection.HttpBase, signal: AbortSignal) => {
    try {
      const response = await fetch(new URL("/_larpcode/settings", http.url), { headers: headers(http), signal })
      if (!response.ok) return undefined
      // SAFETY: this app's own sidecar publishes the dependency report and
      // rotation settings in the settings payload; fields are filtered below.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json()) as SettingsBody
      return {
        dependencies: (body.dependencies ?? []).filter((item) => EGRESS_DEPENDENCIES.has(item.id)),
        rotation: body.settings ? readRotationSettings(body.settings) : undefined,
      }
    } catch {
      // The dependency and rotation summary is supplementary; the tunnel
      // state above is the contract this page needs.
      return undefined
    }
  }

  const readJson = async (http: ServerConnection.HttpBase, path: string, signal?: AbortSignal) => {
    try {
      const response = await fetch(new URL(path, http.url), { headers: headers(http), signal })
      if (!response.ok) return undefined
      // SAFETY: these are this app's own sidecar routes; every field is
      // checked by the caller before it reaches the page.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json()) as Record<string, unknown>
      return body && typeof body === "object" && !Array.isArray(body) ? body : undefined
    } catch {
      return undefined
    }
  }

  const loadExtras = async (http: ServerConnection.HttpBase, signal?: AbortSignal) => {
    const [readiness, history, log] = await Promise.all([
      readJson(http, "/_larpcode/egress/readiness", signal),
      readJson(http, "/_larpcode/egress/history", signal),
      readJson(http, "/_larpcode/egress/log", signal),
    ])
    if (signal?.aborted) return
    if (readiness?.ok === true && Array.isArray(readiness.items)) {
      // SAFETY: the readiness route returns this checklist shape; items are
      // narrowed above and rendered as plain strings.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const items = (readiness.items as ReadinessItem[]).filter(
        (item) => item && typeof item === "object" && typeof item.label === "string",
      )
      setPage("readiness", {
        ready: readiness.ready === true,
        mode: isPublicEgressState({ mode: readiness.mode, phase: "off" })
          ? (readiness.mode as NetworkMode)
          : "direct",
        items,
      })
    }
    if (history?.ok === true) {
      setPage("history", Array.isArray(history.rotations) ? (history.rotations as RotationHistoryEntry[]) : [])
      setPage("burned", Array.isArray(history.burned) ? (history.burned as BurnedIpEntry[]) : [])
      setPage("usage", Array.isArray(history.usage) ? (history.usage as IpUsageEntry[]) : [])
    }
    if (log?.ok === true && Array.isArray(log.entries)) {
      setPage("logs", log.entries as RequestLogEntry[])
    }
  }

  const refreshExtras = () => {
    const current = target()
    if (!current) return
    void loadExtras(current.http, new AbortController().signal)
  }

  const load = async (http: ServerConnection.HttpBase, signal: AbortSignal) => {
    try {
      const snapshot = await readEgress(http, signal)
      if (signal.aborted) return
      const desktop = await platform.egressProxy?.get().catch(() => undefined)
      if (signal.aborted) return
      dispatch({ type: "loaded", snapshot, desktop })
      const extra = await readSettings(http, signal)
      if (signal.aborted) return
      if (extra) {
        setPage("dependencies", extra.dependencies)
        if (extra.rotation) setPage("rotation", extra.rotation)
      }
      await loadExtras(http, signal)
    } catch (error) {
      if (signal.aborted) return
      dispatch({
        type: "unavailable",
        error: t("settings.network.error.load", { error: messageOf(error) }),
      })
    }
  }

  const updateRotation = async (patch: Partial<RotationSettings>) => {
    const current = target()
    if (!current || page.rotationBusy) return
    setPage({ rotationBusy: true, rotationError: undefined })
    try {
      const response = await fetch(new URL("/_larpcode/settings", current.http.url), {
        method: "POST",
        headers: { ...headers(current.http), "content-type": "application/json" },
        body: JSON.stringify(patch),
      })
      // SAFETY: the settings route returns the saved settings payload.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json().catch(() => ({}))) as SettingsBody
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
      if (body.settings) setPage("rotation", readRotationSettings(body.settings, page.rotation))
      if (isPublicEgressState(body.egressState)) {
        dispatch({ type: "observed", snapshot: body.egressState })
        refreshExtras()
      }
      if (body.ok !== true) {
        // Switching the WARP protocol restarts the tunnel. The setting is
        // saved even when that restart fails; the observed failed state and
        // protocol switch actions above carry the recovery guidance.
        if (patch.warpProtocol !== undefined && body.settings && isPublicEgressState(body.egressState)) return
        throw new Error(body.error ?? `HTTP ${response.status}`)
      }
    } catch (error) {
      setPage("rotationError", t("settings.network.rotation.saveError", { error: messageOf(error) }))
    } finally {
      setPage("rotationBusy", false)
    }
  }

  const saveRotationMaxPerHour = (input: HTMLInputElement) => {
    const current = page.rotation
    if (!current) return
    const parsed = Number(input.value)
    const next = Number.isFinite(parsed)
      ? Math.min(120, Math.max(1, Math.round(parsed)))
      : current.autoRotateMaxPerHour
    input.value = String(next)
    if (next !== current.autoRotateMaxPerHour) void updateRotation({ autoRotateMaxPerHour: next })
  }

  const reload = () => {
    const current = target()
    if (!current) return
    dispatch({ type: "unavailable", error: undefined })
    void load(current.http, new AbortController().signal)
  }

  let attemptID = 0

  const act = async (action: NetworkAction, mode?: NetworkMode) => {
    const current = target()
    if (!current || isBusy(page.machine) || (action === "mode" && !mode)) return
    const attempt = ++attemptID
    dispatch({ type: "begin", action, target: mode, attempt })

    try {
      if (action === "mode") {
        const response = await fetch(new URL("/_larpcode/settings", current.http.url), {
          method: "POST",
          headers: { ...headers(current.http), "content-type": "application/json" },
          body: JSON.stringify({ egress: mode }),
        })
        // SAFETY: the settings route returns the applied egress snapshot.
        // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
        const body = (await response.json()) as SettingsBody
        if (response.status === 400) {
          dispatch({
            type: "rejected",
            attempt,
            error: body.error ?? t("settings.network.error.action", { error: `HTTP ${response.status}` }),
          })
          return
        }
        const applied = body.egressState
        if (!response.ok || !body.ok || !isPublicEgressState(applied)) {
          throw new Error(body.error ?? `HTTP ${response.status}`)
        }
        dispatch({ type: "settled", attempt, snapshot: applied })
        refreshExtras()
        return
      }

      const response = await fetch(new URL(`/_larpcode/egress/${action}`, current.http.url), {
        method: "POST",
        headers: headers(current.http),
      })
      // SAFETY: every operation returns the resulting public egress snapshot.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json()) as EgressBody
      if (!isPublicEgressState(body.state)) throw new Error(body.error ?? `HTTP ${response.status}`)

      if (action === "rotate") {
        const outcome = body.outcome
        if (!body.ok || outcome?.status === "failed") {
          dispatch({
            type: "rejected",
            attempt,
            error: outcome?.error ?? body.error ?? t("settings.network.error.unknown"),
          })
          refreshExtras()
          return
        }
        const notice: NetworkNotice =
          outcome?.status === "same_ip" ? "same_ip" : outcome?.status === "unverified" ? "unverified" : "rotated"
        dispatch({ type: "settled", attempt, snapshot: body.state, notice })
        refreshExtras()
        return
      }

      if (!body.ok) {
        dispatch({
          type: "rejected",
          attempt,
          error: body.error ?? t("settings.network.error.unknown"),
        })
        refreshExtras()
        return
      }
      dispatch({
        type: "settled",
        attempt,
        snapshot: body.state,
        notice: action === "test" ? "test-ok" : undefined,
      })
      refreshExtras()
    } catch (error) {
      dispatch({ type: "rejected", attempt, error: messageOf(error) })
    }
  }

  const preview = async () => {
    const current = target()
    if (!current || dest.previewBusy) return
    const url = dest.url.trim()
    if (!url) return
    setDest({ previewBusy: true, previewError: undefined, preview: undefined })
    try {
      const response = await fetch(new URL("/_larpcode/egress/preview", current.http.url), {
        method: "POST",
        headers: { ...headers(current.http), "content-type": "application/json" },
        body: JSON.stringify({ url }),
      })
      // SAFETY: the preview route returns the RoutePreview shape; fields are
      // narrowed before rendering.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
      if (!response.ok) {
        setDest("previewError", String(body.error ?? `HTTP ${response.status}`))
        return
      }
      if (typeof body.url !== "string") {
        setDest("previewError", t("settings.network.error.malformed"))
        return
      }
      // SAFETY: checked the URL field above; the server route produces this shape.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      setDest("preview", body as RoutePreview)
    } catch (error) {
      setDest("previewError", t("settings.network.check.error", { error: messageOf(error) }))
    } finally {
      setDest("previewBusy", false)
    }
  }

  const probe = async () => {
    const current = target()
    if (!current || dest.probeBusy) return
    const url = dest.url.trim()
    if (!url) return
    setDest({ probeBusy: true, probeError: undefined, probe: undefined })
    try {
      const response = await fetch(new URL("/_larpcode/egress/probe", current.http.url), {
        method: "POST",
        headers: { ...headers(current.http), "content-type": "application/json" },
        body: JSON.stringify({ url }),
      })
      // SAFETY: the probe route returns `{ ok, state, probe, error }`.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
      if (isPublicEgressState(body.state)) dispatch({ type: "observed", snapshot: body.state })
      if (isProbeResult(body.probe)) setDest("probe", body.probe)
      else if (typeof body.error === "string") {
        setDest("probe", { url, ok: false, durationMs: 0, error: body.error })
      } else if (response.ok && body.ok === true) {
        setDest("probe", { url, ok: true, durationMs: 0 })
      } else {
        setDest("probeError", String(body.error ?? `HTTP ${response.status}`))
      }
      refreshExtras()
    } catch (error) {
      setDest("probeError", t("settings.network.check.error", { error: messageOf(error) }))
    } finally {
      setDest("probeBusy", false)
    }
  }

  const clearBurned = async () => {
    const current = target()
    if (!current || page.burnedBusy) return
    setPage({ burnedBusy: true, burnedError: undefined })
    try {
      const response = await fetch(new URL("/_larpcode/egress/burned/clear", current.http.url), {
        method: "POST",
        headers: headers(current.http),
      })
      // SAFETY: the burned-clear route returns the updated public state.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json().catch(() => ({}))) as EgressBody
      if (!response.ok || body.ok !== true) throw new Error(body.error ?? `HTTP ${response.status}`)
      if (isPublicEgressState(body.state)) dispatch({ type: "observed", snapshot: body.state })
      refreshExtras()
    } catch (error) {
      setPage("burnedError", t("settings.network.burned.clearError", { error: messageOf(error) }))
    } finally {
      setPage("burnedBusy", false)
    }
  }

  createEffect(
    on(
      () => target()?.http.url,
      () => {
        const current = target()
        if (!current) {
          dispatch({ type: "unavailable", error: t("settings.network.error.noServer") })
          return
        }
        const controller = new AbortController()
        onCleanup(() => controller.abort())
        void load(current.http, controller.signal)
      },
    ),
  )

  createEffect(() => {
    const ctx = serverCtx()
    if (!ctx) return
    const stop = ctx.sdk.event.on("larpcode.egress.updated", (event) => {
      if (isPublicEgressState(event.data.state)) {
        dispatch({ type: "observed", snapshot: event.data.state })
        refreshExtras()
      }
    })
    onCleanup(stop)
  })

  onMount(() => {
    const bridge = platform.egressProxy
    if (!bridge) return
    let disposed = false
    void bridge
      .get()
      .then((desktop) => {
        if (!disposed) dispatch({ type: "desktop", desktop })
      })
      .catch(() => undefined)
    const stop = bridge.onChange((desktop) => dispatch({ type: "desktop", desktop }))
    onCleanup(() => {
      disposed = true
      stop()
    })
  })

  const modes = createMemo(
    (): readonly {
      mode: NetworkMode
      name: string
      description: string
      label?: string
      tone?: "accent" | "danger"
    }[] => [
      {
        mode: "direct",
        name: t("settings.network.mode.direct"),
        description: t("settings.network.mode.direct.description"),
      },
      {
        mode: "warp",
        name: t("settings.network.mode.warp"),
        label: t("settings.network.mode.warp.label"),
        tone: "accent",
        description: t("settings.network.mode.warp.description"),
      },
      {
        mode: "tor",
        name: t("settings.network.mode.tor"),
        label: t("settings.network.mode.tor.label"),
        tone: "danger",
        description: t("settings.network.mode.tor.description"),
      },
    ],
  )

  const protocols = createMemo(
    (): readonly {
      id: WarpProtocol
      name: string
      description: string
      label?: string
    }[] => [
      {
        id: "masque",
        name: t("settings.network.protocol.masque"),
        label: t("settings.network.protocol.masque.label"),
        description: t("settings.network.protocol.masque.description"),
      },
      {
        id: "wireguard",
        name: t("settings.network.protocol.wireguard"),
        description: t("settings.network.protocol.wireguard.description"),
      },
    ],
  )

  const warpProtocol = () => page.rotation?.warpProtocol ?? "masque"

  const missingDependency = (mode: NetworkMode) => {
    const required = requiredDependencyIds(mode, warpProtocol())
    return page.dependencies.some((item) => !item.installed && required.includes(item.id))
  }

  const formatTime = (value?: number) =>
    value === undefined
      ? undefined
      : new Intl.DateTimeFormat(language.locale(), { dateStyle: "medium", timeStyle: "short" }).format(value)

  const formatDuration = (value: number) => {
    if (value < 1000) return `${Math.round(value)} ms`
    return `${(value / 1000).toFixed(1)} s`
  }

  const rotationLabel = (status: string) => {
    const key = rotationView(status)
    return key ? t(key) : status
  }

  const lastRotation = createMemo(() => {
    const rotation = lastRotationView(snapshotOf(page.machine))
    if (!rotation) return undefined
    const status = rotationView(rotation.status)
    if (!status) return undefined
    return {
      status: t(status),
      before: rotation.ipBefore ?? "-",
      after: rotation.ipAfter ?? "-",
      at: formatTime(rotation.at),
    }
  })

  const history = createMemo(() => rotationHistoryView(snapshotOf(page.machine), page.history))

  const desktop = createMemo(() => desktopOf(page.machine))
  const snapshot = createMemo(() => snapshotOf(page.machine))
  const busy = createMemo(() => isBusy(page.machine))
  const notice = createMemo(() => noticeOf(page.machine))
  const desktopProxy = createMemo(() => {
    const value = desktop()
    const mode = snapshot()?.mode
    if (mode !== "warp" && mode !== "tor") return undefined
    return value && value.status !== "no-proxy" ? value : undefined
  })
  const desktopMode = () => (snapshot()?.mode === "tor" ? "tor" : "warp")
  const desktopWaitingKey = (reason: string) =>
    desktopMode() === "tor" && reason.startsWith("server-")
      ? `settings.network.desktop.waiting.tor.${reason}`
      : `settings.network.desktop.waiting.${reason}`

  return (
    <>
      <div class="settings-tab-header">
        <div class="settings-tab-header-row">
          <div class="flex flex-col gap-1">
            <h2 class="settings-tab-title">{t("settings.network.title")}</h2>
            <span class="text-11-regular text-v2-text-text-muted">{t("settings.network.description")}</span>
          </div>
        </div>
      </div>
      <div class="settings-tab-body settings-tab-body--sectioned">
        <section class="settings-section" aria-label={t("settings.network.mode.title")}>
          <h3 class="settings-section-title">{t("settings.network.mode.title")}</h3>
          <div class="network-modes" role="radiogroup" aria-label={t("settings.network.mode.title")}>
            <For each={modes()}>
              {(mode) => {
                const active = () => selectedMode(page.machine) === mode.mode
                return (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={active()}
                    class="network-mode"
                    data-active={active() ? "" : undefined}
                    data-action={`settings-network-mode-${mode.mode}`}
                    disabled={busy()}
                    onClick={() => void act("mode", mode.mode)}
                  >
                    <span class="network-mode-head">
                      <span class="network-mode-heading">
                        <Show when={mode.label}>
                          <span class="network-mode-label" data-tone={mode.tone}>
                            {mode.label}
                          </span>
                        </Show>
                        <span class="network-mode-name">{mode.name}</span>
                      </span>
                      <span class="network-mode-mark" aria-hidden="true" />
                    </span>
                    <span class="network-mode-description">{mode.description}</span>
                  </button>
                )
              }}
            </For>
          </div>
        </section>

        <Show when={page.rotation}>
          {(rotation) => (
            <section class="settings-section" aria-label={t("settings.network.protocol.title")}>
              <h3 class="settings-section-title">{t("settings.network.protocol.title")}</h3>
              <div class="network-modes" role="radiogroup" aria-label={t("settings.network.protocol.title")}>
                <For each={protocols()}>
                  {(protocol) => {
                    const active = () => (rotation().warpProtocol ?? "masque") === protocol.id
                    return (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={active()}
                        class="network-mode"
                        data-active={active() ? "" : undefined}
                        data-action={`settings-network-protocol-${protocol.id}`}
                        disabled={page.rotationBusy || busy()}
                        onClick={() => void updateRotation({ warpProtocol: protocol.id })}
                      >
                        <span class="network-mode-head">
                          <span class="network-mode-heading">
                            <Show when={protocol.label}>
                              <span class="network-mode-label" data-tone="accent">
                                {protocol.label}
                              </span>
                            </Show>
                            <span class="network-mode-name">{protocol.name}</span>
                          </span>
                          <span class="network-mode-mark" aria-hidden="true" />
                        </span>
                        <span class="network-mode-description">{protocol.description}</span>
                      </button>
                    )
                  }}
                </For>
              </div>
              <p class="network-note" data-action="settings-network-protocol-hint">
                {t("settings.network.protocol.hint")}
              </p>
            </section>
          )}
        </Show>

        <Show
          when={snapshot()}
          fallback={
            <section class="settings-section" aria-label={t("settings.network.title")}>
              <Show
                when={page.machine.status === "unavailable"}
                fallback={
                  <div class="network-loading">
                    <Loader />
                  </div>
                }
              >
                <p class="network-error">{errorOf(page.machine)}</p>
                <Button variant="outline" size="small" onClick={reload}>
                  {t("settings.network.action.retry")}
                </Button>
              </Show>
            </section>
          }
        >
          {(current) => {
            const status = () => statusView(current())
            const installing = () => current().installing
            const failed = () => current().phase === "failed"
            const ready = () => current().phase === "ready" || current().phase === "active"
            return (
              <>
                <section class="settings-section" aria-label={t("settings.network.status.title")}>
                  <h3 class="settings-section-title">{t("settings.network.status.title")}</h3>
                  <SettingsList>
                    <SettingsRow title={t("settings.network.status.title")} description={current().step ?? ""}>
                      <span class="network-status" data-tone={status().tone} data-action="settings-network-status">
                        {t(status().key, status().params)}
                      </span>
                    </SettingsRow>
                    <SettingsRow
                      title={t("settings.network.exitIp")}
                      description={current().mode === "tor" && ready() ? t("settings.network.torVerified") : ""}
                    >
                      <span class="network-mono" data-action="settings-network-exit-ip">
                        {current().exitIp ?? t("settings.network.exitIp.none")}
                      </span>
                    </SettingsRow>
                    <SettingsRow
                      title={t("settings.network.verified")}
                      description={t("settings.network.verified.description")}
                    >
                      <span class="network-mono">
                        {formatTime(current().verifiedAt) ?? t("settings.network.verified.none")}
                      </span>
                    </SettingsRow>
                    <Show when={lastRotation()}>
                      {(rotation) => (
                        <SettingsRow title={t("settings.network.rotated")} description={rotation().at ?? ""}>
                          <span class="network-mono">
                            {rotation().status} · {rotation().before} → {rotation().after}
                          </span>
                        </SettingsRow>
                      )}
                    </Show>
                    <Show when={current().lastRequest}>
                      {(request) => (
                        <SettingsRow
                          title={t("settings.network.lastRequest")}
                          description={t(routeReasonView(request().reason))}
                        >
                          <span class="network-mono">
                            {request().host} · {t(`settings.network.route.${request().route}`)}
                          </span>
                        </SettingsRow>
                      )}
                    </Show>
                    <Show when={installing()}>
                      {(item) => (
                        <SettingsRow
                          title={t("settings.network.installing", { name: item().name, version: item().version })}
                          description={t("settings.network.installing.description")}
                        >
                          <Loader />
                        </SettingsRow>
                      )}
                    </Show>
                  </SettingsList>
                  <Show when={failed() && current().error}>
                    <div class="network-failure" role="alert" data-action="settings-network-error">
                      <p>{[current().step, current().error].filter(Boolean).join(": ")}</p>
                    </div>
                  </Show>
                  <Show when={failed() && current().mode === "warp" && warpProtocol() === "masque"}>
                    <p class="network-note" data-action="settings-network-masque-hint">
                      {t("settings.network.masqueLimited")}
                    </p>
                  </Show>
                  <Show when={current().mode !== "direct"}>
                    <div class="network-actions">
                      <Show
                        when={ready()}
                        fallback={
                          <Button
                            variant="outline"
                            size="small"
                            disabled={busy() || current().installing !== undefined}
                            data-action="settings-network-setup"
                            onClick={() => void act("setup")}
                          >
                            {failed()
                              ? t("settings.network.action.retry")
                              : missingDependency(current().mode)
                                ? t("settings.network.action.installDependencies")
                                : current().mode === "tor"
                                  ? t("settings.network.action.enable")
                                  : t("settings.network.action.setup")}
                          </Button>
                        }
                      >
                        <Button
                          variant="outline"
                          size="small"
                          disabled={busy()}
                          data-action="settings-network-test"
                          onClick={() => void act("test")}
                        >
                          {current().mode === "tor"
                            ? t("settings.network.action.torTest")
                            : t("settings.network.action.test")}
                        </Button>
                        <Button
                          variant="outline"
                          size="small"
                          disabled={busy()}
                          data-action="settings-network-rotate"
                          onClick={() => void act("rotate")}
                        >
                          {current().mode === "tor"
                            ? t("settings.network.action.rotateCircuit")
                            : t("settings.network.action.rotate")}
                        </Button>
                        <Button
                          variant="ghost-danger"
                          size="small"
                          disabled={busy()}
                          data-action="settings-network-stop"
                          onClick={() => void act("stop")}
                        >
                          {t("settings.network.action.stop")}
                        </Button>
                      </Show>
                      <Show when={failed()}>
                        <Show when={current().mode === "warp"}>
                          <Button
                            variant="outline"
                            size="small"
                            disabled={page.rotationBusy || busy()}
                            data-action="settings-network-switch-protocol"
                            onClick={() =>
                              void updateRotation({
                                warpProtocol: warpProtocol() === "masque" ? "wireguard" : "masque",
                              })
                            }
                          >
                            {warpProtocol() === "masque"
                              ? t("settings.network.action.switchWireguard")
                              : t("settings.network.action.switchMasque")}
                          </Button>
                        </Show>
                        <Button
                          variant="ghost"
                          size="small"
                          data-action="settings-network-switch-direct"
                          onClick={() => void act("mode", "direct")}
                        >
                          {t("settings.network.action.switchDirect")}
                        </Button>
                        <Show when={current().mode === "warp"}>
                          <Button
                            variant="ghost"
                            size="small"
                            data-action="settings-network-switch-tor"
                            onClick={() => void act("mode", "tor")}
                          >
                            {t("settings.network.action.switchTor")}
                          </Button>
                        </Show>
                      </Show>
                    </div>
                    <p class="network-note">
                      {t("settings.network.rotation.cap", {
                        max: String(page.rotation?.autoRotateMaxPerHour ?? 30),
                      })}
                    </p>
                  </Show>
                </section>

                <Show when={page.readiness}>
                  {(readiness) => (
                    <section class="settings-section" aria-label={t("settings.network.readiness.title")}>
                      <h3 class="settings-section-title">{t("settings.network.readiness.title")}</h3>
                      <SettingsList>
                        <For each={readiness().items}>
                          {(item) => {
                            const fix = createMemo(() => readinessFixAction(item.fix))
                            return (
                              <SettingsRow
                                title={item.label}
                                description={[item.detail, item.hint].filter(Boolean).join(" — ")}
                              >
                                <div class="network-readiness">
                                  <span
                                    class="network-status"
                                    data-tone={item.ok ? "accent" : "warning"}
                                    data-action={`settings-network-readiness-${item.id}`}
                                  >
                                    {item.ok
                                      ? t("settings.network.readiness.ready")
                                      : t("settings.network.readiness.notReady")}
                                  </span>
                                  <Show when={fix()}>
                                    {(action) => (
                                      <Button
                                        variant="outline"
                                        size="small"
                                        disabled={busy()}
                                        data-action={`settings-network-readiness-fix-${action()}`}
                                        onClick={() => void act(action())}
                                      >
                                        {action() === "test"
                                          ? t("settings.network.readiness.fix.test")
                                          : t("settings.network.readiness.fix.setup")}
                                      </Button>
                                    )}
                                  </Show>
                                </div>
                              </SettingsRow>
                            )
                          }}
                        </For>
                      </SettingsList>
                    </section>
                  )}
                </Show>

                <section class="settings-section" aria-label={t("settings.network.check.title")}>
                  <h3 class="settings-section-title">{t("settings.network.check.title")}</h3>
                  <p class="network-note">{t("settings.network.check.description")}</p>
                  <div class="network-check">
                    <input
                      class="network-input"
                      type="url"
                      aria-label={t("settings.network.check.url")}
                      placeholder={t("settings.network.check.url")}
                      value={dest.url}
                      data-action="settings-network-check-url"
                      onInput={(event) => setDest("url", event.currentTarget.value)}
                    />
                    <div class="network-actions">
                      <Button
                        variant="outline"
                        size="small"
                        disabled={dest.previewBusy || !dest.url.trim()}
                        data-action="settings-network-preview"
                        onClick={() => void preview()}
                      >
                        {t("settings.network.check.preview")}
                      </Button>
                      <Button
                        variant="outline"
                        size="small"
                        disabled={dest.probeBusy || !dest.url.trim()}
                        data-action="settings-network-probe"
                        onClick={() => void probe()}
                      >
                        {t("settings.network.check.probe")}
                      </Button>
                    </div>
                  </div>
                  <Show when={dest.preview}>
                    {(value) => (
                      <div class="network-result" data-action="settings-network-preview-result">
                        <div class="network-result-line">
                          <span class="network-mono">
                            {t("settings.network.check.previewResult", {
                              route: t(routeNameView(value().route)),
                              reason: t(routeReasonView(value().reason ?? "selected")),
                            })}
                          </span>
                          <Show when={value().needsTunnel}>
                            <span class="network-status" data-tone="warning">
                              {t("settings.network.check.needsTunnel")}
                            </span>
                          </Show>
                        </div>
                        <Show when={value().host}>
                          <span class="network-mono">{value().host}</span>
                        </Show>
                        <Show when={value().transport}>
                          <span class="network-mono">
                            {t("settings.network.check.transport", { transport: value().transport ?? "" })}
                          </span>
                        </Show>
                        <Show when={value().error}>
                          <span class="network-error">{value().error}</span>
                        </Show>
                      </div>
                    )}
                  </Show>
                  <Show when={dest.previewError}>
                    {(message) => <p class="network-error">{message()}</p>}
                  </Show>
                  <Show when={dest.probe}>
                    {(value) => (
                      <div
                        class="network-result"
                        role="status"
                        data-tone={value().ok ? "accent" : "danger"}
                        data-action="settings-network-probe-result"
                      >
                        <span class="network-status" data-tone={value().ok ? "accent" : "danger"}>
                          {value().ok
                            ? t("settings.network.check.probeOk", {
                                status: value().status ? String(value().status) : "OK",
                                ms: String(Math.round(value().durationMs)),
                              })
                            : t("settings.network.check.probeFailed", { error: value().error ?? "unknown error" })}
                        </span>
                        <Show when={value().exitIp}>
                          <span class="network-mono">
                            {t("settings.network.check.probeExit", { ip: value().exitIp ?? "" })}
                          </span>
                        </Show>
                      </div>
                    )}
                  </Show>
                  <Show when={dest.probeError}>
                    {(message) => <p class="network-error">{message()}</p>}
                  </Show>
                </section>

                <Show when={page.rotation}>
                  {(rotation) => (
                    <section class="settings-section" aria-label={t("settings.network.rotation.title")}>
                      <h3 class="settings-section-title">{t("settings.network.rotation.title")}</h3>
                      <Show when={current().mode === "direct"}>
                        <p class="network-note" data-action="settings-network-rotation-direct">
                          {t("settings.network.rotation.direct")}
                        </p>
                      </Show>
                      <SettingsList>
                        <SettingsRow
                          title={t("settings.network.rotation.auto")}
                          description={t("settings.network.rotation.auto.description")}
                        >
                          <Switch
                            data-action="settings-network-auto-rotate"
                            aria-label={t("settings.network.rotation.auto")}
                            checked={rotation().autoRotate}
                            disabled={page.rotationBusy}
                            onChange={(checked) => void updateRotation({ autoRotate: checked })}
                          />
                        </SettingsRow>
                        <SettingsRow
                          title={t("settings.network.rotation.maxPerHour")}
                          description={t("settings.network.rotation.maxPerHour.description")}
                        >
                          <input
                            class="network-input !w-24"
                            type="number"
                            min="1"
                            max="120"
                            step="5"
                            aria-label={t("settings.network.rotation.maxPerHour")}
                            value={rotation().autoRotateMaxPerHour}
                            disabled={page.rotationBusy}
                            data-action="settings-network-auto-rotate-max"
                            onChange={(event) => saveRotationMaxPerHour(event.currentTarget)}
                          />
                        </SettingsRow>
                        <SettingsRow
                          title={t("settings.network.rotation.resume")}
                          description={t("settings.network.rotation.resume.description")}
                        >
                          <Switch
                            data-action="settings-network-resume-after-rotation"
                            aria-label={t("settings.network.rotation.resume")}
                            checked={rotation().resumeAfterRotation}
                            disabled={page.rotationBusy}
                            onChange={(checked) => void updateRotation({ resumeAfterRotation: checked })}
                          />
                        </SettingsRow>
                        <SettingsRow
                          title={t("settings.network.rotation.identity")}
                          description={t("settings.network.rotation.identity.description")}
                        >
                          <Switch
                            data-action="settings-network-identity-rotation"
                            aria-label={t("settings.network.rotation.identity")}
                            checked={rotation().egressIdentity}
                            disabled={page.rotationBusy}
                            onChange={(checked) => void updateRotation({ egressIdentity: checked })}
                          />
                        </SettingsRow>
                      </SettingsList>
                      <p class="network-note">{t("settings.network.rotation.loop")}</p>
                      <Show when={page.rotationError}>
                        {(message) => (
                          <div class="network-failure" role="alert" data-action="settings-network-rotation-error">
                            <p>{message()}</p>
                          </div>
                        )}
                      </Show>
                    </section>
                  )}
                </Show>

                <section class="settings-section" aria-label={t("settings.network.history.title")}>
                  <h3 class="settings-section-title">{t("settings.network.history.title")}</h3>
                  <Show
                    when={history().length > 0}
                    fallback={<p class="network-note">{t("settings.network.history.empty")}</p>}
                  >
                    <div class="network-list" data-action="settings-network-history">
                      <For each={history().slice(0, 20)}>
                        {(entry) => (
                          <div class="network-list-row">
                            <span class="network-status" data-tone={entry.status === "rotated" ? "accent" : "warning"}>
                              {rotationLabel(entry.status)}
                            </span>
                            <span class="network-mono">
                              {entry.ipBefore ?? "-"} → {entry.ipAfter ?? "-"}
                            </span>
                            <span class="network-mono network-list-meta">
                              {formatTime(entry.at) ?? ""}
                              {entry.error ? ` · ${entry.error}` : entry.step ? ` · ${entry.step}` : ""}
                            </span>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </section>

                <section class="settings-section" aria-label={t("settings.network.burned.title")}>
                  <h3 class="settings-section-title">{t("settings.network.burned.title")}</h3>
                  <p class="network-note">{t("settings.network.burned.description")}</p>
                  <Show
                    when={page.burned.length > 0}
                    fallback={<p class="network-note">{t("settings.network.burned.empty")}</p>}
                  >
                    <div class="network-list" data-action="settings-network-burned">
                      <For each={page.burned}>
                        {(entry) => (
                          <div class="network-list-row">
                            <span class="network-mono">{entry.ip}</span>
                            <span class="network-status" data-tone="warning">
                              {entry.reason}
                            </span>
                            <span class="network-mono network-list-meta">
                              {formatTime(entry.at) ?? ""}
                              {entry.mode ? ` · ${entry.mode}` : ""}
                            </span>
                          </div>
                        )}
                      </For>
                    </div>
                    <div class="network-actions">
                      <Button
                        variant="outline"
                        size="small"
                        disabled={page.burnedBusy}
                        data-action="settings-network-burned-clear"
                        onClick={() => void clearBurned()}
                      >
                        {t("settings.network.burned.clear")}
                      </Button>
                    </div>
                  </Show>
                  <Show when={page.burnedError}>
                    {(message) => <p class="network-error">{message()}</p>}
                  </Show>
                </section>

                <section class="settings-section" aria-label={t("settings.network.usage.title")}>
                  <h3 class="settings-section-title">{t("settings.network.usage.title")}</h3>
                  <Show
                    when={page.usage.length > 0}
                    fallback={<p class="network-note">{t("settings.network.usage.empty")}</p>}
                  >
                    <div class="network-list" data-action="settings-network-usage">
                      <For each={page.usage.slice(0, 20)}>
                        {(entry) => (
                          <div class="network-list-row">
                            <span class="network-mono">{entry.ip}</span>
                            <span class="network-status">
                              {t("settings.network.usage.requests", { count: String(entry.requests) })} ·{" "}
                              {t("settings.network.usage.tokens", { count: String(entry.tokens) })}
                            </span>
                            <span class="network-mono network-list-meta">{formatTime(entry.lastAt) ?? ""}</span>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </section>

                <section class="settings-section" aria-label={t("settings.network.log.title")}>
                  <h3 class="settings-section-title">{t("settings.network.log.title")}</h3>
                  <Show
                    when={page.logs.length > 0}
                    fallback={<p class="network-note">{t("settings.network.log.empty")}</p>}
                  >
                    <div class="network-list" data-action="settings-network-log">
                      <For each={page.logs.slice(0, 20)}>
                        {(entry) => (
                          <div class="network-list-row">
                            <span class="network-mono">{entry.host}</span>
                            <span class="network-status" data-tone="neutral">
                              {t(routeNameView(entry.route))} · {t(routeReasonView(entry.reason))}
                            </span>
                            <span class="network-mono network-list-meta">
                              {[
                                formatTime(entry.at),
                                entry.status !== undefined ? String(entry.status) : undefined,
                                entry.durationMs !== undefined ? formatDuration(entry.durationMs) : undefined,
                                entry.providerID && entry.modelID ? `${entry.providerID}/${entry.modelID}` : undefined,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </section>
              </>
            )
          }}
        </Show>

        <Show when={desktopProxy()} keyed>
          {(value) => (
            <section class="settings-section" aria-label={t("settings.network.desktop.title")}>
              <h3 class="settings-section-title">{t("settings.network.desktop.title")}</h3>
              <SettingsList>
                <SettingsRow
                  title={t("settings.network.desktop.title")}
                  description={
                    value.status === "waiting"
                      ? t(desktopWaitingKey(value.reason))
                      : value.status === "failed"
                        ? t(
                            desktopMode() === "tor"
                              ? "settings.network.desktop.tor.failedDescription"
                              : "settings.network.desktop.failedDescription",
                            { error: value.error ?? "" },
                          )
                        : t(
                            desktopMode() === "tor"
                              ? "settings.network.desktop.applied.tor"
                              : "settings.network.desktop.applied",
                          )
                  }
                >
                  <span
                    class="network-status"
                    data-tone={value.status === "failed" ? "danger" : value.status === "applied" ? "accent" : "warning"}
                  >
                    {value.status === "failed"
                      ? t(
                          desktopMode() === "tor"
                            ? "settings.network.desktop.tor.failed"
                            : "settings.network.desktop.failed",
                        )
                      : value.status === "applied"
                        ? t("settings.network.desktop.appliedShort")
                        : t("settings.network.desktop.waitingShort")}
                  </span>
                  <Show when={value.status === "failed"}>
                    <Button
                      variant="outline"
                      size="small"
                      data-action="settings-network-proxy-retry"
                      onClick={() => void platform.egressProxy?.retry()}
                    >
                      {t("settings.network.action.retry")}
                    </Button>
                  </Show>
                </SettingsRow>
              </SettingsList>
            </section>
          )}
        </Show>

        <Show when={page.dependencies.length > 0}>
          <section class="settings-section" aria-label={t("settings.network.dependencies")}>
            <h3 class="settings-section-title">{t("settings.network.dependencies")}</h3>
            <SettingsList>
              <For each={page.dependencies}>
                {(dependency) => (
                  <SettingsRow
                    title={`${dependency.name}${dependency.version ? ` ${dependency.version}` : ""}`}
                    description={<span class="network-mono">{dependency.path ?? dependency.detail}</span>}
                  >
                    <span class="network-status" data-tone={dependency.installed ? "accent" : "danger"}>
                      {dependency.installed
                        ? t("settings.network.dependency.installed")
                        : t("settings.network.dependency.missing")}
                    </span>
                  </SettingsRow>
                )}
              </For>
            </SettingsList>
          </section>
        </Show>

        <Show when={notice()}>
          {(value) => (
            <div class="network-notice" role="status" data-action="settings-network-notice">
              <span>
                {value() === "test-ok"
                  ? t("settings.network.notice.testOk")
                  : value() === "same_ip"
                    ? t("settings.network.notice.sameIp")
                    : value() === "unverified"
                      ? t("settings.network.notice.unverified")
                      : t("settings.network.notice.rotated")}
              </span>
              <Button variant="ghost-muted" size="small" onClick={() => dispatch({ type: "dismiss" })}>
                {t("settings.network.notice.dismiss")}
              </Button>
            </div>
          )}
        </Show>
      </div>
    </>
  )
}
