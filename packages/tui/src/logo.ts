// Foreground-only block art for the CLI splash and in-app banner. Every row is
// exactly 19 columns; `left` spells LARP (muted) and `right` spells CODE (base).
// Only full blocks and spaces are used, so no shadow/background cell tokens
// exist to misalign or highlight.
export const logo = {
  left: ["█     ██  ███  ███ ", "█    █  █ █  █ █  █", "█    ████ ███  ███ ", "████ █  █ █  █ █   "],
  right: [" ███  ██  ███  ████", "█    █  █ █  █ █   ", "█    █  █ █  █ ███ ", " ███  ██  ███  ████"],
}

// Compact 4-column, 4-row L mark. Consumers render `go.right.slice(1)` for the
// 3-row form (mini splash / narrow terminals).
export const go = {
  right: ["█   ", "█   ", "█   ", "████"],
}
