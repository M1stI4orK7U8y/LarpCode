import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createCipheriv, scryptSync } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-backup-test-"))
const savedData = process.env.XDG_DATA_HOME
process.env.XDG_DATA_HOME = root

const backup = await import("@opencode/core/larpcode-backup")
const abliterated = await import("@opencode/core/larpcode-abliterated")
const settings = await import("@opencode/util/larpcode-settings")

const PASS = "correct horse battery"
const created: string[] = []

afterAll(() => {
  if (savedData === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = savedData
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  process.env.XDG_DATA_HOME = root
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
  abliterated.resetContent()
  abliterated.setProfile("auto")
  abliterated.setEnabled(false)
  for (const id of created.splice(0)) abliterated.deletePreset(id)
  fs.rmSync(abliterated.localProfilesDir(), { recursive: true, force: true })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function writeSettings(value: unknown) {
  const file = settings.filePath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value), "utf8")
}

function writeLocal(name: string, content: string) {
  const dir = abliterated.localProfilesDir()
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), content, "utf8")
}

function encryptPayload(payload: unknown, passphrase = PASS) {
  const salt = Buffer.alloc(16, 7)
  const iv = Buffer.alloc(12, 9)
  const params = { N: 1 << 14, r: 8, p: 1 }
  const cipher = createCipheriv("aes-256-gcm", scryptSync(passphrase, salt, 32, { N: params.N, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }), iv)
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()])
  return JSON.stringify({
    format: "larpcode-backup",
    version: 1,
    created: "2026-01-01T00:00:00.000Z",
    app: "larpcode",
    kdf: { name: "scrypt", ...params, salt: salt.toString("base64") },
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  })
}

describe("LarpCode encrypted backup", () => {
  test("exports and restores settings, Auto JB state, presets, and local drop-ins", () => {
    writeSettings({
      egress: "warp",
      autoRotate: false,
      autoRotateMaxPerHour: 12,
      forceTor: false,
      resumeAfterRotation: false,
      egressIdentity: true,
      autoJbCatalogUrl: "https://example.com/catalog.json",
      autoJbCatalogTtlHours: 3,
      unknownKey: "ignored",
    })
    const preset = abliterated.savePreset("Backed up", "preset instructions")
    created.push(preset.id)
    abliterated.setEnabled(true)
    abliterated.setProfile(preset.id)
    abliterated.setContent("custom override")
    writeLocal("dropin.md", "---\nid: local-one\nname: Local One\n---\nlocal instructions")

    const summary = backup.backupSummary()
    expect(summary.settings).toEqual({ egress: "warp", autoRotate: false, keys: 8 })
    expect(summary.autoJb).toEqual({ enabled: true, custom: true, presets: 1, localFiles: 1 })
    expect(summary.maxBytes).toBe(8 * 1024 * 1024)

    const createdBackup = backup.createBackup(PASS, new Date("2026-05-06T07:08:09.000Z"))
    expect(createdBackup.filename).toBe("larpcode-backup-2026-05-06.lcbak")
    expect(createdBackup.created).toBe("2026-05-06T07:08:09.000Z")
    expect(createdBackup.settings).toEqual({ egress: "warp", autoRotate: false, keys: 8 })
    expect(createdBackup.autoJb).toEqual({ enabled: true, custom: true, presets: 1, localFiles: 1 })
    expect(createdBackup.bytes).toBe(Buffer.byteLength(createdBackup.content, "utf8"))
    expect(createdBackup.content).not.toContain("preset instructions")
    expect(createdBackup.content).not.toContain("dropin.md")

    // Change all state, including adding a local drop-in that must be removed.
    writeSettings({ egress: "direct", autoRotate: true })
    abliterated.setContent("changed")
    abliterated.setEnabled(false)
    abliterated.deletePreset(preset.id)
    created.length = 0
    writeLocal("other.txt", "other instructions")

    const restored = backup.restoreBackup(createdBackup.content, PASS, Date.parse("2026-05-06T08:00:00.000Z"))
    expect(restored.settings).toEqual({ keys: 8, egress: "warp" })
    expect(restored.autoJb).toEqual({ enabled: true, presets: 1, localFiles: 1 })
    expect(restored.kept).toEqual([
      `larpcode-settings.json.before-restore-2026-05-06T08-00-00-000Z`,
      `larpcode-abliterated.json.before-restore-2026-05-06T08-00-00-000Z`,
    ])
    expect(fs.existsSync(path.join(path.dirname(settings.filePath()), restored.kept[0]!))).toBe(true)
    expect(fs.existsSync(path.join(path.dirname(abliterated.filePath()), restored.kept[1]!))).toBe(true)

    expect(settings.resolved()).toMatchObject({
      egress: "warp",
      autoRotate: false,
      autoRotateMaxPerHour: 12,
      resumeAfterRotation: false,
      egressIdentity: true,
      autoJbCatalogUrl: "https://example.com/catalog.json",
      autoJbCatalogTtlHours: 3,
    })
    expect(abliterated.enabled()).toBe(true)
    expect(abliterated.selection()).toBe(preset.id)
    expect(abliterated.content()).toBe("custom override")
    expect(abliterated.presets()).toHaveLength(1)
    expect(abliterated.presets()[0]).toMatchObject({ name: "Backed up", content: "preset instructions" })
    expect(fs.existsSync(path.join(abliterated.localProfilesDir(), "other.txt"))).toBe(false)
    expect(fs.readFileSync(path.join(abliterated.localProfilesDir(), "dropin.md"), "utf8")).toContain("local-one")
  })

  test("rejects short passphrases, wrong passphrases, damaged files, and unsupported KDFs", () => {
    expect(() => backup.createBackup("short")).toThrow("Passphrase must be at least 8 characters")
    expect(() => backup.openBackup("not json", PASS)).toThrow("That is not a LarpCode backup file")
    expect(() => backup.openBackup("{}", PASS)).toThrow("That is not a LarpCode backup file")

    const createdBackup = backup.createBackup(PASS)
    expect(() => backup.openBackup(createdBackup.content, "wrong passphrase")).toThrow(
      "Wrong passphrase, or the backup file is damaged",
    )
    const damaged = JSON.parse(createdBackup.content) as Record<string, unknown>
    damaged.tag = Buffer.alloc(16).toString("base64")
    expect(() => backup.openBackup(JSON.stringify(damaged), PASS)).toThrow(
      "Wrong passphrase, or the backup file is damaged",
    )
    const tampered = JSON.parse(createdBackup.content) as Record<string, unknown>
    ;(tampered.kdf as Record<string, unknown>).N = 1 << 20
    expect(() => backup.openBackup(JSON.stringify(tampered), PASS)).toThrow(
      "That backup uses settings this version does not support",
    )
  })

  test("validates encrypted payloads before restoring anything", () => {
    const valid = {
      kind: "larpcode-backup-payload",
      version: 1,
      settings: { egress: "direct" },
      autoJb: { enabled: false },
      autoJbLocal: {},
    }
    expect(backup.openBackup(encryptPayload(valid), PASS).settings).toEqual({ egress: "direct" })

    const cases: Array<[string, unknown, string]> = [
      ["__proto__", JSON.parse('{"kind":"larpcode-backup-payload","version":1,"settings":{"__proto__":{"polluted":true}},"autoJb":{},"autoJbLocal":{}}'), "The backup does not hold usable LarpCode settings"],
      ["bad catalog URL", { ...valid, settings: { autoJbCatalogUrl: "ftp://example.com/x" } }, "The backup does not hold usable LarpCode settings"],
      ["duplicate presets", { ...valid, autoJb: { presets: [{ id: "a", name: "A", content: "x" }, { id: "a", name: "B", content: "y" }] } }, "The backup contains duplicate Auto JB set ids"],
      ["too many presets", { ...valid, autoJb: { presets: Array.from({ length: 21 }, (_, i) => ({ id: `p${i}`, name: `P${i}`, content: "x" })) } }, "The backup holds too many Auto JB sets"],
      ["unsafe local name", { ...valid, autoJbLocal: { "../escape.md": "x" } }, "The backup does not hold usable Auto JB drop-ins"],
      ["bad local type", { ...valid, autoJbLocal: { "a.md": 5 } }, "The backup does not hold usable Auto JB drop-ins"],
      ["bad payload kind", { ...valid, kind: "other" }, "The backup does not hold usable LarpCode settings"],
    ]
    for (const [label, payload, message] of cases) {
      expect(() => backup.openBackup(encryptPayload(payload), PASS), label).toThrow(message)
    }

    // A failed restore must leave existing files untouched.
    writeSettings({ egress: "tor" })
    expect(() => backup.restoreBackup(encryptPayload(valid, PASS), "wrong passphrase")).toThrow()
    expect(settings.resolved().egress).toBe("tor")
  })

  test("ignores unknown settings keys and reports errors with HTTP status", () => {
    writeSettings({ egress: "tor", autoRotateMaxPerHour: -1, autoJbCatalogTtlHours: 999999, secret: "keep out" })
    const createdBackup = backup.createBackup(PASS)
    const payload = backup.openBackup(createdBackup.content, PASS)
    expect(payload.settings).toEqual({ egress: "tor" })
    const error = new backup.BackupError("bad", 413)
    expect(error.status).toBe(413)
    expect(error.name).toBe("BackupError")
  })
})
