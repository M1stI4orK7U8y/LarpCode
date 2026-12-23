// Shared LarpCode egress rotation cap. The rolling hour cap persists in the
// user data directory and is locked so a restart or second server instance
// cannot reset it.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { larpcodeDataDir, sleep } from "./larpcode-egress-state.js"

export type RotationReservation =
  | { readonly ok: true; readonly used: number; readonly limit: number }
  | { readonly ok: false; readonly used: number; readonly limit: number; readonly retryAfterMs: number }

function limitFile(): string {
  return join(larpcodeDataDir(), "egress", "rotations.json")
}

function lockFile(): string {
  return `${limitFile()}.lock`
}

async function acquireLock(timeoutMs = 5_000): Promise<(() => void) | undefined> {
  const file = lockFile()
  mkdirSync(dirname(file), { recursive: true })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const fd = openSync(file, "wx")
      writeFileSync(fd, String(process.pid))
      closeSync(fd)
      return () => {
        try {
          rmSync(file, { force: true })
        } catch {
          /* ignore */
        }
      }
    } catch {
      await sleep(50)
    }
  }
  return undefined
}

function readTimestamps(now: number): number[] {
  try {
    const raw = JSON.parse(readFileSync(limitFile(), "utf8")) as unknown
    const list = Array.isArray(raw) ? raw : ((raw as { timestamps?: unknown } | null)?.timestamps ?? [])
    if (!Array.isArray(list)) return []
    const cutoff = now - 3_600_000
    return list.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > cutoff)
  } catch {
    return []
  }
}

export async function reserveRotation(limit: number, now = Date.now()): Promise<RotationReservation> {
  const max = Math.max(1, Math.floor(limit))
  const release = await acquireLock()
  if (!release) return { ok: false, used: 0, limit: max, retryAfterMs: 5_000 }
  try {
    const timestamps = readTimestamps(now)
    if (timestamps.length >= max) {
      const oldest = Math.min(...timestamps)
      return { ok: false, used: timestamps.length, limit: max, retryAfterMs: Math.max(0, oldest + 3_600_000 - now) }
    }
    timestamps.push(now)
    mkdirSync(dirname(limitFile()), { recursive: true })
    writeFileSync(limitFile(), JSON.stringify({ timestamps }, null, 2), "utf8")
    return { ok: true, used: timestamps.length, limit: max }
  } finally {
    release()
  }
}

export function rotationTimestamps(now = Date.now()): number[] {
  return readTimestamps(now)
}

export function resetRotationLimit(): void {
  try {
    if (existsSync(limitFile())) rmSync(limitFile(), { force: true })
  } catch {
    /* ignore */
  }
}
