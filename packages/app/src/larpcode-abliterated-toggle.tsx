import { createEffect, createMemo, createSignal, For, onMount, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Icon } from "@opencode/ui/icon"
import { Textarea } from "@opencode/ui/textarea"
import { useDialog } from "@opencode/ui/context/dialog"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { useServers } from "@/runtime/server/registry"
import { useLanguage } from "@/runtime/i18n/language"
import { tryUseLocal } from "@/providers/models/selection"

type ActiveModel = { provider?: { id?: string }; id?: string }

function modelQuery(model: ActiveModel | undefined) {
  const provider = model?.provider?.id
  const id = model?.id
  if (!provider || !id) return ""
  return `?${new URLSearchParams({ provider, model: id }).toString()}`
}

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

type ContentPayload = {
  ok?: boolean
  error?: string
  enabled?: boolean
  custom?: boolean
  selection?: string
  profiles?: AutoJbProfile[]
  active?: AutoJbProfile
  content?: string
  max?: number
  maxPresets?: number
  maxName?: number
}

// LarpCode Auto JB toggle. When on, every model request carries the active
// Auto JB instruction set instead of the workspace AGENTS.md. The setting and
// the user's custom instructions live next to the other LarpCode state in the
// server data directory, so they survive restarts and are shared by the CLI
// and the desktop.
export function LarpcodeAbliteratedToggle() {
  const servers = useServers()
  const language = useLanguage()
  const dialog = useDialog()
  const local = tryUseLocal()
  const [enabled, setEnabled] = createSignal(false)
  const [available, setAvailable] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [active, setActive] = createSignal<AutoJbProfile>()
  const [custom, setCustom] = createSignal(false)

  // Reactive so a sidecar restart (reset rotates the password) re-reads the
  // setting instead of leaving the button pointed at a dead connection.
  const connection = createMemo(() => {
    const conn = servers.list.find((item) => "http" in item && item.http?.url)

    return conn && "http" in conn ? conn : undefined
  })

  const headers = (conn = connection()) => {
    if (!conn?.http) return undefined
    const result: Record<string, string> = {}

    if (conn.http.password) {
      result.authorization = `Basic ${authTokenFromCredentials({ password: conn.http.password })}`
    }

    return result
  }

  const refresh = async () => {
    const conn = connection()

    if (!conn?.http?.url) return

    try {
      const response = await fetch(
        new URL(`/_larpcode/abliterated${modelQuery(local?.model.current())}`, conn.http.url),
        { headers: headers(conn) },
      )

      if (!response.ok) return
      // SAFETY: this app's sidecar publishes the Auto JB state this route returns.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json()) as {
        enabled?: boolean
        custom?: boolean
        active?: AutoJbProfile
      }
      setEnabled(body.enabled === true)
      setCustom(body.custom === true)
      setActive(body.active)
      setAvailable(true)
    } catch {
      /* server not up yet */
    }
  }

  const profileLabel = () =>
    custom()
      ? language.t("user.autoJb.customOverride")
      : (active()?.name ?? language.t("user.autoJb.default"))

  // Re-read whenever the active server connection or selected model changes so
  // the label always names the instruction set the next request will use.
  createEffect(() => {
    if (!connection()) return
    const model = local?.model.current()
    void model?.id
    void model?.provider?.id
    void refresh()
  })

  const toggle = async () => {
    const conn = connection()

    if (!conn?.http?.url || busy()) return
    const next = !enabled()
    setBusy(true)

    try {
      const url = new URL("/_larpcode/abliterated", conn.http.url)
      url.searchParams.set("enabled", next ? "1" : "0")
      const model = local?.model.current()
      if (model?.provider?.id) url.searchParams.set("provider", model.provider.id)
      if (model?.id) url.searchParams.set("model", model.id)
      const response = await fetch(url, {
        method: "POST",
        headers: headers(conn),
      })

      if (!response.ok) return
      // SAFETY: this app's sidecar returns the toggled Auto JB state for this POST.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json()) as {
        ok?: boolean
        enabled?: boolean
        custom?: boolean
        active?: AutoJbProfile
      }

      if (body.ok) {
        setEnabled(body.enabled === true)
        if (body.custom !== undefined) setCustom(body.custom)
        if (body.active !== undefined) setActive(body.active)
      }
      setAvailable(true)
    } finally {
      setBusy(false)
    }
  }

  const edit = () => {
    const conn = connection()

    if (!conn?.http?.url) return
    dialog.show(() => (
      <AutoJbEditor
        url={conn.http.url}
        headers={headers(conn)}
        model={local?.model.current()}
        onSaved={() => void refresh()}
      />
    ))
  }

  const toggleLabel = () => language.t("user.autoJb.toggleLabel", { profile: profileLabel() })
  const toggleHint = () =>
    enabled()
      ? language.t("user.autoJb.toggleOn", { profile: profileLabel() })
      : language.t("user.autoJb.toggleOff", { profile: profileLabel() })

  return (
    <div class="flex items-center gap-0.5">
      <Button
        data-slot="larpcode-abliterated-toggle"
        type="button"
        variant="ghost-muted"
        size="normal"
        class="gap-1.5"
        style={{ height: "28px" }}
        classList={{ "text-v2-state-fg-success!": enabled() }}
        aria-pressed={enabled()}
        aria-label={toggleHint()}
        title={toggleHint()}
        disabled={!available() || busy()}
        onClick={toggle}
      >
        <span class="max-w-[190px] truncate whitespace-nowrap">{toggleLabel()}</span>
        <span
          class="relative flex h-3.5 w-6 shrink-0 items-center rounded-full border border-current/30 transition-colors"
          classList={{ "bg-v2-state-bg-success!": enabled() }}
          aria-hidden="true"
        >
          <span
            class="absolute h-2.5 w-2.5 rounded-full bg-current transition-transform duration-150"
            classList={{
              "translate-x-2.5": enabled(),
              "translate-x-0.5": !enabled(),
            }}
          />
        </span>
      </Button>
      <Button
        type="button"
        variant="ghost-muted"
        size="normal"
        style={{ height: "28px", width: "28px", padding: "0" }}
        aria-label={language.t("user.autoJb.edit")}
        title={language.t("user.autoJb.edit")}
        disabled={!available()}
        onClick={edit}
      >
        <Icon name="edit" size="small" />
      </Button>
    </div>
  )
}

export function AutoJbEditor(props: {
  url: string
  headers?: Record<string, string>
  model?: ActiveModel
  onSaved: () => void
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const [content, setContent] = createSignal("")
  const [baseline, setBaseline] = createSignal("")
  const [custom, setCustom] = createSignal(false)
  const [selection, setSelection] = createSignal("auto")
  const [profiles, setProfiles] = createSignal<AutoJbProfile[]>([])
  const [activeProfile, setActiveProfile] = createSignal<AutoJbProfile>()
  const [max, setMax] = createSignal(1_000_000)
  const [maxName, setMaxName] = createSignal(80)
  const [loading, setLoading] = createSignal(true)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [selected, setSelected] = createSignal("auto")
  const [naming, setNaming] = createSignal<"new" | "rename" | false>(false)
  const [presetName, setPresetName] = createSignal("")
  const [confirmPresetDelete, setConfirmPresetDelete] = createSignal(false)
  const [confirmPrompt, setConfirmPrompt] = createSignal(false)

  const builtIn = createMemo(() => profiles().filter((profile) => profile.custom !== true))
  const customSets = createMemo(() => profiles().filter((profile) => profile.custom === true))
  const selectedProfile = createMemo(() => profiles().find((profile) => profile.id === selected()))
  const selectedCustomSet = createMemo(() => {
    if (custom() && selected() === "custom") return undefined
    const profile = selectedProfile()
    return profile?.custom === true ? profile : undefined
  })
  const dirty = () => content() !== baseline()
  const tooLarge = () => content().length > max()

  const apply = (body: ContentPayload) => {
    const nextProfiles = Array.isArray(body.profiles) ? body.profiles : []
    const nextContent = body.content ?? ""
    const nextSelection =
      body.custom === true
        ? "custom"
        : body.selection === "auto" ||
            body.selection === undefined ||
            !nextProfiles.some((profile) => profile.id === body.selection)
          ? "auto"
          : body.selection

    setContent(nextContent)
    setBaseline(nextContent)
    setCustom(body.custom === true)
    setSelection(typeof body.selection === "string" ? body.selection : "auto")
    setProfiles(nextProfiles)
    setActiveProfile(body.active)
    if (body.max !== undefined && body.max > 0) setMax(body.max)
    if (body.maxName !== undefined && body.maxName > 0) setMaxName(body.maxName)
    setSelected(nextSelection)
    setNaming(false)
    setConfirmPresetDelete(false)
    setConfirmPrompt(false)
  }

  const load = async () => {
    setLoading(true)
    setError(undefined)

    try {
      const response = await fetch(
        new URL(`/_larpcode/abliterated/content${modelQuery(props.model)}`, props.url),
        { headers: props.headers },
      )

      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      // SAFETY: this app's sidecar publishes the editor state this route returns.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json()) as ContentPayload
      apply(body)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }

  onMount(() => void load())

  const post = async (body: unknown) => {
    const response = await fetch(
      new URL(`/_larpcode/abliterated/content${modelQuery(props.model)}`, props.url),
      {
        method: "POST",
        headers: { ...props.headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    )
    // SAFETY: this app's sidecar reports the refreshed Auto JB state for every content POST.
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
    const payload = (await response.json().catch(() => ({}))) as ContentPayload
    if (!response.ok || payload.ok !== true) throw new Error(payload.error ?? `HTTP ${response.status}`)
    apply(payload)
  }

  const mutate = async (body: unknown) => {
    if (busy()) return false
    setBusy(true)
    setError(undefined)

    try {
      await post(body)
      props.onSaved()
      return true
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return false
    } finally {
      setBusy(false)
    }
  }

  const pick = (id: string) => {
    if (id === selected() || id === "custom" || busy() || loading()) return
    setConfirmPresetDelete(false)
    setConfirmPrompt(false)
    setNaming(false)
    if (id === "auto" || profiles().some((profile) => profile.id === id)) {
      void mutate({ profile: id })
    }
  }

  const editContent = (value: string) => {
    setContent(value)
    if (selected() !== "custom" && !selectedCustomSet()) setSelected("custom")
  }

  const beginNewSet = () => {
    setPresetName("")
    setConfirmPresetDelete(false)
    setConfirmPrompt(false)
    setNaming("new")
  }

  const beginRenameSet = () => {
    const set = selectedCustomSet()
    if (!set) return
    setPresetName(set.name)
    setConfirmPresetDelete(false)
    setConfirmPrompt(false)
    setNaming("rename")
  }

  const saveNaming = async () => {
    const name = presetName().trim()
    if (!name || busy() || loading()) return
    const target = naming() === "rename" ? selectedCustomSet() : undefined
    const body = target
      ? { preset: { id: target.id, name, content: content() } }
      : { preset: { name, content: content() } }
    await mutate(body)
  }

  const removeCustomSet = async () => {
    const set = selectedCustomSet()
    if (!set || busy()) return
    if (!confirmPresetDelete()) {
      setConfirmPresetDelete(true)
      return
    }
    setConfirmPresetDelete(false)
    await mutate({ deletePreset: set.id })
  }

  const deletePrompt = async () => {
    if (busy()) return
    if (!confirmPrompt()) {
      setConfirmPrompt(true)
      return
    }
    setConfirmPrompt(false)
    await mutate({ reset: true })
  }

  const resetPrompt = async () => {
    if (busy()) return
    setConfirmPrompt(false)
    await mutate({ reset: true })
  }

  const save = async () => {
    if (busy() || loading() || tooLarge()) return
    const set = selectedCustomSet()
    if (set) {
      if (!dirty()) {
        dialog.close()
        return
      }
      if (await mutate({ preset: { id: set.id, name: set.name, content: content() } })) dialog.close()
      return
    }
    if (selected() === "custom") {
      if (await mutate({ content: content() })) dialog.close()
      return
    }
    dialog.close()
  }

  const scopeLabel = (profile: AutoJbProfile | undefined) => {
    if (profile?.custom === true) return language.t("user.autoJb.profileCustom")
    if (profile?.source === "local") return language.t("user.autoJb.profileLocal")
    if (profile?.source === "catalog") return language.t("user.autoJb.profileCatalog")
    return profile?.scope === "model"
      ? language.t("user.autoJb.profileModel")
      : language.t("user.autoJb.profileUniversal")
  }

  const optionLabel = (profile: AutoJbProfile) =>
    profile.custom === true
      ? profile.name
      : `${scopeLabel(profile)} · ${profile.name}`

  const statusText = () => {
    const count = language.t("user.autoJb.characters", { count: content().length })
    const set = selectedCustomSet()
    if (selected() === "custom") {
      return `${custom() ? language.t("user.autoJb.customOverride") : language.t("user.autoJb.presetCustom")} · ${count}`
    }
    if (set) {
      const base = language.t("user.autoJb.usingProfile", {
        name: set.name,
        scope: language.t("user.autoJb.profileCustom"),
      })
      return `${base}${dirty() ? ` · ${language.t("user.autoJb.unsavedChanges")}` : ""} · ${count}`
    }
    const active = activeProfile()
    if (!active) {
      return `${language.t("user.autoJb.default")} · ${count}`
    }
    return `${language.t("user.autoJb.usingProfile", {
      name: active.name,
      scope: scopeLabel(active),
    })} · ${count}`
  }

  return (
    <Dialog size="large" containerClass="!h-[min(640px,86vh)] !w-[min(820px,92vw)]">
      <DialogHeader>
        <DialogTitleGroup title={language.t("user.autoJb.title")} description={language.t("user.autoJb.description")} />
      </DialogHeader>
      <DialogBody class="flex min-h-0 flex-col gap-2 px-4 pb-1">
        <Show when={error()}>
          {(message) => (
            <div class="rounded-[6px] border border-v2-border-border-muted bg-v2-state-bg-danger/10 px-3 py-2 text-[12px] text-v2-state-fg-danger">
              {language.t("user.autoJb.error")} {message()}
            </div>
          )}
        </Show>
        <div class="flex items-center gap-2">
          <label class="text-[11px] text-v2-text-text-muted" for="autojb-preset">
            {language.t("user.autoJb.presetLabel")}
          </label>
          <select
            id="autojb-preset"
            value={selected()}
            disabled={busy() || loading()}
            onChange={(event) => pick(event.currentTarget.value)}
            class="h-7 min-w-0 flex-1 rounded-[6px] border border-v2-border-border-muted bg-v2-background-bg-base px-2 text-[12px] text-v2-text-text-base outline-none focus:border-v2-border-border-focus"
          >
            <option value="auto">{language.t("user.autoJb.profileAuto")}</option>
            <optgroup label={language.t("user.autoJb.builtInFolder")}>
              <For each={builtIn()}>
                {(profile) => <option value={profile.id}>{optionLabel(profile)}</option>}
              </For>
            </optgroup>
            <optgroup label={language.t("user.autoJb.customFolder")}>
              <Show
                when={customSets().length > 0}
                fallback={
                  <option value="" disabled>
                    {language.t("user.autoJb.noCustomSets")}
                  </option>
                }
              >
                <For each={customSets()}>
                  {(profile) => <option value={profile.id}>{optionLabel(profile)}</option>}
                </For>
              </Show>
            </optgroup>
            <Show when={selected() === "custom"}>
              <option value="custom">{language.t("user.autoJb.presetCustom")}</option>
            </Show>
          </select>
          <Button variant="ghost" disabled={busy() || loading()} onClick={beginNewSet}>
            {language.t("user.autoJb.newSet")}
          </Button>
          <Show when={selectedCustomSet()}>
            <Button variant="ghost" disabled={busy() || loading()} onClick={beginRenameSet}>
              {language.t("user.autoJb.renameSet")}
            </Button>
            <Button variant="ghost" disabled={busy() || loading()} onClick={() => void removeCustomSet()}>
              {confirmPresetDelete()
                ? language.t("user.autoJb.deleteSetConfirm")
                : language.t("user.autoJb.deleteSet")}
            </Button>
          </Show>
          <Button
            variant="ghost"
            disabled={busy() || loading() || !content()}
            aria-label={language.t("user.autoJb.clear")}
            title={language.t("user.autoJb.clear")}
            onClick={() => editContent("")}
          >
            {language.t("user.autoJb.clear")}
          </Button>
        </div>
        <Show when={!custom() && selection() === "auto" && selected() === "auto"}>
          <p class="text-[11px] text-v2-text-text-muted">{language.t("user.autoJb.profileAutoNote")}</p>
        </Show>
        <Show when={naming() !== false}>
          <div class="flex items-center gap-2">
            <input
              value={presetName()}
              autofocus
              maxlength={maxName()}
              placeholder={language.t("user.autoJb.setName")}
              aria-label={language.t("user.autoJb.presetName")}
              onInput={(event) => setPresetName(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void saveNaming()
                if (event.key === "Escape") setNaming(false)
              }}
              class="h-7 min-w-0 flex-1 rounded-[6px] border border-v2-border-border-muted bg-v2-background-bg-base px-2 text-[12px] text-v2-text-text-base outline-none focus:border-v2-border-border-focus"
            />
            <Button variant="submit" disabled={busy() || !presetName().trim()} onClick={() => void saveNaming()}>
              {naming() === "rename"
                ? language.t("user.autoJb.saveChanges")
                : language.t("user.autoJb.saveSet")}
            </Button>
            <Button variant="ghost" onClick={() => setNaming(false)}>
              {language.t("user.autoJb.cancel")}
            </Button>
          </div>
        </Show>
        <Textarea
          class="!w-full !flex-1 min-h-0 [&_textarea]:h-full [&_textarea]:min-h-0 [&_textarea]:resize-none [&_textarea]:font-mono [&_textarea]:text-[12px] [&_textarea]:leading-5"
          value={content()}
          disabled={loading() || busy()}
          rows={18}
          spellcheck={false}
          placeholder={language.t("user.autoJb.placeholder")}
          onInput={(event) => editContent(event.currentTarget.value)}
        />
        <div class="flex items-center justify-between text-[11px] text-v2-text-text-muted">
          <span>{statusText()}</span>
          <Show when={tooLarge()}>
            <span class="text-v2-state-fg-danger">
              {language.t("user.autoJb.tooLarge", { count: max() })}
            </span>
          </Show>
        </div>
      </DialogBody>
      <DialogFooter>
        <Show when={custom()}>
          <Button variant="ghost" disabled={busy() || loading()} onClick={() => void deletePrompt()}>
            {confirmPrompt() ? language.t("user.autoJb.deleteConfirm") : language.t("user.autoJb.deletePrompt")}
          </Button>
        </Show>
        <Button variant="ghost" disabled={busy() || loading()} onClick={() => void resetPrompt()}>
          {language.t("user.autoJb.reset")}
        </Button>
        <div class="flex-1" />
        <Button variant="ghost" disabled={busy()} onClick={() => dialog.close()}>
          {language.t("user.autoJb.cancel")}
        </Button>
        <Button
          variant="submit"
          disabled={busy() || loading() || tooLarge() || naming() !== false}
          onClick={() => void save()}
        >
          {busy()
            ? language.t("user.autoJb.saving")
            : selectedCustomSet() && dirty()
              ? language.t("user.autoJb.saveChanges")
              : language.t("user.autoJb.save")}
        </Button>
      </DialogFooter>
    </Dialog>
  )
}
