# Third-party notices

LarpCode is an independent community project built on OpenCode and olliEcode.
It also downloads or bundles third-party binaries and talks to third-party
services. This file lists those components and where to find their terms.

## OpenCode (MIT)

LarpCode is a community fork of [OpenCode](https://github.com/anomalyco/opencode). Credit for the original custom
features and ideas goes to the olliEcode authors. OpenCode, olliEcode, and this
repository's source code are available under the MIT License.

```text
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The repository's own license text is in [LICENSE](./LICENSE).

## wireproxy v1.1.3 (ISC)

LarpCode's app-scoped WARP mode uses [wireproxy](https://github.com/windtf/wireproxy)
(userspace WireGuard client with local HTTP CONNECT and SOCKS5 listeners).
wireproxy is either bundled by a package or downloaded from the pinned
v1.1.3 release and verified by SHA-256 before use.

```text
Copyright (c) 2026 Tsz Fung Wong <im@windtfw.com>

Permission to use, copy, modify, and distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

## wgcf v2.3.1 (MIT)

LarpCode's app-scoped WARP mode uses [wgcf](https://github.com/ViRb3/wgcf) to
register a Cloudflare WARP identity and generate its WireGuard profile. wgcf is
either bundled by a package or downloaded from the pinned v2.3.1 release and
verified by SHA-256 before use.

```text
MIT License

Copyright (c) 2020 ViRb3

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Kilo Free gateway (LarpCode Free)

LarpCode Free is a built-in keyless provider that sends requests to Kilo's
public gateway at `https://api.kilo.ai/api/gateway` using the
`kilo-auto/free` route. LarpCode does not operate this service; Kilo controls
availability, limits, and data handling. Prompts sent through LarpCode Free may
be logged by Kilo and used to improve their services, and the provider is not
suitable for production or sensitive data work.

- Kilo Terms of Service: <https://kilo.ai/terms>
- Kilo Privacy Policy: <https://kilo.ai/privacy>
- Kilo gateway documentation: <https://kilocode.ai/docs/gateway>

## Other bundled third-party binaries

- **Tor Expert Bundle** (v16.0.1) — app-owned Tor tunnels. Tor is distributed
  under the BSD 3-Clause license by the Tor Project; the license and attribution
  files are included in the Tor Expert Bundle and at
  <https://www.torproject.org/>.
- **curl-impersonate** (v2.3.2, lexiforest fork) — TLS-fingerprint transport
  for `opencode.ai` requests. Distributed under the MIT License,
  Copyright (c) 2026 curl_cffi developers:
  <https://github.com/lexiforest/curl-impersonate>.
- **Electron** and other npm dependencies — see the respective package
  licenses in `node_modules` and the Electron license at
  <https://github.com/electron/electron/blob/main/LICENSE>.

Cloudflare WARP, Cloudflare, Kilo, OpenCode, olliEcode, and all other product
names and trademarks belong to their respective owners.
