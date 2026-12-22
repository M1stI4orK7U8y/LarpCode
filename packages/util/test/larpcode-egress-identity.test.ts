import { describe, expect, test } from "bun:test"
import {
  canonicalEgressIdentity,
  isIpv6EgressIdentity,
  nextFreeReset,
} from "../src/larpcode-egress-identity.js"

describe("canonical egress identities", () => {
  test("keeps IPv4 addresses exact and canonicalizes IPv4-mapped IPv6 to IPv4", () => {
    expect(canonicalEgressIdentity("203.0.113.9")).toBe("203.0.113.9")
    expect(canonicalEgressIdentity(" 203.0.113.9 ")).toBe("203.0.113.9")
    expect(canonicalEgressIdentity("::ffff:203.0.113.9")).toBe("203.0.113.9")
    expect(isIpv6EgressIdentity("203.0.113.9")).toBe(false)
  })

  test("collapses IPv6 addresses to their canonical /64 prefix", () => {
    expect(canonicalEgressIdentity("2a09:bac5:509:2e6::4a:6f")).toBe("2a09:bac5:509:2e6::")
    expect(canonicalEgressIdentity("2A09:BAC5:0509:02E6:0000:0000:004A:008E")).toBe("2a09:bac5:509:2e6::")
    expect(canonicalEgressIdentity("2a09:bac5:50a:36e6::578:6")).toBe("2a09:bac5:50a:36e6::")
    expect(canonicalEgressIdentity("[2a09:bac5:509:2e6::4a:6f%eth0]")).toBe("2a09:bac5:509:2e6::")
    expect(isIpv6EgressIdentity("2a09:bac5:509:2e6::4a:6f")).toBe(true)
  })

  test("returns empty identity for empty or invalid input", () => {
    expect(canonicalEgressIdentity(undefined)).toBe("")
    expect(canonicalEgressIdentity(null)).toBe("")
    expect(canonicalEgressIdentity("")).toBe("")
    expect(canonicalEgressIdentity("not-an-ip")).toBe("")
    expect(canonicalEgressIdentity("999.1.1.1")).toBe("")
  })

  test("computes the daily reset at the next UTC midnight plus 65 minutes", () => {
    const beforeReset = Date.UTC(2026, 11, 22, 0, 30, 0)
    expect(nextFreeReset(beforeReset)).toBe(Date.UTC(2026, 11, 23, 1, 5, 0))
    const afterReset = Date.UTC(2026, 11, 22, 10, 0, 0)
    expect(nextFreeReset(afterReset)).toBe(Date.UTC(2026, 11, 23, 1, 5, 0))
  })
})
