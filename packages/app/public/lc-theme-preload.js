;(function () {
  var legacy = {
    aurora: "slate",
    neon: "slate",
    prism: "slate",
    vapor: "slate",
    midnight: "slate",
    frost: "slate",
    ink: "graphite",
    obsidian: "graphite",
    phosphor: "graphite",
    forest: "graphite",
    clear: "graphite",
    ember: "espresso",
    oxblood: "espresso",
    linen: "paper",
    sakura: "porcelain",
    lavender: "porcelain",
    sand: "porcelain",
    cloud: "mist",
    mint: "mist",
    lagoon: "mist",
  }
  var kits = {
    graphite: { family: "dark", bg: "#101214" },
    slate: { family: "dark", bg: "#0d151c" },
    espresso: { family: "dark", bg: "#19120d" },
    paper: { family: "light", bg: "#f8f7f3" },
    porcelain: { family: "light", bg: "#fbf8f3" },
    mist: { family: "light", bg: "#f2f8fc" },
  }
  var stored = localStorage.getItem("larpcode:theme")
  if (!stored) stored = localStorage.getItem("opencode-theme-id")
  var id = String(stored || "graphite").replace(/^larpcode-/, "")
  if (!kits[id]) id = legacy[id] || "graphite"
  var kit = kits[id]
  var themeId = "larpcode-" + id

  document.documentElement.dataset.theme = themeId
  document.documentElement.dataset.colorScheme = kit.family
  document.documentElement.dataset.larpTheme = id
  document.documentElement.dataset.larpAppearance = kit.family
  document.documentElement.style.colorScheme = kit.family
  document.documentElement.style.backgroundColor = kit.bg

  // Keep the vendor theme machine on the same kit so it does not load a
  // bundled theme and paint it before the app registers the curated one.
  try {
    localStorage.setItem("opencode-theme-id", themeId)
    localStorage.setItem("opencode-color-scheme", kit.family)
    localStorage.setItem("larpcode:theme", id)
  } catch (error) {}

  var metas = document.querySelectorAll("meta[name='theme-color']")
  if (metas.length > 0) metas[0].setAttribute("content", kit.bg)
})()
