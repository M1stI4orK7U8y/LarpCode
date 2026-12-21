import { Plugin } from "@opencode/plugin/tui"
import { Show } from "solid-js"
import { useLarpcode } from "../../context/larpcode"
import { useTheme } from "../../context/theme"
import { compactEgressLabel } from "../../util/egress-label"

function NetworkStatus() {
  const larpcode = useLarpcode()
  const theme = useTheme()
  const state = () => larpcode.data()?.egressState
  const label = () => compactEgressLabel(state(), larpcode.data()?.settings.egress)

  return (
    <Show when={larpcode.data()}>
      <box flexShrink={0}>
        <text fg={state()?.phase === "failed" ? theme.text.feedback.error.base : theme.text.muted}>{label()}</text>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "opencode.larpcode.network",
  setup(context) {
    context.ui.slot({ append: "home.footer.status", render: () => <NetworkStatus /> })
    context.ui.slot({ append: "prompt.footer.status", render: () => <NetworkStatus /> })
  },
})
