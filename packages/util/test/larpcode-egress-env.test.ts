import { describe, expect, test } from "bun:test"
import { withoutProxyEnv } from "../src/larpcode-egress-env.js"

describe("tunnel child proxy-environment isolation", () => {
  test("strips uppercase, lowercase, and mixed-case proxy variables while preserving the rest", () => {
    const env = withoutProxyEnv({
      PATH: "C:/bin",
      LARPCODE_EGRESS_OWNER: "desktop",
      HTTPS_PROXY: "http://proxy.corp:3128",
      https_proxy: "http://proxy.corp:3128",
      HTTP_PROXY: "http://proxy.corp:3128",
      http_proxy: "http://proxy.corp:3128",
      ALL_PROXY: "socks5://127.0.0.1:1080",
      all_proxy: "socks5://127.0.0.1:1080",
      NO_PROXY: "api.cloudflareclient.com",
      no_proxy: "api.cloudflareclient.com",
      Https_Proxy: "http://mixed.corp:8080",
      No_Proxy: "localhost",
      EMPTY: undefined,
    })
    expect(env).toEqual({
      PATH: "C:/bin",
      LARPCODE_EGRESS_OWNER: "desktop",
    })
  })
})
