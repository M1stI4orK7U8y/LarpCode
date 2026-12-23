import { createMemo, For, Match, Show, Switch } from "solid-js"
import { createStore } from "solid-js/store"
import fuzzysort from "fuzzysort"
import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Loader } from "@opencode/ui/loader"
import { SearchHighlight, SearchList } from "@opencode/ui/search-list"
import { useLanguage } from "@/runtime/i18n/language"
import type { OpenCodeImportList, OpenCodeImportSession } from "@/runtime/platform/platform"
import { errorMessage } from "@/shell/layout/helpers"
import type { OpenCodeImportEvent, OpenCodeImportState } from "./opencode-import-machine"
import "@/shell/commands/dialog.css"
import "@/shell/search-list.css"
import "./import-dialog.css"

type ImportingState = Extract<OpenCodeImportState, { status: "preparing" | "importing" }>

function timeAgo(timestamp: number, language: ReturnType<typeof useLanguage>) {
  const minutes = Math.floor((Date.now() - timestamp) / 60_000)

  if (minutes < 1) return language.t("home.sessions.import.time.now")
  if (minutes < 60) return language.plural("home.sessions.import.time.minutes", minutes)

  const hours = Math.floor(minutes / 60)

  if (hours < 24) return language.plural("home.sessions.import.time.hours", hours)

  const days = Math.floor(hours / 24)

  if (days < 30) return language.plural("home.sessions.import.time.days", days)

  const months = Math.floor(days / 30)

  if (months < 12) return language.plural("home.sessions.import.time.months", months)

  return language.plural("home.sessions.import.time.years", Math.floor(days / 365))
}

function sessionKey(session: OpenCodeImportSession) {
  return `${session.database}\0${session.id}`
}

/** Copies one session out of an installed OpenCode profile into the Home project. */
export function OpenCodeImportDialog(props: {
  state: OpenCodeImportState
  dispatch: (event: OpenCodeImportEvent) => void
}) {
  const language = useLanguage()
  const [store, setStore] = createStore<{ query: string }>({ query: "" })

  const list = createMemo<OpenCodeImportList | undefined>(() => {
    const current = props.state

    return "list" in current ? current.list : undefined
  })
  const busy = createMemo<ImportingState | undefined>(() => {
    const current = props.state

    return current.status === "preparing" || current.status === "importing" ? current : undefined
  })
  const sessions = createMemo(() => list()?.sessions ?? [])

  const results = createMemo(() => {
    const query = store.query.trim()

    if (!query) return [...sessions()]

    return fuzzysort
      .go(
        query,
        sessions().map((session) => ({
          session,
          title: session.title,
          directory: session.directory,
          preview: session.preview ?? "",
        })),
        { keys: ["title", "directory", "preview"] },
      )
      .map((result) => result.obj.session)
  })

  const notices = createMemo(() => {
    const current = list()

    if (!current) return undefined

    const legacy = current.legacySessions > 0 && current.sessions.length > 0
    const errors = current.errors

    if (!legacy && errors.length === 0) return undefined

    return { legacy: legacy ? current.legacySessions : 0, errors }
  })

  const emptyMessage = createMemo(() => {
    const current = list()

    if (!current) return language.t("home.sessions.import.loadFailedFallback")
    if (current.databases.length === 0) return language.t("home.sessions.import.noInstall")
    if (current.sessions.length === 0 && current.legacySessions > 0) return language.t("home.sessions.import.legacyOnly")
    if (current.sessions.length === 0) return language.t("home.sessions.import.empty")

    return undefined
  })

  const select = (session: OpenCodeImportSession) => {
    if (busy()) return

    const current = props.state

    if (current.status !== "ready") return
    props.dispatch({ type: "session.selected", attempt: current.attempt, session })
  }

  const progressText = (current: ImportingState) => {
    const title = current.status === "importing" ? current.title : current.session.title

    if (current.status === "importing" && current.total > 0)
      return language.t("home.sessions.import.importingProgress", {
        title,
        done: current.done,
        total: current.total,
      })

    return language.t("home.sessions.import.importing", { title })
  }

  const Notices = (notice: { legacy: number; errors: readonly string[] }) => (
    <div class="opencode-import-notices">
      <Show when={notice.legacy > 0}>
        <p>{language.plural("home.sessions.import.legacyNotice", notice.legacy)}</p>
      </Show>
      <For each={notice.errors}>{(error) => <p class="opencode-import-notice-error">{error}</p>}</For>
    </div>
  )

  return (
    <Dialog
      class="command-palette command-palette-compact search-list-dialog search-dialog opencode-import-dialog"
      size="large"
      fit
    >
      <DialogHeader closeLabel={language.t("common.close")}>
        <DialogTitleGroup
          title={language.t("home.sessions.import.title")}
          description={language.t("home.sessions.import.description")}
        />
      </DialogHeader>
      <DialogBody class="command-palette-body">
        <Switch>
          <Match when={props.state.status === "loading"}>
            <div class="opencode-import-state" role="status">
              <span class="opencode-import-state-line">
                <Loader class="size-4 shrink-0" />
                {language.t("home.sessions.import.loading")}
              </span>
            </div>
          </Match>
          <Match when={props.state.status === "error" ? props.state : undefined} keyed>
            {(current) => (
              <div class="opencode-import-state" role="alert">
                <p class="opencode-import-state-message">
                  {(() => {
                    const detail = errorMessage(current.cause, "")

                    return detail
                      ? language.t("home.sessions.import.loadFailed", { error: detail })
                      : language.t("home.sessions.import.loadFailedFallback")
                  })()}
                </p>
                <Button
                  variant="neutral"
                  size="small"
                  onClick={() => props.dispatch({ type: "retry.requested", attempt: current.attempt })}
                >
                  {language.t("common.retry")}
                </Button>
              </div>
            )}
          </Match>
          <Match when={props.state.status === "ready" || busy()}>
            <Show
              when={sessions().length > 0}
              fallback={
                <div class="opencode-import-state" role="status">
                  <p class="opencode-import-state-message">{emptyMessage()}</p>
                  <Show when={notices()}>{(notice) => <Notices {...notice()} />}</Show>
                </div>
              }
            >
              <SearchList
                query={store.query}
                onQuery={(query) => setStore("query", query)}
                placeholder={language.t("home.sessions.import.search")}
                items={results()}
                key={sessionKey}
                empty={language.t("palette.empty")}
                footer={
                  <Show when={busy() || notices()}>
                    <div class="opencode-import-footer">
                      <Show when={busy()}>
                        {(current) => (
                          <div class="opencode-import-progress" role="status">
                            <Loader class="size-4 shrink-0" />
                            <span class="truncate">{progressText(current())}</span>
                          </div>
                        )}
                      </Show>
                      <Show when={notices()}>{(notice) => <Notices {...notice()} />}</Show>
                    </div>
                  </Show>
                }
                onSelect={select}
              >
                {(item, row) => {
                  const session = () => item()

                  return (
                    <div
                      {...row}
                      data-option-key={sessionKey(session())}
                      aria-disabled={busy() ? "true" : undefined}
                    >
                      <span class="opencode-import-main">
                        <span class="opencode-import-title">
                          <SearchHighlight text={session().title} />
                        </span>
                        <Show when={session().preview}>
                          {(preview) => (
                            <span class="opencode-import-detail">
                              <SearchHighlight text={preview()} />
                            </span>
                          )}
                        </Show>
                        <Show when={session().directory}>
                          {(directory) => (
                            <span class="opencode-import-directory">
                              <SearchHighlight text={directory()} />
                            </span>
                          )}
                        </Show>
                      </span>
                      <span class="search-list-trailing opencode-import-meta">
                        {language.plural("home.sessions.import.messageCount", session().messageCount)} ·{" "}
                        {timeAgo(session().timeUpdated, language)}
                      </span>
                    </div>
                  )
                }}
              </SearchList>
            </Show>
          </Match>
        </Switch>
      </DialogBody>
    </Dialog>
  )
}
