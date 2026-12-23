import { describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { Logo, Mark, Splash } from "@opencode/ui/logo"
import { Wordmark } from "@opencode/ui/wordmark"
import { LETTERS, MARK } from "@opencode/ui/wordmark/letters"
import { LODGER_GEOMETRY } from "./wordmark"

function mount(element: () => ReturnType<typeof Wordmark>) {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(element, host)
  return {
    host,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

describe("LarpCode wordmark geometry", () => {
  test("exports eight letters at the shared centres with LARP and CODE fills", () => {
    expect(MARK).toEqual({ width: 234, height: 42, letterWidth: 24, letterHeight: 30, gap: 6 })
    expect(LETTERS.map((letter) => letter.letter)).toEqual(["L", "A", "R", "P", "C", "O", "D", "E"])
    expect(LETTERS.map((letter) => letter.cx)).toEqual([12, 42, 72, 102, 132, 162, 192, 222])
    expect(LETTERS.map((letter) => letter.fill)).toEqual([
      "var(--icon-base)",
      "var(--icon-base)",
      "var(--icon-base)",
      "var(--icon-base)",
      "var(--icon-strong-base)",
      "var(--icon-strong-base)",
      "var(--icon-strong-base)",
      "var(--icon-strong-base)",
    ])
    expect(LETTERS.every((letter) => letter.weak.length > 0 && letter.stem.length > 0)).toBe(true)
    // The D matches OpenCode's `d`: square 6px strokes and the right-side ascender.
    expect(LETTERS.find((letter) => letter.letter === "D")).toMatchObject({
      weak: "M198 30H186V18H198V30Z",
      stem: "M198 12H186V30H198V12ZM204 36H180V6H198V0H204V36Z",
    })
  })

  test("static components render the eight-letter wordmark and the block L mark", () => {
    const wordmark = mount(() => <Wordmark muted={false} fade={false} />)
    try {
      const paths = [...wordmark.host.querySelectorAll("path[data-letter]")]
      expect(paths.map((path) => path.getAttribute("data-letter"))).toEqual(
        LETTERS.map((letter) => letter.letter),
      )
      expect(wordmark.host.querySelectorAll("svg").length).toBe(1)
      expect(wordmark.host.innerHTML).toMatchSnapshot()
    } finally {
      wordmark.dispose()
    }

    const logo = mount(() => <Logo />)
    try {
      expect([...logo.host.querySelectorAll("g[data-letter]")].map((group) => group.getAttribute("data-letter"))).toEqual(
        LETTERS.map((letter) => letter.letter),
      )
      expect(logo.host.innerHTML).toMatchSnapshot()
    } finally {
      logo.dispose()
    }

    const mark = mount(() => <Mark />)
    try {
      expect(mark.host.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 16 20")
      expect(mark.host.querySelector('[data-slot="logo-mark-l"]')?.getAttribute("d")).toBe(
        "M0 0H6V14H0ZM0 14H16V20H0Z",
      )
      expect(mark.host.innerHTML).toMatchSnapshot()
    } finally {
      mark.dispose()
    }

    const splash = mount(() => <Splash />)
    try {
      expect(splash.host.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 80 100")
      expect(splash.host.querySelector('[data-slot="logo-splash-l"]')?.getAttribute("d")).toBe(
        "M0 0H24V76H0ZM0 76H80V100H0Z",
      )
      expect(splash.host.innerHTML).toMatchSnapshot()
    } finally {
      splash.dispose()
    }
  })

  test("the animated lodger starts in the O counter (index 5, centre 162) with its notch and grip geometry", () => {
    expect(LODGER_GEOMETRY.letterIndex).toBe(5)
    expect(LETTERS[LODGER_GEOMETRY.letterIndex]).toMatchObject({ letter: "O", cx: LODGER_GEOMETRY.hole.x })
    expect(LODGER_GEOMETRY.hole).toEqual({ x: 162, y: 15 })
    expect(LODGER_GEOMETRY.rest).toEqual({ x: 162, y: 21 })
    expect(LODGER_GEOMETRY.grip).toEqual({ x: 153, y: 8, w: 18, h: 14 })
    expect(LODGER_GEOMETRY.notch.x).toBe(164.6)
    expect(LODGER_GEOMETRY.notch.x + LODGER_GEOMETRY.notch.size).toBeLessThanOrEqual(
      LODGER_GEOMETRY.rest.x + 12,
    )
    expect(LODGER_GEOMETRY.notch.x).toBeGreaterThanOrEqual(LODGER_GEOMETRY.rest.x - 12)
  })
})
