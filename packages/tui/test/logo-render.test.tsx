/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { Logo } from "../src/component/logo"
import { ConfigProvider } from "../src/config"
import { ThemeProvider } from "../src/context/theme"
import { go, logo } from "../src/logo"
import { emptyThemeSource } from "./fixture/fixture"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

const blockArt = /^[█ \n]+$/

async function renderLogo(width: number) {
  const app = await testRender(
    () => (
      <ConfigProvider config={createTuiResolvedConfig()}>
        <ThemeProvider mode="dark" source={emptyThemeSource}>
          <Logo />
        </ThemeProvider>
      </ConfigProvider>
    ),
    { width, height: 16 },
  )

  try {
    await app.renderOnce()
    const rows = app
      .captureCharFrame()
      .split("\n")
      .map((row) => row.trimEnd())
      .filter((row, index, rows) => row.length > 0 || index < rows.length - 1)
    return rows
  } finally {
    app.renderer.destroy()
  }
}

test("renders the compact L at width 20", async () => {
  const rows = await renderLogo(20)
  expect(rows.slice(0, 3)).toEqual(go.right.slice(1).map((row) => row.trimEnd()))
  expect(rows.join("\n")).toMatch(blockArt)
  expect(rows.slice(0, 3).join("\n")).toMatchSnapshot()
})

for (const width of [44, 80]) {
  test(`renders LARPCODE with a one-column gap at width ${width}`, async () => {
    const rows = await renderLogo(width)
    const expected = logo.left.map((left, index) => `${left} ${logo.right[index]}`)
    expect(rows.slice(0, 4)).toEqual(expected.map((row) => row.trimEnd()))
    expect(rows.join("\n")).toMatch(blockArt)
    expect(rows.slice(0, 4).join("\n")).toMatchSnapshot()
  })
}
