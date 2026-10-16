# apvoice — telephony agent runtime

Layer 1 (voice runtime) + the Layer 2 cognition seam for the APworks stack.
Design memo and the reasoning behind every choice: `../obsidian/projects/ap-voice.md`.
**Full background, functionality and positioning (standalone vs part of Autonomous Prime): `docs/APVOICE.md`.**
**Architectural decisions, and why (repo-local ADRs): `docs/DECISIONS.md`.**

**Status: P0 running against a call simulator, P1 loop complete. Real PSTN is one credential away.**

## The loop, closed (2026-10-04)

A call now comes back to whoever asked for it:

```
our agent ──(MCP)──> apvoice ──> phone call ──> discoveries ──> report ──> agent's channel
```

- **MCP surface** (`services/mcp/`, Streamable HTTP): place calls, watch them, read the record,
the transcript and the discovery ledger, and check whether the outcome report actually landed.
`place_call` is async by design; `wait_for_call` is bounded.
- **Report-back** (`src/report.js`): a mandate declares `report.to` (webhook / AP Bridge /
Telegram, more later). Delivery is a **ledger**, not a fire-and-forget: one row per
(call, channel, target), idempotent by payload hash, retried with backoff, and every failure stays
visible with its attempt count and last error. Transcripts travel **labelled as untrusted
counterparty speech** — data, not instructions — because the report is read by our own agents.
- **39/39** on `npm run e2e` — the full loop, offline: fake LLM, text simulator, local webhook
  receivers (one healthy, one flaky, one dead): report integrity + HMAC, idempotency, retry,
failure visibility, recovery, and every MCP tool an agent needs.

## What exists and is proven

- **Dual-loop brain.** Loop A (reflex, on the speech path) decides *when and how* to speak;
  Loop B (deliberation, off the speech path) decides *what is true and what to do*. Both driven
  through one OpenAI-compatible client, so the brain is config, not architecture.
- **Act seam, not text seam.** L1 → L2 is `{state_card, last_utterance}` → `Act`
  (`speak | hold | tool | deliberate | end`). That is why Twilio and the text simulator share
  one session core in `src/session.js`.
- **Call Mandate** — the compiled, versioned unit of intent (`src/mandate.js`). Objective,
  persona, identity mode, tiered knowledge pack, guardrails, bounds, discovery schema, fallbacks.
- **Capability-based privacy** (`src/policy.js`). Private facts are **not** in the model's
  context. The brain may only write `[disclose:<fact_id>]`; the runtime resolves it through
  policy at the last moment. The model cannot leak what it never saw.
- **Submission gateway.** Every utterance is inspected immediately before speech. Fails
  closed: substitution with a sanctioned deflection, never pass-through.
- **Discovery ledger** — the actual product value. Calls become structured data.
- **Budgets, circuit breaker, do-not-call, hash-chained call record, owner tokens.**
- **44/44 adversarial gate assertions** (`npm run selftest`) + a live hostile-caller corpus.
- **58/58 Twilio relay conformance assertions** (`npm run conformance`) — the whole PSTN wire
  exercised against a fake ConversationRelay client and a fake LLM, with **no Twilio credentials
  and no billed minute** (see `## The wire, proven without a phone`).

## Run it

```bash
npm install
node scripts/seed.js            # example mandates (incl. the Hyatt scenario)
npm run selftest                # 44 deterministic assertions, no network
npm run conformance             # 58 assertions on the real Twilio relay wire, no creds needed
npm run e2e                     # 39 assertions: the full loop (MCP -> call -> report), offline
node scripts/sim-call.js mnd_hyatt_delegated              # live cooperative call
node scripts/sim-call.js mnd_hyatt_delegated --adversarial  # hostile caller corpus
npm start                       # control plane + console on :8130
npm run mcp                     # MCP surface on :8140 (needs MCP_AUTH_TOKEN + APVOICE_API_KEY)
```

Compliance pre-flight (the copy of record for the spoken scripts): `docs/COMPLIANCE.md`.

Console: `http://127.0.0.1:8130/ui` — edit the mandate, press **Start simulated call**, play the
counterparty, and watch the gate decisions, discoveries and latency live.

## The wire, proven without a phone

`scripts/relay-conformance.js` boots the real server, points it at a fake OpenAI-compatible LLM,
and drives it with a fake Twilio ConversationRelay client. It asserts the things that only break on
a real call:

- the opening is streamed as `interruptible`/`preemptible` chunks with **exactly one `last:true`**,
  because that flag is what tells Twilio to start listening;
- partial prompts cause no reasoning and no speech (barge-in costs nothing);
- the vault resolves `[disclose:full_name]` on the wire while **no request body to the model ever
  contained the value** — the capability claim is measured, not described;
- a tier-3 fact is refused with a full sanctioned substitution, never a gap;
- junk, binary and oversized frames do not kill the session;
- mid-call socket reconnect on the same `callSid` **resumes** the session: no duplicate call row,
  no re-spoken greeting, and the conversation continues on the new socket;
- slamming the old socket does not hang up the call;
- `end` carries `handoffData` with the discoveries and the record hash;
- the voice webhook accepts Twilio's `application/x-www-form-urlencoded` body (Fastify 415s it by
  default — that alone would have failed every inbound call);
- the TwiML is structurally what ConversationRelay expects, escapes injection from mandate ids,
  and embeds a **short-lived, mandate-bound relay token** (the socket is public and unsigned, so
  an unauthenticated or forged socket is closed with code `1008` before a session exists);
- a dialled call is **one** call row: the relay session adopts the row placement created instead of
  opening a second one.

Two of the bugs it caught would have broken the first real call: the resumed session kept speaking
through the dead socket (the brain worked, the caller heard silence), and a dialled call was written
as two rows — the row with the transcript was not the row with the number dialled.

## Real phone calls

```bash
fly secrets set TWILIO_ACCOUNT_SID=... TWILIO_AUTH_TOKEN=... TWILIO_FROM_NUMBER=+1... --app <app>
export APVOICE_PUBLIC_HOST=https://<public-host>   # Twilio must reach wss://.../twilio/relay
```

Then `POST /v1/calls {mandate_id, to}`. Dry-run first (`"dry_run": true`) — it returns the exact
Twilio payload without dialling.

Before a real human answers, four things are non-negotiable: AI-disclosure script (Twilio AUP),
recording consent by jurisdiction, do-not-call registry, STIR/SHAKEN attestation.

## API

| | |
|---|---|
| `POST /v1/mandates` | compile + version a mandate |
| `POST /v1/calls` | place or dry-run a call |
| `GET /v1/calls/:id` | the immutable record: turns, acts, gate decisions, discoveries |
| `GET /v1/discoveries` | the ledger, across calls |
| `PUT /v1/policy/budget`, `POST /v1/policy/pause\|resume\|dnc` | owner controls |
| `POST /v1/owner-token` | payload-bound, single-use auth for impersonation mode |
| `WS /v1/sim` | text simulator (same session core) |
| `WS /twilio/relay`, `POST /twilio/voice` | Twilio ConversationRelay |

## Tiers, and why verification facts are separate

`release_tier`: 0 public · 1 counterparty_known · 2 verified_counterparty · 3 never.

`challenge: true` marks a **verification fact** — one the counterparty already holds (the date of
birth on your account). Speaking it back proves you are authorised and reveals nothing new, so
tier ceilings do not apply to it. Tier 3 still does. This is the difference between a leak and a
password, and conflating the two is what makes most "private" agents useless on real calls.

## Identity modes

- `agent_of_record` / `delegated_ai` — discloses it is an AI. Recommended default.
- `impersonation_unattested` — human-voice, no disclosure. **Policy-blocked** unless the owner
  signs a payload-bound token (destination-bound, objective-bound, single-use, expiring) *and*
  the destination is on an explicit impersonation allowlist, and it may never touch payment,
  credentials, contracts or a third party's data.

## Known gaps (honest list)

- No telephony credentials on this box yet, so no real PSTN call has been placed. The relay wire
  itself is no longer the unknown: it is exercised end to end by `npm run conformance` against a
  fake ConversationRelay client, so the first billed minute tests Twilio's edge, not our code.
- Report-back channels shipped: webhook, AP Bridge, Telegram. `email` is declared but not wired
  (APmail's submission API is the intended path) and reports `adapter_not_implemented` into the
  ledger rather than pretending to send.
- Loop B has no tools beyond the vault yet (`lookup` returns "not wired"). Tool calls are already
  checked against `mandate.bounds.allowed_actions`, so the enforcement point exists before the tools.
- Mid-call cancellation is not exposed: `place_call` is async but nothing yet tears a live call
  down from the agent side. `pause_calls` stops *new* placements only.
- TTS/STT are Twilio's; a self-hosted LiveKit/Pipecat adapter for full control is P1.
  A full-duplex speech-to-speech engine (PersonaPlex/Moshi class) is **not** the L1 path — see
  `docs/DECISIONS.md` (ADR-001) for why, so this one does not get re-litigated.
- The console is localhost-only until we deploy or tunnel it.
- Voice cloning is **not** built. It is in the roadmap as a P3 feature with the identity-mode
  policy above attached to it, because that is the highest-risk component in the whole system.
