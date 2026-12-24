import { describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { createTimelineActions } from "./timeline-actions"

function actionsFor(isChild: boolean) {
  const [child] = createSignal(isChild)
  let opened = 0
  const actions = createTimelineActions(
    { sessionID: () => "session", isChild: child },
    {
      revert: () => {},
      fork: () => {},
      chooseModel: () => {},
      openAttachment: () => {},
      pending: {
        status: () => undefined,
        queue: async () => {},
        remove: async () => {},
      },
      egressMode: "direct",
      openNetworkSettings: () => {
        opened++
      },
    },
  )

  return { actions, open: () => opened }
}

describe("timeline egress actions", () => {
  test("passes the server's egress mode and Network settings action to a top-level session", () => {
    const { actions, open } = actionsFor(false)

    expect(actions.egressMode).toBe("direct")
    actions.openNetworkSettings?.()
    expect(open()).toBe(1)
  })

  test("hides the egress hint actions from child sessions", () => {
    const { actions, open } = actionsFor(true)

    expect(actions.egressMode).toBeUndefined()
    expect(actions.openNetworkSettings).toBeUndefined()
    expect(open()).toBe(0)
  })
})
