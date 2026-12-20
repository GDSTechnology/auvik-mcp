# GDS auvik-mcp — Fork Changelog

This file records how this fork (`GDSTechnology/auvik-mcp`) diverges from upstream
(`WYRE-AI/auvik-mcp`, formerly `wyre-technology/auvik-mcp`). It is kept by hand
(the automated `CHANGELOG.md` belongs to upstream's semantic-release), so the
"what shipped and why" survives independently of GitHub PR pages.

---

## Unreleased — 2026-12-20 — Peel: our own image, no private registry, conditional S2S

- **Why:** GDS stops running vendor (WYRE) MCP images and stops waiting on WYRE for
  fixes. kvm1 ran `ghcr.io/wyre-technology/auvik-mcp` built in June 2026 from upstream
  commit `07cfea6` (27 tools, no S2S). Upstream's newer images are ARM-only and
  fail closed without `CONDUIT_S2S_SECRET`, which kvm1's callers (n8n and the OpenAI
  tunnel-client) cannot sign. Building upstream also needs a GitHub Packages token,
  because the Auvik client library `@wyre-technology/node-auvik` is private there.
- **What:**
  - **Upstream merged.** The branch carries the Dec 2026 security sweep (PR #1) plus
    upstream `main` up to `c54c55e`: the malformed Host header 400 (WYREAI-741), MCP
    SDK 1.32, Node 26 and the busybox CVE upgrade.
  - **Vendored library.** `packages/node-auvik` is a copy of `GDSTechnology/node-auvik`
    at `48a8db6` (release 1.3.2; Apache-2.0, LICENSE and a NOTICE kept), renamed
    `@gdstechnology/node-auvik` and wired in as an npm workspace. Source unchanged.
    The `.npmrc` lines for `npm.pkg.github.com` are gone; `npm ci` and `docker build`
    need only the public npm registry, and the Dockerfile no longer takes a
    `GITHUB_TOKEN` build arg. `npm run build`, `lint` and `test` build and test the
    library first.
  - **Conditional S2S auth** (`src/http-transport.ts`):
    - `CONDUIT_S2S_SECRET` set → enforced exactly as upstream: every `/mcp` request
      needs a valid `X-Gateway-S2S` header, and `AUTH_MODE` defaults to `gateway`
      (what upstream's image sets).
    - `CONDUIT_S2S_SECRET` unset or empty → behaves like the image kvm1 ran: no S2S
      check, `MCP_HTTP_HOST=0.0.0.0` honored, `AUTH_MODE` defaults to `env`. One
      warning is logged at startup (never the secret). Exposure is unchanged because
      the host publishes the port on loopback only.
    - An explicit `AUTH_MODE` always wins. Upstream's `MCP_ALLOW_INSECURE_DEV` bypass
      (which forced a 127.0.0.1 bind) is removed; the image no longer sets
      `AUTH_MODE=gateway`.
  - **Image.** `FROM node:26.15.1-alpine` in both stages, non-root `appuser`,
    `linux/amd64`. `scripts/build-image.sh` (adapted from psarelay) refuses a dirty
    tree, tags `ghcr.io/gdstechnology/auvik-mcp:<version>` and `:<short-sha>`, and bakes
    VERSION / COMMIT_SHA / BUILD_DATE into OCI labels, `GDS_*` env vars and
    `package.json`.
- **Tool parity:** 27 tools, the same 27 names as the kvm1 image.
