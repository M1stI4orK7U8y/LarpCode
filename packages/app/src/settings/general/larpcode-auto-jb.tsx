import { Button } from "@opencode/ui/button"
import { Select } from "@opencode/ui/select"
import { Switch } from "@opencode/ui/switch"
import { createEffect, createMemo, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { AutoJbEditor } from "@/larpcode-abliterated-toggle"
import { useLanguage } from "@/runtime/i18n/language"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { useDialog } from "@opencode/ui/context/dialog"
import { tryUseLocal } from "@/providers/models/selection"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"

type AutoJbProfile = {
  id: string
  name: string
  description: string
  scope: "universal" | "model"
  match?: string[]
  length: number
  custom?: boolean
  source?: "catalog" | "local"
}

type CatalogStatus = {
  url: string
  ttlHours: number
  localDir: string
  remoteCount: number
  localCount: number
  localErrors: string[]
  cache?: {
    fetchedAt: number
    ageMs: number
    url: string
    profiles: number
    lastAttemptAt?: number
    lastError?: string
  }
  lastError?: string
}

type CatalogRefresh = {
  ok?: boolean
  changed?: boolean
  error?: string
  profiles?: number
}

type AutoJbData = {
  enabled: boolean
  custom: boolean
  selection: string
  profiles: AutoJbProfile[]
  active?: AutoJbProfile
  catalog?: CatalogStatus
}

type Page = {
  data?: AutoJbData
  loading: boolean
  busy: boolean
  error?: string
  catalogUrl: string
  catalogTtl: string
  catalogBusy: boolean
  catalogNotice?: string
  catalogError?: string
}

function modelQuery(model: { provider?: { id?: string }; id?: string } | undefined) {
  const provider = model?.provider?.id
  const id = model?.id
  if (!provider || !id) return ""
  return `?${new URLSearchParams({ provider, model: id }).toString()}`
}

function readCatalog(value: unknown): CatalogStatus | undefined {
  if (!value || typeof value !== "object") return undefined
  const catalog = value as Partial<CatalogStatus>
  if (typeof catalog.url !== "string" || typeof catalog.ttlHours !== "number") return undefined
  const cache =
    catalog.cache && typeof catalog.cache === "object" && typeof catalog.cache.fetchedAt === "number"
      ? catalog.cache
      : undefined
  return {
    url: catalog.url,
    ttlHours: catalog.ttlHours,
    localDir: typeof catalog.localDir === "string" ? catalog.localDir : "",
    remoteCount: typeof catalog.remoteCount === "number" ? catalog.remoteCount : 0,
    localCount: typeof catalog.localCount === "number" ? catalog.localCount : 0,
    localErrors: Array.isArray(catalog.localErrors)
      ? catalog.localErrors.filter((item): item is string => typeof item === "string")
      : [],
    ...(cache ? { cache } : {}),
    ...(typeof catalog.lastError === "string" ? { lastError: catalog.lastError } : {}),
  }
}

// Settings > General controls for Auto JB. The composer toggle stays close to
// the prompt; this section makes the live profile and selector discoverable
// from the main settings page too. Both read the same server-side state.
export function SettingsAutoJb() {
  const language = useLanguage()
  const dialog = useDialog()
  const servers = useServers()
  const local = tryUseLocal()
  const [page, setPage] = createStore<Page>({
    loading: true,
    busy: false,
    catalogUrl: "",
    catalogTtl: "6",
    catalogBusy: false,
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

  const headers = (http: ServerConnection.HttpBase): Record<string, string> | undefined => {
    if (!http.password) return undefined
    return { authorization: `Basic ${authTokenFromCredentials({ password: http.password })}` }
  }

  const load = async (http: ServerConnection.HttpBase, signal: AbortSignal) => {
    try {
      const response = await fetch(
        new URL(`/_larpcode/abliterated/content${modelQuery(local?.model.current())}`, http.url),
        { headers: headers(http), signal },
      )
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      // SAFETY: the server's Auto JB route returns this state; every field used
      // below is checked before it reaches the settings rows.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json()) as Partial<AutoJbData>
      if (signal.aborted) return
      const catalog = readCatalog(body.catalog)
      setPage({
        loading: false,
        error: undefined,
        catalogUrl: catalog ? catalog.url : page.catalogUrl,
        catalogTtl: catalog ? String(catalog.ttlHours) : page.catalogTtl,
        data: {
          enabled: body.enabled === true,
          custom: body.custom === true,
          selection: typeof body.selection === "string" ? body.selection : "auto",
          profiles: Array.isArray(body.profiles) ? body.profiles : [],
          active: body.active,
          ...(catalog ? { catalog } : {}),
        },
      })
    } catch (error) {
      if (signal.aborted) return
      setPage({
        loading: false,
        error: t("settings.autoJb.error.load", { error: error instanceof Error ? error.message : String(error) }),
      })
    }
  }

  createEffect(() => {
    const current = target()
    const model = local?.model.current()
    void model?.id
    void model?.provider?.id
    if (!current) {
      setPage({ loading: false, error: t("settings.autoJb.error.noServer") })
      return
    }
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    void load(current.http, controller.signal)
  })

  const apply = async (run: (http: ServerConnection.HttpBase) => Promise<void>) => {
    const current = target()
    if (!current || page.busy) return
    setPage("busy", true)
    try {
      await run(current.http)
      await load(current.http, new AbortController().signal)
    } catch (error) {
      setPage(
        "error",
        t("settings.autoJb.error.save", { error: error instanceof Error ? error.message : String(error) }),
      )
    } finally {
      setPage("busy", false)
    }
  }

  const toggle = (checked: boolean) =>
    apply(async (http) => {
      const url = new URL("/_larpcode/abliterated", http.url)
      url.searchParams.set("enabled", checked ? "1" : "0")
      const model = local?.model.current()
      if (model?.provider?.id) url.searchParams.set("provider", model.provider.id)
      if (model?.id) url.searchParams.set("model", model.id)
      const response = await fetch(url, { method: "POST", headers: headers(http) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
    })

  const selectProfile = (selection: string) =>
    apply(async (http) => {
      const response = await fetch(new URL("/_larpcode/abliterated/content", http.url), {
        method: "POST",
        headers: { ...headers(http), "content-type": "application/json" },
        body: JSON.stringify({ profile: selection }),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
    })

  const saveCatalog = async () => {
    const current = target()
    if (!current || page.catalogBusy) return
    const ttl = Number(page.catalogTtl)
    if (!Number.isFinite(ttl) || ttl < 1) {
      setPage("catalogError", t("settings.autoJb.catalog.ttlInvalid"))
      return
    }
    setPage({ catalogBusy: true, catalogError: undefined, catalogNotice: undefined })
    try {
      const response = await fetch(new URL("/_larpcode/settings", current.http.url), {
        method: "POST",
        headers: { ...headers(current.http), "content-type": "application/json" },
        body: JSON.stringify({ autoJbCatalogUrl: page.catalogUrl.trim(), autoJbCatalogTtlHours: ttl }),
      })
      // SAFETY: the settings route returns `{ ok, error?, ... }`; only ok/error are read.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string }
      if (!response.ok || body.ok !== true) throw new Error(body.error ?? `HTTP ${response.status}`)
      await load(current.http, new AbortController().signal)
    } catch (error) {
      setPage(
        "catalogError",
        t("settings.autoJb.catalog.saveError", { error: error instanceof Error ? error.message : String(error) }),
      )
    } finally {
      setPage("catalogBusy", false)
    }
  }

  const refreshCatalog = async () => {
    const current = target()
    if (!current || page.catalogBusy) return
    setPage({ catalogBusy: true, catalogError: undefined, catalogNotice: undefined })
    try {
      const response = await fetch(
        new URL(`/_larpcode/abliterated/content${modelQuery(local?.model.current())}`, current.http.url),
        {
          method: "POST",
          headers: { ...headers(current.http), "content-type": "application/json" },
          body: JSON.stringify({ refreshCatalog: true }),
        },
      )
      // SAFETY: the Auto JB content route returns the refreshed state plus `refresh`.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean
        error?: string
        refresh?: CatalogRefresh
      }
      if (!response.ok || body.ok !== true) throw new Error(body.error ?? `HTTP ${response.status}`)
      const refresh = body.refresh
      if (refresh?.ok === false) {
        setPage(
          "catalogError",
          t("settings.autoJb.catalog.refreshFailed", { error: refresh.error ?? t("settings.autoJb.catalog.refreshUnknown") }),
        )
      } else {
        setPage(
          "catalogNotice",
          refresh?.changed
            ? t("settings.autoJb.catalog.refreshChanged", { count: String(refresh.profiles ?? 0) })
            : t("settings.autoJb.catalog.refreshUnchanged"),
        )
      }
      await load(current.http, new AbortController().signal)
    } catch (error) {
      setPage(
        "catalogError",
        t("settings.autoJb.catalog.refreshFailed", { error: error instanceof Error ? error.message : String(error) }),
      )
    } finally {
      setPage("catalogBusy", false)
    }
  }

  const edit = () => {
    const current = target()
    if (!current) return
    dialog.show(() => (
      <AutoJbEditor
        url={current.http.url}
        headers={headers(current.http)}
        model={local?.model.current()}
        onSaved={() => void load(current.http, new AbortController().signal)}
      />
    ))
  }

  const profileScope = (profile: AutoJbProfile) => {
    if (profile.custom === true) return language.t("user.autoJb.profileCustom")
    if (profile.source === "local") return language.t("user.autoJb.profileLocal")
    if (profile.source === "catalog") return language.t("user.autoJb.profileCatalog")
    return profile.scope === "model"
      ? language.t("user.autoJb.profileModel")
      : language.t("user.autoJb.profileUniversal")
  }

  const options = createMemo(() => {
    const data = page.data
    return [
      { value: "auto", label: language.t("user.autoJb.profileAuto") },
      ...(data?.profiles ?? []).map((profile) => ({
        value: profile.id,
        label: `${profileScope(profile)} · ${profile.name}`,
      })),
    ]
  })

  const activeName = createMemo(() => {
    const data = page.data
    if (!data) return undefined
    if (data.custom) return t("settings.autoJb.active.custom")
    if (!data.active) return t("settings.autoJb.active.none")
    return `${data.active.name} (${profileScope(data.active)})`
  })

  const formatTime = (value: number) =>
    new Intl.DateTimeFormat(language.locale(), { dateStyle: "medium", timeStyle: "short" }).format(value)

  return (
    <>
      <Show when={page.data}>
        {(data) => (
          <SettingsList>
            <SettingsRow
              title={t("settings.autoJb.toggle.title")}
              description={t("settings.autoJb.toggle.description")}
            >
              <div data-action="settings-auto-jb-toggle">
                <Switch
                  checked={data().enabled}
                  disabled={page.busy || page.loading}
                  onChange={(checked) => void toggle(checked)}
                />
              </div>
            </SettingsRow>
            <SettingsRow
              title={t("settings.autoJb.active.title")}
              description={t("settings.autoJb.active.description")}
            >
              <span data-action="settings-auto-jb-active" class="text-v2-text-text-base">
                {activeName()}
              </span>
            </SettingsRow>
            <SettingsRow title={t("settings.autoJb.profile.title")} description={t("settings.autoJb.profile.description")}>
              <Select
                data-action="settings-auto-jb-profile"
                aria-label={t("settings.autoJb.profile.title")}
                options={options()}
                current={options().find((option) => option.value === data().selection)}
                value={(option) => option.value}
                label={(option) => option.label}
                placement="bottom-end"
                gutter={6}
                disabled={page.busy || page.loading}
                onSelect={(option) => option && void selectProfile(option.value)}
              />
            </SettingsRow>
            <Show when={(data().profiles?.length ?? 0) === 0}>
              <div
                class="px-4 py-2 text-[12px] text-v2-text-text-muted"
                role="status"
                data-action="settings-auto-jb-no-sets"
              >
                {t("settings.autoJb.noSets")}
              </div>
            </Show>
            <SettingsRow
              title={t("settings.autoJb.instructions.title")}
              description={t("settings.autoJb.instructions.description")}
            >
              <Button variant="outline" size="small" disabled={page.loading} onClick={edit}>
                {t("settings.autoJb.instructions.edit")}
              </Button>
            </SettingsRow>
            <SettingsRow
              title={t("settings.autoJb.catalog.url")}
              description={t("settings.autoJb.catalog.url.description")}
            >
              <div class="flex min-w-0 flex-1 flex-col gap-2" data-action="settings-auto-jb-catalog">
                <input
                  class="network-input"
                  type="url"
                  aria-label={t("settings.autoJb.catalog.url")}
                  placeholder={t("settings.autoJb.catalog.url.placeholder")}
                  value={page.catalogUrl}
                  disabled={page.catalogBusy}
                  data-action="settings-auto-jb-catalog-url"
                  onInput={(event) => setPage("catalogUrl", event.currentTarget.value)}
                />
                <div class="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="small"
                    disabled={page.catalogBusy}
                    data-action="settings-auto-jb-catalog-save"
                    onClick={() => void saveCatalog()}
                  >
                    {t("settings.autoJb.catalog.save")}
                  </Button>
                  <Button
                    variant="outline"
                    size="small"
                    disabled={page.catalogBusy || !page.catalogUrl.trim()}
                    data-action="settings-auto-jb-catalog-refresh"
                    onClick={() => void refreshCatalog()}
                  >
                    {page.catalogBusy ? t("settings.autoJb.catalog.refreshing") : t("settings.autoJb.catalog.refresh")}
                  </Button>
                </div>
              </div>
            </SettingsRow>
            <SettingsRow
              title={t("settings.autoJb.catalog.ttl")}
              description={t("settings.autoJb.catalog.ttl.description")}
            >
              <input
                class="network-input !w-24"
                type="number"
                min="1"
                step="1"
                aria-label={t("settings.autoJb.catalog.ttl")}
                value={page.catalogTtl}
                disabled={page.catalogBusy}
                data-action="settings-auto-jb-catalog-ttl"
                onInput={(event) => setPage("catalogTtl", event.currentTarget.value)}
              />
            </SettingsRow>
            <SettingsRow
              title={t("settings.autoJb.catalog.status")}
              description={t("settings.autoJb.catalog.description")}
            >
              <span class="network-status" data-action="settings-auto-jb-catalog-status">
                {t("settings.autoJb.catalog.status.value", {
                  remote: String(data().catalog?.remoteCount ?? 0),
                  local: String(data().catalog?.localCount ?? 0),
                })}
              </span>
            </SettingsRow>
            <SettingsRow
              title={t("settings.autoJb.catalog.cache")}
              description={
                data().catalog?.cache
                  ? t("settings.autoJb.catalog.cache.value", {
                      profiles: String(data().catalog?.cache?.profiles ?? 0),
                      time: formatTime(data().catalog?.cache?.fetchedAt ?? 0),
                    })
                  : t("settings.autoJb.catalog.cache.none")
              }
            >
              <span class="network-mono" data-action="settings-auto-jb-catalog-cache">
                {data().catalog?.cache?.url ?? "-"}
              </span>
            </SettingsRow>
            <SettingsRow
              title={t("settings.autoJb.catalog.localDir")}
              description={t("settings.autoJb.catalog.localDir.description")}
            >
              <span class="network-mono" data-action="settings-auto-jb-catalog-local-dir">
                {data().catalog?.localDir || "-"}
              </span>
            </SettingsRow>
            <Show when={(data().catalog?.localErrors.length ?? 0) > 0}>
              <SettingsRow
                title={t("settings.autoJb.catalog.localErrors")}
                description={(data().catalog?.localErrors ?? []).join(" · ")}
              >
                <span class="network-status" data-tone="danger">
                  {t("settings.autoJb.catalog.localErrorCount", {
                    count: String(data().catalog?.localErrors.length ?? 0),
                  })}
                </span>
              </SettingsRow>
            </Show>
            <Show when={data().catalog?.lastError || data().catalog?.cache?.lastError}>
              <SettingsRow
                title={t("settings.autoJb.catalog.lastError")}
                description={data().catalog?.lastError ?? data().catalog?.cache?.lastError ?? ""}
              >
                <span class="network-status" data-tone="warning">
                  {t("settings.autoJb.catalog.usingCache")}
                </span>
              </SettingsRow>
            </Show>
            <Show when={page.catalogNotice}>
              {(message) => (
                <div class="px-4 py-2 text-[12px] text-v2-text-text-muted" role="status" data-action="settings-auto-jb-catalog-notice">
                  {message()}
                </div>
              )}
            </Show>
            <Show when={page.catalogError}>
              {(message) => (
                <div class="px-4 py-2 text-[12px] text-v2-state-fg-danger" role="alert" data-action="settings-auto-jb-catalog-error">
                  {message()}
                </div>
              )}
            </Show>
          </SettingsList>
        )}
      </Show>
      <Show when={page.error}>
        {(message) => (
          <div class="px-4 py-2 text-[12px] text-v2-state-fg-danger" role="alert">
            {message()}
          </div>
        )}
      </Show>
    </>
  )
}
