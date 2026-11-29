# Unthrottle, in detail

![Unthrottle cockpit: provider tiles, a failover chain and plan quota bars](preview.svg)

Unthrottle registers one LLM adapter on the DeepSeek Harness seam and turns the
subscriptions and API keys a user already pays for into ordinary harness routes.

## How a request moves

1. DSH picks the route `anthropic`, `xai`, a BYOK provider id, or `pool/<id>`.
2. The adapter resolves credentials:
   - subscription routes use the `unthrottle/<provider>` grant in
     `$DSH_HOME/.credentials.yaml`, refreshed under the harness lock shortly
     before expiry;
   - BYOK routes read the descriptor's `auth.env` ref from the same store, then
     the process environment.
3. The provider module builds the wire request (Messages, Responses, chat
   completions or Gemini contents), streams it, and returns the harness chunk
   vocabulary. Usage and rate-limit headers feed the cockpit without logging
   prompt text.
4. A `pool` route walks its members in order, pins a session to the member that
   served its last turn, and fails over on auth, rate-limit, transport and
   first-chunk timeouts. Spent plan windows move a member to the back.
5. The turn ledger records route, member and failovers per session for the turn
   tag under the answer.

## Provider descriptors

`providers.d/*.yml` is the declarative registry. Each file names the provider,
one of four protocol families, the base URL, where the key comes from, model
metadata and chat quirks. Descriptors carry no secrets and no code; a user file
in `$DSH_HOME/providers.d` with the same id replaces the bundled one.

The coding plans (`zai-coding`, `zhipu-coding`) need an explicit `hub.optIn`
because their terms restrict third-party clients. Antigravity has its own
switch, `providers.antigravity.enabled`, because its preset carries a separate
policy.

## The cockpit page and slots

`client.js` is one Web module, built from `lib/cockpit/ui/*.js` by
`scripts/build-client.mjs`, with three visible parts:

- provider cards (key state, sign-in, Doctor, reset cooldowns),
- the pool chain and plan quota bars, plus the ROI card with cache hit rate,
- chat slots: a model label, a turn tag under the answer, and the quota notice
  (`shell.quota-notice`, with a `conversation.session.panel.section` fallback
  for newer DSH releases).

The page polls one shared status snapshot, reports which slots mounted, and
renders through a crash guard.

## Local state

| File | Holds |
|---|---|
| `$DSH_HOME/unthrottle-roi.json` | calls, tokens, priced value and cache hit rate per provider and month |
| `$DSH_HOME/unthrottle-pool.json` | serving member and recent failovers per pool |
| `$DSH_HOME/unthrottle-client.json` | page slot reports (ids, theme hint, no text) |
| `$DSH_HOME/.credentials.yaml` | grants (`unthrottle/<provider>`) and BYOK key refs |

## Testing and releases

`npm test` runs the `node:test` suite (more than 590 tests), `npm run coverage`
enforces 90 % lines and 80 % branches, and `npm run build:public` produces the
public edition without the Claude subscription route and its identity; the build
rewrites that edition's README and refuses a copy that still carries the private
install example, `link:`, `Claude Pro/Max` or `verified end to end`. `npm run
typecheck` is a narrow local check: it compiles five hand-picked modules
(`lib/cockpit/roi.js`, `lib/cockpit/prices.js`, `lib/cockpit/turns.js`,
`lib/hub/pool.js`, `lib/alerts.js`) against a locally installed TypeScript 5.9 through
`scripts/typecheck.ps1`; it is not part of CI and not a project-wide type check.
`scripts/ui-check.ps1` renders the page in a running DSH instance for visual
checks.

Releases are tagged from `main`; the version in `package.json` and the page's
`VERSION` constant are kept equal by a test.
