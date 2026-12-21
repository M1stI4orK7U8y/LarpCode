import { describe, expect, test } from "bun:test"
import {
  PIN_BOARD_COLS,
  PIN_BOARD_GRID,
  PIN_BOARD_LETTERS,
  PIN_BOARD_O_SLOT,
  PIN_BOARD_ROWS,
  PIN_BOARD_STARTER,
} from "./pin-board-grid"

describe("LARPCODE pin board grid", () => {
  test("is a 78x14 board with eight 8-column letter slots separated by 2-column gaps", () => {
    expect(PIN_BOARD_COLS).toBe(78)
    expect(PIN_BOARD_ROWS).toBe(14)
    expect(PIN_BOARD_GRID.length).toBe(PIN_BOARD_ROWS)
    expect(PIN_BOARD_GRID.every((row) => row.length === PIN_BOARD_COLS)).toBe(true)
    expect(PIN_BOARD_LETTERS.length).toBe(8)

    for (let row = 0; row < PIN_BOARD_ROWS; row++) {
      const line = PIN_BOARD_GRID[row]!
      // Rows 12-13 stay empty; rows 0-1 carry only the D ascender.
      if (row >= 12) expect(line).toMatch(/^\.+$/)
      else expect(line).toMatch(/^[123.]+$/)

      for (let index = 0; index < PIN_BOARD_LETTERS.length; index++) {
        const start = index * 10
        expect(start + 8).toBeLessThanOrEqual(PIN_BOARD_COLS)
        if (index < PIN_BOARD_LETTERS.length - 1) expect(line.slice(start + 8, start + 10)).toBe("..")
      }
    }
    expect(PIN_BOARD_GRID.slice(0, 2).map((row) => row.slice(60, 68))).toEqual(["......33", "......33"])
    expect(PIN_BOARD_GRID[0]!.slice(0, 66)).toMatch(/^\.+$/)
    expect(PIN_BOARD_GRID[1]!.slice(0, 66)).toMatch(/^\.+$/)
    expect(PIN_BOARD_GRID.slice(2, 12).some((row) => row.includes("2") || row.includes("3"))).toBe(true)
  })

  test("starts the radial wave from a pin inside the O slot", () => {
    expect(PIN_BOARD_STARTER).toEqual({ column: 55, row: 3 })
    expect(PIN_BOARD_STARTER.column).toBeGreaterThanOrEqual(PIN_BOARD_O_SLOT.start)
    expect(PIN_BOARD_STARTER.column).toBeLessThanOrEqual(PIN_BOARD_O_SLOT.end)
    expect(PIN_BOARD_O_SLOT).toEqual({ start: 50, end: 57 })
    expect(PIN_BOARD_GRID[PIN_BOARD_STARTER.row]![PIN_BOARD_STARTER.column]).toBe("3")
  })
})
