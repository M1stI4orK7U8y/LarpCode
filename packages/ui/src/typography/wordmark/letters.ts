// Shared LarpCode wordmark geometry: eight block letters L A R P C O D E on a
// 234x42 viewBox. Every glyph sits in a 24x30 box (y=6..36) at x = 0, 30, ...
// 210 on a 3px pixel grid, matching the 78x14 pin board. Each letter records its
// pivot (`cx`), the counter shadow (`weak`), the main fill (`stem`), and the
// accent token (`fill`): LARP use --icon-base, CODE uses --icon-strong-base.

export type WordmarkLetter = {
  readonly letter: string
  readonly cx: number
  readonly weak: string
  readonly stem: string
  readonly fill: string
}

export const MARK = { width: 234, height: 42, letterWidth: 24, letterHeight: 30, gap: 6 } as const

export const LETTERS: readonly WordmarkLetter[] = [
  {
    letter: "L",
    cx: 12,
    weak: "M6 24H12V30H6Z",
    stem: "M0 6H6V36H0ZM6 30H24V36H6Z",
    fill: "var(--icon-base)",
  },
  {
    letter: "A",
    cx: 42,
    weak: "M36 15H48V18H36Z",
    stem: "M30 6H54V12H30ZM30 12H36V36H30ZM48 12H54V36H48ZM36 18H48V24H36Z",
    fill: "var(--icon-base)",
  },
  {
    letter: "R",
    cx: 72,
    weak: "M66 15H78V18H66Z",
    stem: "M60 6H84V12H60ZM60 12H66V36H60ZM78 12H84V24H78ZM66 18H78V24H66ZM72 24H78V27H72ZM75 27H81V30H75ZM78 30H84V36H78Z",
    fill: "var(--icon-base)",
  },
  {
    letter: "P",
    cx: 102,
    weak: "M96 15H108V18H96Z",
    stem: "M90 6H114V12H90ZM90 12H96V36H90ZM108 12H114V24H108ZM96 18H108V24H96Z",
    fill: "var(--icon-base)",
  },
  {
    letter: "C",
    cx: 132,
    weak: "M126 27H138V30H126Z",
    stem: "M120 6H144V12H120ZM120 12H126V36H120ZM126 30H144V36H126Z",
    fill: "var(--icon-strong-base)",
  },
  {
    letter: "O",
    cx: 162,
    weak: "M156 18H168V30H156Z",
    stem: "M150 6H174V12H150ZM150 12H156V36H150ZM168 12H174V36H168ZM156 30H168V36H156Z",
    fill: "var(--icon-strong-base)",
  },
  {
    letter: "D",
    cx: 192,
    weak: "M198 30H186V18H198V30Z",
    stem: "M198 12H186V30H198V12ZM204 36H180V6H198V0H204V36Z",
    fill: "var(--icon-strong-base)",
  },
  {
    letter: "E",
    cx: 222,
    weak: "M216 15H228V18H216Z",
    stem: "M210 6H234V12H210ZM210 12H216V36H210ZM216 18H228V24H216ZM216 30H234V36H216Z",
    fill: "var(--icon-strong-base)",
  },
]
