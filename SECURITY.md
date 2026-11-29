# Security policy

Unthrottle is a local DeepSeek Harness plugin. It runs inside the harness
process with the user's own privileges and talks to the provider endpoints the
user configured. There is no server component and no telemetry.

## Supported versions

The latest release on `main` receives security fixes. This repository ships
1.1.x at the time of writing.

## Reporting a vulnerability

The repository is private. Open a GitHub security advisory on
`koopmannleon19977-cmyk/dsh-unthrottle` or contact the maintainer directly.
Please do not open a public issue for a vulnerability in a future public
edition. Expect an acknowledgement within a few days.

## What the plugin stores

- **Credentials** live in the harness store `$DSH_HOME/.credentials.yaml`:
  OAuth grants under the `unthrottle/<provider>` records and BYOK keys under the
  descriptor's `auth.env` ref. The plugin writes through the same cross-process
  lock as the harness and never copies a key into a log, a status answer, a
  client report or a crash message. `bin/providers.mjs list` reports only
  where a key came from.
- **Local state** is counts and timestamps only:
  `$DSH_HOME/unthrottle-roi.json` (calls, tokens, priced value, cache hit rate),
  `$DSH_HOME/unthrottle-pool.json` (which member served, recent failovers) and
  `$DSH_HOME/unthrottle-client.json` (page reports; no prompt text). None of
  these files holds a token or a key.
- **OAuth refresh tokens** are bearer material. A copy of a single grant must
  not be used by two routes at once: the second refresh spends the first one's
  token. The plugin keeps one writable grant per provider and migrates older
  copies away.

## Permissions and local access

- Host routes under `/api/unthrottle/*` are owner routes: only the local
  authenticated page can call them. The status answer omits secrets by design.
- `$DSH_HOME/.credentials.yaml` should be readable only by the current user.
  On Windows, run `icacls "%USERPROFILE%\.dsh\.credentials.yaml" /inheritance:r
  /grant:r "%USERNAME%:F"` once; the plugin does not set an ACL itself.
- The plugin runs fixed helper programs only (a browser opener for sign-in and
  `reg query` to locate the ChatGPT-plan credential), never with
  user-controlled arguments. It loads no remote code and has no runtime
  dependencies.

## Provider terms

Two routes are policy-sensitive and stay off unless the user enables them:

- **Claude subscription** (`anthropic`): Anthropic's Usage Policy of
  2026-11-12 forbids routing requests through consumer plans and
  misrepresenting the client. The public edition ships without this route.
  Using it is the user's decision; the README states the risk.
- **Antigravity** (`antigravity`, `providers.antigravity.enabled: false`):
  Section 6 of the Antigravity terms forbids third-party clients and Google
  blocks accounts with `403 TOS_VIOLATION`.
- **Uncensored BYOK routes** (`yeta`, `abliteratedllm`) are plain API-key
  endpoints. The plugin adds no filter of its own; the provider's terms and
  the legal situation in the user's jurisdiction apply.

## Supply chain

The plugin has no runtime dependencies; `npm test` and the public build run
from the checkout. The CI workflow (`.github/workflows/ci.yml`) runs the suite
on Linux and Windows with Node 22 and 24 and enforces the coverage gate.
