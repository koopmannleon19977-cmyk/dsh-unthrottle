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
   first-chunk timeouts. Spent plan windows, or a plan with too few learned
   calls left, move a member to the back. A failure after the answer started
   is continued: complete tool calls end the step, otherwise the next ready
   member goes on from the shown text (`pool.continuation`).
5. Plan headers and the list price of each call teach what one percent of a
   plan window is worth; a request whose prompt cache misses names the segment
   that changed since the previous one (tools, system, messages), the tokens it
   rewrote and, from the lifetime the provider really wrote, whether the entry
   expired or was evicted. A fourth breakpoint on the previous user turn is a
   hypothesis about Anthropic's roughly 20-content-block lookback
   (`claudeSecondBreakpoint`, default on), not a measured saving; a
   `cache_control` 400 drops it for that account and model after one retry.
6. The turn ledger records route, member, failovers and the plan share per
   session for the turn tag under the answer; the share prices the cache write
   split the provider reported, or the asked TTL when it reported none.
7. The same intervals also carry the token classes of their calls (uncached
   input, cache read, 5m and 1h cache write, output, each weighted by the
   model's list input price and again at the classes' own list rates) in a
   second file, joined on the interval timestamp. `lib/meter.js` fits what the
   plan's meter weighs per class by nonnegative least squares with a seeded
   bootstrap on the older four fifths of the blocks, reports each class against
   its own list price, gates on a class cost share of 5 % and judges the held-out
   fifth: the meter has to win it by a tenth to take over and may lose by a tenth
   before it hands back. Plan share,
   calls-left count and pool parking follow those weights only while the meter
   predicts the window growth better than the list-price model; otherwise the
   list price weighs everything and the status names the model in use and why
   (see README, "Meter calibration"). `claudeMeterRouting: off` shows the meter
   without letting it steer: every routing figure stays on the API list price.
8. Anthropic's answer carries its own 5m/1h split of every cache write; the
   provider reads it (`cacheWriteSplit`) and passes it to the statistics in the
   usage `extra`, so the meter prices and weighs 5m and 1h writes by what the API
   really wrote, while the harness usage chunk stays free of the split.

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
| `$DSH_HOME/unthrottle-plan-rates.json` | per account and plan window: reading time, window growth and list-price dollars per interval, format 1 (14 days) |
| `$DSH_HOME/unthrottle-plan-features.json` | per account and plan window: the token-class sums of each interval at list input price and at the classes' list rates, plus the dominant family's input price, joined to the rates on the timestamp (14 days) |
| `$DSH_HOME/unthrottle-client.json` | page slot reports (ids, theme hint, no text) |
| `$DSH_HOME/.credentials.yaml` | grants (`unthrottle/<provider>`) and BYOK key refs |

## Twin (offline replay)

`node bin/twin.mjs` (`dsh-unthrottle twin`) reads `$DSH_HOME/sessions`
read-only and decodes each `session.v4.jsonl.zstd` frame by frame; it makes no
model call and no network request. `--until` is the snapshot time (default: the
start of the run). Every measured `assistant/message` becomes a request with its
prompt (uncached input + cache read + write), measured cache read and write, the
breaking events since the previous request (toolset change, compaction, model
switch, a shrunken prompt, idle gap) and the digest of its static prefix (tool
schemas plus system prompt); subagent sessions keep their parent and live
window, and a compaction summary is the background call whose usage the log
carries. `lib/twin/simulate.js` replays those requests under eight policies (P0
current, P1 all 1h, P2 all 5m, P3 retention on spawn, P4a/P4b earlier
compaction, P5 frozen toolset with the union cost, P5b the same freeze without
it) with one cache entry per conversation: the entry
holds the cacheable prompt, a live entry yields a read of the shorter prompt,
everything else is written, breaks rewrite the prompt, and uncached input is
priced at the input weight without ever being written. A learn half of the
sessions teaches the cross-session static prefix a first request can read, the
retained share after a compaction (a compaction without a measured read counts
as zero) and the share of its own prompt a summary call reads; a background call
with a purpose is a fresh prompt. P4 pays the summary call of every simulated
compaction at that measured share, P5 the tool union (a proxy, or an upper bound
without a learned prefix size) and P5b nothing (the lower bound), so the report
shows the tool policy as the span P5b..P5 and recommends none of it. Every
policy carries a learn and a holdout delta
against P0 and the table ranks by the holdout delta; a recommendation needs a
saving on both halves of at least two percentage points on the holdout, a
calibrated holdout replay and two non-empty halves, otherwise the report prints
the reason. Above 5 % error on reads or writes it prints the numbers without a
recommendation and shows the sensitivity of the P4 deltas to the summary read
share (0/1) and of the P0 calibration to the retained share (0/1); the residual
is attributed per cause and origin. `--weights live` belongs to the full edition: it prices the replay with the Claude plan meter's per-class multiples, and a build without that route has no meter to read, so the API list multipliers or a weights file are the only weights here.

## Testing and releases

`npm test` runs the `node:test` suite (more than 1000 tests), `npm run
coverage` enforces 90 % lines and 84 % branches plus per-file branch floors for
the pool, the hub adapter and the grant store and 90 % lines and 85 % branches
for the meter calibration and the 1h-write counter, and `npm run build:public`
produces the public edition without the Claude subscription route and its
identity; the build rewrites that edition's README and refuses a copy that still
carries the private install example, `link:`, `Claude Pro/Max` or `verified end
to end`. `scripts/typecheck.mjs` type-checks every module against
`tsconfig.json` with TypeScript 5.9.3 and Node's type definitions from npx (CI
runs it; `npm run typecheck` wraps it and falls back to a local TypeScript when
npx is offline). `scripts/ui-check.ps1` drives the page in a throwaway DSH
instance with fake providers and fake sign-in servers and writes screenshots.

Releases are tagged from `main`; the version in `package.json` and the page's
`VERSION` constant are kept equal by a test.
