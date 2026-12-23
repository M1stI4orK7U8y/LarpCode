import { createMemo, createSignal, Show } from "solid-js"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { useLanguage } from "@/runtime/i18n/language"
import { useGlobal } from "@/runtime/server/runtime"
import { ServerConnection } from "@/runtime/server/registry"
import { ServerProvider } from "@/runtime/server/current"
import { useIntegrations } from "@/providers/catalog/integrations"
import { CONSOLE_INTEGRATION } from "@/providers/connect/dialog-machine"
import { useSettingsDialog } from "@/settings/command"
import { useProviderAccountActions } from "@/settings/providers/account-actions"
import { providerAccounts, type ProviderAccount } from "@/settings/providers/accounts"

type Props = {
  readonly variant: "sidebar" | "about"
  readonly conn?: ServerConnection.Any
  readonly collapsed?: boolean
}

/**
 * The OpenCode Console account row shown in the shell footer and Settings About.
 * Both render above route-level providers, so the server-bound hooks live behind
 * a live ServerProvider and the signed-out/unavailable view stays presentational.
 */
export function LarpcodeConsoleAccount(props: Props) {
  const global = useGlobal()
  const live = createMemo(() => {
    const conn = props.conn
    if (!conn) return undefined
    return global.serverCtx(ServerConnection.key(conn)) ? conn : undefined
  })

  return (
    <Show when={live()} keyed fallback={<ConsoleAccountView {...props} />}>
      {(conn) => (
        <ServerProvider conn={conn}>
          <ConnectedConsoleAccount {...props} />
        </ServerProvider>
      )}
    </Show>
  )
}

function ConnectedConsoleAccount(props: Props) {
  const language = useLanguage()
  const integrations = useIntegrations(() => undefined)
  const actions = useProviderAccountActions(() => undefined)
  const [removing, setRemoving] = createSignal<string>()

  const account = createMemo(() =>
    providerAccounts(integrations.list().find((entry) => entry.id === CONSOLE_INTEGRATION))[0],
  )

  const signOut = (event: MouseEvent) => {
    event.stopPropagation()
    const current = account()
    if (!current || removing()) return
    setRemoving(current.id)
    void actions
      .remove({
        integrationID: CONSOLE_INTEGRATION,
        provider: language.t("shell.about.console"),
        account: current,
        final: true,
      })
      .finally(() => setRemoving(undefined))
  }

  return (
    <ConsoleAccountView
      {...props}
      account={account()}
      removing={!!removing()}
      onSignOut={signOut}
    />
  )
}

function ConsoleAccountView(
  props: Props & {
    readonly account?: ProviderAccount
    readonly removing?: boolean
    readonly onSignOut?: (event: MouseEvent) => void
  },
) {
  const language = useLanguage()
  const providers = useSettingsDialog("providers")

  if (props.variant === "about") {
    return (
      <dd class="settings-about-console">
        <span>
          {props.account
            ? language.t("shell.about.consoleSignedIn", { account: props.account.label })
            : language.t("shell.about.consoleSignedOut")}
        </span>
        <Show when={props.account}>
          <button
            type="button"
            class="settings-about-link"
            disabled={props.removing}
            onClick={(event) => props.onSignOut?.(event)}
          >
            {language.t("shell.sidebar.signOut")}
          </button>
        </Show>
        <button type="button" class="settings-about-link" onClick={() => providers()}>
          {language.t("shell.console.manage")}
        </button>
      </dd>
    )
  }

  return (
    <div class="larpcode-sidebar-account" data-signed-in={props.account ? "true" : undefined}>
      <button
        type="button"
        class="larpcode-sidebar-account-button"
        data-action="sidebar-console-account"
        aria-label={language.t("shell.console.manage")}
        title={language.t("shell.console.manage")}
        onClick={() => providers()}
      >
        <Icon name="console" class="shrink-0" />
        <Show when={!props.collapsed}>
          <span class="larpcode-sidebar-account-text">
            <span class="larpcode-sidebar-account-title">{language.t("shell.sidebar.console")}</span>
            <span class="larpcode-sidebar-account-status">
              {props.account
                ? language.t("shell.about.consoleSignedIn", { account: props.account.label })
                : language.t("shell.sidebar.signedOut")}
            </span>
          </span>
        </Show>
      </button>
      <Show when={props.account && !props.collapsed}>
        <IconButton
          variant="ghost-muted"
          size="small"
          icon={<Icon name="arrow-right" />}
          aria-label={language.t("shell.sidebar.signOut")}
          title={language.t("shell.sidebar.signOut")}
          disabled={props.removing}
          onClick={(event) => props.onSignOut?.(event)}
        />
      </Show>
    </div>
  )
}
