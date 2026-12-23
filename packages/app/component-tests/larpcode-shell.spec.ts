import type { Locator, Page } from "@playwright/test"
import { expect, story } from "../../stories/playwright/story"
import { KITS, palette } from "../src/larpcode-themes"

story.describe.configure({ timeout: 180_000 })

const SHELL = "app-larpcode-shell--shell"

type Args = Record<string, string | boolean>
type Size = { width: number; height: number }
type Mount = (
  id: string,
  options?: { args?: Args; globals?: Record<string, string> },
) => Promise<Locator>

async function mountShell(page: Page, mount: Mount, args: Args, size: Size) {
  await page.setViewportSize(size)
  await mount(SHELL, { args })
  await expect(page.locator("#story-root")).not.toBeEmpty()
  await expect(page.locator(".larpcode-shell")).toBeVisible()
}

async function resize(page: Page, size: Size) {
  await page.setViewportSize(size)
  await expect.poll(() => page.evaluate(() => document.querySelector("#root")?.getBoundingClientRect().width)).toBe(size.width)
  await expect.poll(() => page.evaluate(() => document.querySelector("#root")?.getBoundingClientRect().height)).toBe(size.height)
}

async function expectNoTitlebarOverlap(page: Page) {
  const layout = await page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>('[data-slot="titlebar-v2"]')!
    const brand = document.querySelector<HTMLElement>('[data-slot="larpcode-titlebar-brand"]')!
    const actions = document.querySelector<HTMLElement>('[data-slot="larpcode-titlebar-actions"]')!
    const center = document.querySelector<HTMLElement>('[data-slot="larpcode-titlebar-center"]')!
    const mobile = document.querySelector<HTMLElement>('[data-slot="mobile-tabs-trigger"]')
    const rect = (element: Element) => element.getBoundingClientRect()

    return {
      scrollWidth: bar.scrollWidth,
      clientWidth: bar.clientWidth,
      brandRight: rect(brand).right,
      actionsLeft: rect(actions).left,
      centerLeft: rect(center).left,
      centerRight: rect(center).right,
      centerDisplay: getComputedStyle(center).display,
      mobileLeft: mobile ? rect(mobile).left : undefined,
    }
  })

  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1)
  expect(layout.brandRight).toBeLessThanOrEqual(layout.actionsLeft + 1)
  if (layout.mobileLeft !== undefined) expect(layout.brandRight).toBeLessThanOrEqual(layout.mobileLeft + 1)
  if (layout.centerDisplay !== "none") {
    expect(layout.centerLeft).toBeGreaterThanOrEqual(layout.brandRight - 1)
    expect(layout.centerRight).toBeLessThanOrEqual(layout.actionsLeft + 1)
  }
}

async function scrollTimelineToEnd(page: Page) {
  const timeline = page.locator('[data-slot="story-timeline"]')
  await expect(timeline).toBeVisible()
  await timeline.evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
}

story("keeps the shell in the viewport without a fixed footer or bottom padding", async ({ mount, page }) => {
  await mountShell(page, mount, { egress: "direct", kit: "graphite", content: "new-session" }, { width: 1440, height: 900 })

  const layout = await page.evaluate(() => {
    const root = document.querySelector<HTMLElement>("#root")!
    const shell = document.querySelector<HTMLElement>(".larpcode-shell")!
    const titlebar = document.querySelector<HTMLElement>('[data-slot="titlebar-v2"]')!
    const dock = document.querySelector<HTMLElement>('[data-slot="larpcode-sidebar-dock"]')!
    const footer = document.querySelector<HTMLElement>(".larpcode-sidebar-footer")!
    const rootRect = root.getBoundingClientRect()
    const shellRect = shell.getBoundingClientRect()
    const titlebarRect = titlebar.getBoundingClientRect()

    return {
      rootPaddingBottom: getComputedStyle(root).paddingBottom,
      rootWidth: rootRect.width,
      rootHeight: rootRect.height,
      shellWidth: shellRect.width,
      shellHeight: shellRect.height,
      titlebarTop: titlebarRect.top,
      titlebarHeight: titlebarRect.height,
      dockPosition: getComputedStyle(dock).position,
      footerPosition: getComputedStyle(footer).position,
      footerBottom: footer.getBoundingClientRect().bottom,
      dockBottom: dock.getBoundingClientRect().bottom,
    }
  })

  expect(layout.rootPaddingBottom).toBe("0px")
  expect(layout.rootWidth).toBe(1440)
  expect(layout.rootHeight).toBe(900)
  expect(layout.shellWidth).toBe(1440)
  expect(layout.shellHeight).toBe(900)
  expect(layout.titlebarTop).toBe(0)
  expect(layout.titlebarHeight).toBe(44)
  expect(layout.dockPosition).toBe("static")
  expect(layout.footerPosition).toBe("static")
  expect(layout.footerBottom).toBeLessThanOrEqual(layout.dockBottom + 1)
  expect(layout.dockBottom).toBeLessThanOrEqual(900)
})

story("keeps the docked composer clear of the last message", async ({ mount, page }) => {
  await mountShell(page, mount, { egress: "warp-active", kit: "graphite", content: "session" }, { width: 1024, height: 768 })
  await scrollTimelineToEnd(page)

  const dock = page.locator('[data-component="session-composer-dock"]')
  await expect(dock).toBeVisible()
  expect(await dock.evaluate((element) => getComputedStyle(element).position)).toBe("absolute")

  await expect
    .poll(async () => {
      const composer = await page.locator('[data-component="composer"]').boundingBox()
      const last = await page.locator('[data-timeline-row][data-message-id]').last().boundingBox()
      if (!composer || !last) return Number.NEGATIVE_INFINITY

      return composer.y - (last.y + last.height)
    })
    .toBeGreaterThanOrEqual(0)
})

const WARP_STATES = [
  { key: "direct", state: "direct", tone: "neutral", label: "Direct" },
  { key: "warp-starting", state: "warp-starting", tone: "warning", label: "WARP starting…" },
  { key: "warp-ready", state: "warp-ready", tone: "accent", label: "WARP ready · 203.0.113.42" },
] as const

const WARP_ACTIVE_STATES = [
  { key: "warp-active", state: "warp-active", tone: "accent", label: "WARP active · 203.0.113.42" },
  { key: "warp-failed", state: "warp-failed", tone: "danger", label: "WARP failed" },
] as const

const TOR_STATES = [
  { key: "tor-ready", state: "tor-ready", tone: "accent", label: "Tor ready · 198.51.100.7" },
  { key: "tor-active", state: "tor-active", tone: "accent", label: "Tor active · 198.51.100.7" },
] as const

const TOR_FAILURE_STATES = [
  { key: "tor-failed", state: "tor-failed", tone: "danger", label: "Tor failed" },
  { key: "unavailable", state: "unavailable", tone: "warning", label: "Network unavailable" },
] as const

async function expectEgressStates(
  page: Page,
  mount: Mount,
  states: readonly { key: string; state: string; tone: string; label: string }[],
) {
  for (const state of states) {
    await mountShell(
      page,
      mount,
      { egress: state.key, kit: "graphite", content: "new-session" },
      { width: 1024, height: 768 },
    )
    const indicator = page.locator('[data-action="titlebar-network"]')
    await expect(indicator).toBeVisible()
    await expect(indicator).toHaveAttribute("data-state", state.state)
    await expect(indicator).toHaveAttribute("data-tone", state.tone)
    await expect(indicator).toHaveAttribute("aria-label", state.label)
    await expect(indicator).toContainText(state.label)
  }
}

story("shows Direct and starting WARP egress indicator states", async ({ mount, page }) => {
  await expectEgressStates(page, mount, WARP_STATES)
})

story("shows active and failed WARP egress indicator states", async ({ mount, page }) => {
  await expectEgressStates(page, mount, WARP_ACTIVE_STATES)
})

story("shows ready and active Tor egress indicator states", async ({ mount, page }) => {
  await expectEgressStates(page, mount, TOR_STATES)
})

story("shows failed Tor and unavailable egress indicator states", async ({ mount, page }) => {
  await expectEgressStates(page, mount, TOR_FAILURE_STATES)
})

story("opens Network settings from the egress indicator", async ({ mount, page }) => {
  await mountShell(page, mount, { egress: "warp-ready", kit: "graphite", content: "new-session" }, { width: 1440, height: 900 })
  await page.locator('[data-action="titlebar-network"]').click()

  await expect(page.getByTestId("settings-screen")).toBeVisible()
  await expect(page.getByRole("heading", { name: "Network" })).toBeVisible()
  await expect(page.locator(".network-modes")).toBeVisible()
  await expect(page.locator('[data-action="settings-network-mode-warp"]')).toHaveAttribute("aria-checked", "true")
})

story("shows the MASQUE default WARP protocol and switches to WireGuard", async ({ mount, page }) => {
  await mountShell(page, mount, { egress: "warp-failed", kit: "graphite", content: "new-session" }, { width: 1440, height: 900 })
  await page.locator('[data-action="titlebar-network"]').click()

  const masque = page.locator('[data-action="settings-network-protocol-masque"]')
  const wireguard = page.locator('[data-action="settings-network-protocol-wireguard"]')
  await expect(masque).toHaveAttribute("aria-checked", "true")
  await expect(wireguard).toHaveAttribute("aria-checked", "false")
  await expect(page.locator('[data-action="settings-network-protocol-hint"]')).toContainText("MASQUE is the default")
  await expect(page.locator('[data-action="settings-network-masque-hint"]')).toContainText(
    "MASQUE exit IPs are hitting limits. Try switching the WARP protocol to WireGuard.",
  )
  await expect(page.locator('[data-action="settings-network-switch-protocol"]')).toContainText("Switch to WireGuard")

  await wireguard.click()
  await expect(wireguard).toHaveAttribute("aria-checked", "true")
  await expect(masque).toHaveAttribute("aria-checked", "false")
  await expect(page.locator('[data-action="settings-network-masque-hint"]')).toHaveCount(0)
  await expect(page.locator('[data-action="settings-network-switch-protocol"]')).toContainText("Switch to MASQUE")
})

story("shows automatic rotation settings in Direct mode and saves the hourly cap", async ({ mount, page }) => {
  await mountShell(page, mount, { egress: "direct", kit: "graphite", content: "new-session" }, { width: 1440, height: 900 })
  await page.locator('[data-action="titlebar-network"]').click()

  const directNote = page.locator('[data-action="settings-network-rotation-direct"]')
  await expect(directNote).toBeVisible()
  await expect(directNote).toContainText("Direct mode has no tunnel to rotate.")
  await expect(page.locator('[data-action="settings-network-auto-rotate"]')).toBeVisible()
  const maxPerHour = page.locator('[data-action="settings-network-auto-rotate-max"]')
  await expect(maxPerHour).toBeVisible()
  await expect(maxPerHour).toHaveValue("30")

  await maxPerHour.fill("45")
  await maxPerHour.blur()
  await expect(maxPerHour).toBeEnabled()
  await page.getByRole("button", { name: "Back to app" }).click()
  await page.locator('[data-action="titlebar-network"]').click()
  const reopened = page.locator('[data-action="settings-network-auto-rotate-max"]')
  await expect(reopened).toHaveValue("45")

  await reopened.fill("500")
  await reopened.blur()
  await expect(reopened).toBeEnabled()
  await page.getByRole("button", { name: "Back to app" }).click()
  await page.locator('[data-action="titlebar-network"]').click()
  await expect(page.locator('[data-action="settings-network-auto-rotate-max"]')).toHaveValue("120")
})

story("shows the desktop proxy section for Tor and hides it in Direct mode", async ({ mount, page }) => {
  await mountShell(page, mount, { egress: "tor-ready", kit: "graphite", content: "new-session" }, { width: 1440, height: 900 })
  await page.locator('[data-action="titlebar-network"]').click()

  const desktop = page.locator('section[aria-label="Desktop proxy"]')
  await expect(desktop).toBeVisible()
  await expect(desktop).toContainText("The desktop app session sends opencode.ai requests through Tor.")
  await expect(desktop).toContainText("Applied")

  await mountShell(page, mount, { egress: "direct", kit: "graphite", content: "new-session" }, { width: 1440, height: 900 })
  await page.locator('[data-action="titlebar-network"]').click()
  await expect(page.getByRole("heading", { name: "Network" })).toBeVisible()
  await expect(page.locator('section[aria-label="Desktop proxy"]')).toHaveCount(0)
})

story("shows the display version in Settings About", async ({ mount, page }) => {
  await mountShell(
    page,
    mount,
    { egress: "direct", kit: "graphite", content: "new-session", settingsTab: "about" },
    { width: 1440, height: 900 },
  )

  await expect(page.getByTestId("settings-screen")).toBeVisible()
  await expect(page.locator('[data-slot="about-version"]')).toHaveText("1.0.2")
})

story("keeps the titlebar brand and actions from overlapping at 1024px and 200% zoom", async ({ mount, page }) => {
  await mountShell(page, mount, { egress: "warp-ready", kit: "graphite", content: "session" }, { width: 1024, height: 768 })
  await expectNoTitlebarOverlap(page)
  await expect(page.locator('[data-slot="larpcode-titlebar-center"]')).toBeVisible()

  // 512 CSS pixels is the layout width of 1024px at 200% browser zoom.
  await resize(page, { width: 512, height: 384 })
  await expectNoTitlebarOverlap(page)
  await expect(page.locator('[data-slot="larpcode-titlebar-center"]')).toBeHidden()
  await expect(page.locator('[data-action="titlebar-network"]')).toBeVisible()
  await expect(page.locator('[data-action="titlebar-more"]')).toBeVisible()
  await expect(page.locator('[data-slot="composer-controls"]')).toBeVisible()
  const controls = await page.evaluate(() => {
    const element = document.querySelector<HTMLElement>('[data-slot="composer-controls"]')!

    return { scrollWidth: element.scrollWidth, clientWidth: element.clientWidth }
  })
  expect(controls.scrollWidth).toBeLessThanOrEqual(controls.clientWidth + 1)
})

story("makes titlebar actions keyboard reachable with visible focus rings", async ({ mount, page }) => {
  await mountShell(page, mount, { egress: "warp-ready", kit: "graphite", content: "new-session" }, { width: 1440, height: 900 })

  const network = page.locator('[data-action="titlebar-network"]')
  const reset = page.locator('[data-action="titlebar-reset"]')
  const theme = page.locator('[data-action="titlebar-theme"]')
  const more = page.locator('[data-action="titlebar-more"]')

  await page.keyboard.press("Shift")
  await network.focus()
  await expect(network).toBeFocused()
  await expect(network).toHaveCSS("outline-style", "solid")
  await expect(network).toHaveCSS("outline-width", "2px")

  let reachedMore = false
  for (let index = 0; index < 24 && !reachedMore; index++) {
    await page.keyboard.press("Tab")
    reachedMore = await more.evaluate((element) => document.activeElement === element)
  }
  expect(reachedMore).toBe(true)
  await expect(more).toBeFocused()
  await expect(more).toHaveCSS("outline-style", "solid")

  await page.keyboard.press("Enter")
  await expect(page.locator('[data-slot="larpcode-action-menu"]')).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(more).toBeFocused()

  await page.keyboard.press("Shift+Tab")
  await expect(theme).toBeFocused()
  await expect(theme).toHaveCSS("outline-style", "solid")
  await page.keyboard.press("Shift+Tab")
  await expect(reset).toBeFocused()
  await expect(reset).toHaveCSS("outline-style", "solid")
})

story("honours reduced motion in the shell", async ({ mount, page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await mountShell(page, mount, { egress: "direct", kit: "graphite", content: "new-session" }, { width: 1440, height: 900 })

  await expect(page.locator('[data-action="titlebar-theme"]')).toHaveCSS("transition-duration", "0s")
  await expect(page.locator('[data-slot="larpcode-sidebar-dock"]')).toHaveCSS("transition-duration", "0s")
  await expect(page.locator('[data-component="composer"]')).toHaveCSS("transition-duration", "0s")
})

story("turns the sidebar into a focus-trapped drawer below 900px", async ({ mount, page }) => {
  await mountShell(page, mount, { egress: "warp-ready", kit: "slate", content: "new-session" }, { width: 820, height: 700 })

  await expect(page.locator('[data-slot="larpcode-sidebar-dock"]')).toHaveCount(0)
  await expect(page.locator(".larpcode-titlebar-direct-group")).toBeHidden()
  await expect(page.locator('[data-action="titlebar-more"]')).toBeVisible()

  const toggle = page.locator(".larpcode-titlebar-sidebar-toggle")
  await toggle.click()
  const drawer = page.locator('[data-slot="larpcode-sidebar-drawer"]')
  await expect(drawer).toBeVisible()
  await expect(drawer).toHaveAttribute("role", "dialog")
  await expect(drawer).toHaveAttribute("aria-modal", "true")
  await expect(drawer).toHaveAttribute("aria-label", "Workspace navigation")

  const first = drawer.locator("button").first()
  const last = drawer.locator("button").last()
  await expect(first).toBeFocused()
  await last.focus()
  await page.keyboard.press("Tab")
  await expect(first).toBeFocused()

  await page.keyboard.press("Escape")
  await expect(drawer).toHaveCount(0)
  await expect(toggle).toBeFocused()
})

story("hides the centered breadcrumb and shows the session title in the content header below 640px", async ({ mount, page }) => {
  await mountShell(page, mount, { egress: "tor-active", kit: "graphite", content: "session" }, { width: 600, height: 700 })

  await expect(page.locator('[data-slot="larpcode-titlebar-center"]')).toBeHidden()
  await expect(page.locator(".larpcode-brand-name")).toBeHidden()
  await expect(page.locator('[data-action="titlebar-network"]')).toBeVisible()
  await expect(page.locator('[data-slot="story-session"]').getByText("Refine the LarpCode shell")).toBeVisible()
  await expect(page.locator('[data-slot="story-timeline"]')).toBeVisible()
  await expect(page.locator('[data-component="composer"]')).toBeVisible()
})

for (const kit of KITS.filter((entry) => entry.id !== "espresso")) {
  story(`captures ${kit.id} on the new-session and session routes at 1440x900 and 1024x768`, async ({ mount, page }, testInfo) => {
    await mountShell(page, mount, { egress: "warp-ready", kit: kit.id, content: "new-session" }, { width: 1440, height: 900 })
    await expect(page.locator("html")).toHaveAttribute("data-larp-theme", kit.id)
    await expect(page.locator("html")).toHaveAttribute("data-larp-appearance", kit.family)
    const base = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--kit-bg-base").trim())
    expect(base).toBe(palette(kit)["bg-base"])
    await page.screenshot({ path: testInfo.outputPath(`${kit.id}-new-session-1440x900.png`) })
    await resize(page, { width: 1024, height: 768 })
    await page.screenshot({ path: testInfo.outputPath(`${kit.id}-new-session-1024x768.png`) })

    await mountShell(page, mount, { egress: "warp-ready", kit: kit.id, content: "session" }, { width: 1440, height: 900 })
    await expect(page.locator("html")).toHaveAttribute("data-larp-theme", kit.id)
    await page.screenshot({ path: testInfo.outputPath(`${kit.id}-session-1440x900.png`) })
    await resize(page, { width: 1024, height: 768 })
    await page.screenshot({ path: testInfo.outputPath(`${kit.id}-session-1024x768.png`) })
  })
}
