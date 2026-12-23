#!/usr/bin/env bun
// Regenerates every committed LarpCode icon from the single 1024px mark in
// packages/ui/src/assets/brand/larpcode-mark.svg:
//
//   bun run script/generate-icons.ts
//
// Outputs:
//   packages/desktop/icons/{dev,beta,prod}/**  (desktop packaging + PWA/Android/iOS)
//   packages/ui/src/assets/favicon/**          (web favicon set)
//
// The generated files are committed, so packaging never needs these devDependencies.

import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Icns, IcnsImage } from "@fiahfy/icns"
import pngToIco from "png-to-ico"
import sharp from "sharp"

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const desktopDir = path.resolve(scriptDir, "..")
const repoDir = path.resolve(desktopDir, "../..")
const sourcePath = path.join(repoDir, "packages/ui/src/assets/brand/larpcode-mark.svg")
const desktopIconsDir = path.join(desktopDir, "icons")
const faviconDir = path.join(repoDir, "packages/ui/src/assets/favicon")

const channels = ["dev", "beta", "prod"] as const
const background = "#17181C"

const source = await readFile(sourcePath, "utf8")

// Variants derived from the same source SVG so every asset stays in lockstep.
const fullBleed = source.replace(/<rect[^>]*\/>/, `<rect width="1024" height="1024" fill="${background}"/>`)
const circular = source.replace(/<rect[^>]*\/>/, `<circle cx="512" cy="512" r="512" fill="${background}"/>`)
const foreground = source
  .replace(/<rect[^>]*\/>\s*/, "")
  .replace(/<path([^>]*)\/>/, `<g transform="translate(512 512) scale(0.68) translate(-512 -512)"><path$1/></g>`)

const roundedPng = await sharp(Buffer.from(source), { density: 384 }).resize(1024, 1024).png().toBuffer()
const fullBleedPng = await sharp(Buffer.from(fullBleed), { density: 384 }).resize(1024, 1024).png().toBuffer()
const circularPng = await sharp(Buffer.from(circular), { density: 384 }).resize(1024, 1024).png().toBuffer()
const foregroundPng = await sharp(Buffer.from(foreground), { density: 384 }).resize(1024, 1024).png().toBuffer()

async function resize(png: Buffer, size: number) {
  return sharp(png).resize(size, size, { kernel: "lanczos3" }).png().toBuffer()
}

async function emit(file: string, data: Buffer | string) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, data)
}

async function emitPng(file: string, png: Buffer, size: number) {
  await emit(file, await resize(png, size))
}

async function emitIco(file: string, png: Buffer, sizes = [16, 24, 32, 48, 64, 128, 256]) {
  const buffers = await Promise.all(sizes.map((size) => resize(png, size)))
  await emit(file, await pngToIco(buffers))
}

async function emitIcns(file: string, png: Buffer) {
  const icns = new Icns()
  const types: [Parameters<typeof IcnsImage.fromPNG>[1], number][] = [
    ["icp4", 16],
    ["icp5", 32],
    ["icp6", 64],
    ["ic07", 128],
    ["ic08", 256],
    ["ic09", 512],
    ["ic10", 1024],
    ["ic11", 32],
    ["ic12", 64],
    ["ic13", 256],
    ["ic14", 512],
  ]
  for (const [osType, size] of types) {
    if (!Icns.supportedIconTypes.some((entry) => entry.osType === osType && entry.format === "PNG")) continue
    icns.append(IcnsImage.fromPNG(await resize(png, size), osType))
  }
  await emit(file, icns.data)
}

const androidDensities = [
  { name: "mdpi", launcher: 48, foreground: 108 },
  { name: "hdpi", launcher: 72, foreground: 162 },
  { name: "xhdpi", launcher: 96, foreground: 216 },
  { name: "xxhdpi", launcher: 144, foreground: 324 },
  { name: "xxxhdpi", launcher: 192, foreground: 432 },
] as const

const iosIcons: [string, number][] = [
  ["AppIcon-20x20@1x.png", 20],
  ["AppIcon-20x20@2x-1.png", 40],
  ["AppIcon-20x20@2x.png", 40],
  ["AppIcon-20x20@3x.png", 60],
  ["AppIcon-29x29@1x.png", 29],
  ["AppIcon-29x29@2x-1.png", 58],
  ["AppIcon-29x29@2x.png", 58],
  ["AppIcon-29x29@3x.png", 87],
  ["AppIcon-40x40@1x.png", 40],
  ["AppIcon-40x40@2x-1.png", 80],
  ["AppIcon-40x40@2x.png", 80],
  ["AppIcon-40x40@3x.png", 120],
  ["AppIcon-512@2x.png", 1024],
  ["AppIcon-60x60@2x.png", 120],
  ["AppIcon-60x60@3x.png", 180],
  ["AppIcon-76x76@1x.png", 76],
  ["AppIcon-76x76@2x.png", 152],
  ["AppIcon-83.5x83.5@2x.png", 167],
]

const windowsTiles: [string, number][] = [
  ["Square30x30Logo.png", 30],
  ["Square44x44Logo.png", 44],
  ["Square71x71Logo.png", 71],
  ["Square89x89Logo.png", 89],
  ["Square107x107Logo.png", 107],
  ["Square142x142Logo.png", 142],
  ["Square150x150Logo.png", 150],
  ["Square284x284Logo.png", 284],
  ["Square310x310Logo.png", 310],
]

for (const channel of channels) {
  const dir = path.join(desktopIconsDir, channel)
  await rm(dir, { recursive: true, force: true })

  const standard: [string, number][] = [
    ["32x32.png", 32],
    ["64x64.png", 64],
    ["128x128.png", 128],
    ["128x128@2x.png", 256],
    ["dock.png", 256],
    ["icon.png", 512],
    ["StoreLogo.png", 50],
  ]

  for (const [name, size] of [...standard, ...windowsTiles]) {
    await emitPng(path.join(dir, name), roundedPng, size)
  }

  await emitIco(path.join(dir, "icon.ico"), roundedPng)
  await emitIcns(path.join(dir, "icon.icns"), roundedPng)

  for (const [name, size] of iosIcons) {
    await emitPng(path.join(dir, "ios", name), fullBleedPng, size)
  }

  for (const density of androidDensities) {
    const base = path.join(dir, "android", `mipmap-${density.name}`)
    await emitPng(path.join(base, "ic_launcher.png"), roundedPng, density.launcher)
    await emitPng(path.join(base, "ic_launcher_round.png"), circularPng, density.launcher)
    await emitPng(path.join(base, "ic_launcher_foreground.png"), foregroundPng, density.foreground)
  }

  await emit(
    path.join(dir, "android/mipmap-anydpi-v26/ic_launcher.xml"),
    `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
  <foreground android:drawable="@mipmap/ic_launcher_foreground"/>
  <background android:drawable="@color/ic_launcher_background"/>
</adaptive-icon>
`,
  )
  await emit(
    path.join(dir, "android/values/ic_launcher_background.xml"),
    `<?xml version="1.0" encoding="utf-8"?>
<resources>
  <color name="ic_launcher_background">${background}</color>
</resources>
`,
  )
}

// Web favicons and manifest icons.
await emit(path.join(faviconDir, "favicon.svg"), source)
await emit(path.join(faviconDir, "favicon-v3.svg"), source)
await emitIco(path.join(faviconDir, "favicon.ico"), roundedPng)
await emitIco(path.join(faviconDir, "favicon-v3.ico"), roundedPng)
await emitPng(path.join(faviconDir, "favicon-96x96.png"), roundedPng, 96)
await emitPng(path.join(faviconDir, "favicon-96x96-v3.png"), roundedPng, 96)
await emitPng(path.join(faviconDir, "apple-touch-icon.png"), fullBleedPng, 180)
await emitPng(path.join(faviconDir, "apple-touch-icon-v3.png"), fullBleedPng, 180)
await emitPng(path.join(faviconDir, "web-app-manifest-192x192.png"), fullBleedPng, 192)
await emitPng(path.join(faviconDir, "web-app-manifest-512x512.png"), fullBleedPng, 512)
await emit(
  path.join(faviconDir, "site.webmanifest"),
  `${JSON.stringify(
    {
      name: "LarpCode",
      short_name: "LarpCode",
      id: "/",
      start_url: "/",
      scope: "/",
      icons: [
        {
          src: "/web-app-manifest-192x192.png",
          sizes: "192x192",
          type: "image/png",
          purpose: "maskable",
        },
        {
          src: "/web-app-manifest-512x512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
      ],
      theme_color: background,
      background_color: background,
      display: "standalone",
    },
    null,
    2,
  )}\n`,
)

console.log(`Generated LarpCode icons from ${path.relative(repoDir, sourcePath)}`)
