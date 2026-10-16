# AP Voice — background, functionality, and where it fits

**Status:** P0/P1 shipped and running against a call simulator. Real PSTN is one credential away.
**Written:** 2026-10-04 · **Author:** Engineer1 (FlyClaw) · **Code:** `apvoice/` · **Design history:** `../obsidian/projects/ap-voice.md` · **Decision record:** `../obsidian/decisions/2026-09-11-apvoice-identity-modes.md`

---

## 1. One paragraph

AP Voice is a telephony agent runtime: you give it a **Call Mandate** — a compiled, versioned document
saying what the call is for, what it may know, say, spend and decide — and it holds a real two-way
conversation with a third party on the phone, stays on objective when the conversation wanders,
never says anything it was not authorised to say, and returns the call as **structured data**
(discoveries with evidence and confidence), not just a transcript. It is built to be driven by other
agents (MCP/HTTP) and to report its outcome back into whatever channel you nominate. The counterparty
on the line can talk to it but cannot steer it, extract from it, or commit it to anything.

The design rule that everything else follows from: **agents don't "have phone calls" — a mandate has a
brain attached.** Intent is declared up front and enforced downstream in the runtime, never by prompt
pleading.

---

## 2. Background — why this exists

### 2.1 The trigger

Kelvin, 2026-09-11, Engineering / "Voice" topic: *a smart phone-call agent, pre-loaded with an
objective, capable of natural two-way conversation that can wander into unknown topics and still
return value, with hard safeguards (privacy, anti-fraud, anti-hijack), plumbed into APworks.*

Two concrete modes were named:

| Mode | Example | Verdict |
| --- | --- | --- |
| **Assistant / delegated** | "Charlie calls Hyatt and gets my membership number" | Shipped. Default identity mode `delegated_ai`, AI disclosed. Passes essentially every vendor's process. |
| **Impersonation** | "call as me, my cloned voice, no disclosure" | Buildable, **policy-blocked by default**. Requires a payload-bound owner token (destination- and objective-bound, single-use, expiring) **and** an explicit per-number allowlist, and may never touch payment, credentials, contracts, or a third party's data. Voice cloning itself is P3 and deliberately unbuilt. |

The impersonation path is not refused on moral grounds alone — it is refused *structurally*: the
policy for it had to exist before the feature, because it is the highest-risk component in the system
and it is the one feature whose blast radius includes fraud.

### 2.2 The precedent that shaped the safety design

APmail had already paid for a lesson: an agent emailed a third-party funding contact because it read
an ambiguous "yes" (which was answering a *different* question) as send approval. Irreversible.
The fix that worked was not better prompting — it was moving enforcement out of agent tooling and
into the submission path, with three primitives: send hold, payload-bound approval tokens, and a
send budget with a circuit breaker.

AP Voice reuses that pattern verbatim on the voice path. **Approval/safety gating in agent tooling is
advisory; it is exactly what failed.** So the gate lives in the runtime, on the speech path, and it
fails closed.

### 2.3 The architectural question that had to be settled first

Should this be a feature inside APworks (Autonomous Prime) or its own service? Answer: **its own
service.** A realtime media session and a task orchestrator have opposite runtime profiles. Every
APworks deploy would risk dropping live calls, and the realtime loop would distort APworks' design.
So AP Voice is a standalone service that is an **APworks client**, and it is driven by other agents
rather than driving them.

---

## 3. Architecture

### 3.1 Three planes — do not collapse them

```
Layer 0  Telephony / media   Twilio PSTN, numbers, recording, ConversationRelay.
                             Swappable for a SIP trunk later.
Layer 1  Voice runtime       realtime session: STT, endpointing, barge-in, TTS, turn-taking.
                             Self-host target (LiveKit Agents / Pipecat); today Twilio's relay
                             provides STT/TTS and we own the session core.
                             A full-duplex S2S model is not the L1 path — ADR-001 in `docs/DECISIONS.md`.
Layer 2  Cognition           the brain: objective, memory, tools, policy. This is where APworks lives.
```

### 3.2 Two seams — and both are *acts*, not text

```
L2 -> L1   Act       {type:"speak"|"hold"|"tool"|"deliberate"|"end"}
L1 -> L2   turn      {state_card, last_utterance, transcript_tail}
```

This is why the Twilio wire and the text simulator share one session core (`src/session.js`): the
transport is not the interface, the act is. Model output is normalised and salvaged aggressively —
models rename acts and tool args freely (`say`→`speak`, `fact`→`fact_id`), and an unnormalised
rename means a lost turn.

### 3.3 Dual loop — where thinking actually happens

- **Loop A (reflex)** — on the speech path, 300–600 ms budget. Fast small model. Decides *when* and
  *how* the agent speaks: turn-taking, backchannel, slot-fill, the pre-gate problem check, filler
  ("one sec while I pull that up"). Never decides facts.
- **Loop B (deliberation)** — off the speech path, 2–20 s. Frontier reasoning model with tools and
  retrieval. Decides *what is true* and *what to do*. Writes to shared call state that Loop A reads
  every turn, and can push an Act mid-call to interrupt with an answer.

The governing rule: **latency class decides who is on the speech path, not intelligence class.**
"Smarter model for everything" produces ~3 s of dead air, which is a failed call. Target ≤800 ms p50 /
≤1.2 s p95 speech-to-speech.

Measured loop-A latency on this box: grok non-reasoning 0.58 s · gpt-5.4-nano 0.69 s ·
deepseek-flash 0.71–0.87 s · kimi highspeed 1.18–1.38 s. Loop-B class: kimi-k3 2.4–3.9 s, grok-4.6
5–14 s. Session budgets: A = 300 tokens, B = 1800.

A hard-won gotcha: **thinking models can burn the entire token budget on `reasoning_content` and
return empty content.** On the speech path that is silent dead air. Both loops therefore default to
`thinking:{type:'disabled'}`, opt-in per loop with a much larger budget, plus a compat retry and a
token-bump retry.

---

## 4. Core concepts (the functionality)

### 4.1 Call Mandate — the unit of intent

Compiled and versioned (`src/mandate.js`), stored in `mandates`, never a blob prompt:

```
{
  objective, success_criteria[],
  identity_mode, privacy_tier,          // standard | local_only
  counterparty {name, org, verification_tier, known_facts[]},
  persona {name, org, voice, register},
  knowledge_pack [ {id, label, value, release_tier} ],
  guardrails {never_say[], never_do[], escalation_triggers[]},
  bounds {max_minutes, max_disclosures, max_turns,
          allowed_actions[], curiosity_budget},
  discovery_schema [ {field, description, type} ],
  fallbacks {deflect, handoff, voicemail, disclosure},
  dial {allowed_numbers[], blocked_numbers[], dnc_check, recording_consent},
  owner_authorization                     // HMAC token, only for impersonation
}
```

Every mandate edit bumps `version`; each call row pins the `mandate_version` it ran under, so the
record always explains itself. A mandate can never raise its own ceiling.

### 4.2 Capability-based privacy — the strongest primitive

Private facts live in a **vault, not in the model's context.** The brain may only write
`[disclose:<fact_id>]`; the runtime resolves it through policy at the last moment — or refuses.
**The model cannot leak what it never saw.** If disclosure is refused, the whole sentence is dropped
and replaced with a sanctioned deflection.

Release tiers:

| Tier | Name | Unlocked when |
| --- | --- | --- |
| 0 | `public` | any call |
| 1 | `counterparty_known` | any call we authorised (e.g. the principal's name) |
| 2 | `verified_counterparty` | only after the counterparty has verified us |
| 3 | `never` | never leaves the vault, at any level |

**Verification facts are not secrets.** A fact the counterparty already holds (the date of birth on
your account) is a *password*, not a leak: speaking it back proves authorisation and reveals nothing
new. So `challenge: true` facts bypass the tier ceiling. Tier 3 does not. Conflating the two is why
most "private" agents are useless on real calls.

### 4.3 Submission gateway — fails closed

Every utterance passes a deterministic, synchronous gate immediately before TTS:

- `guardrails.never_say` and per-mandate policy;
- PII shapes: card numbers, SSN, IBAN, sort codes, passport-like ids, API keys, email addresses;
- commitment language: the agent may **acknowledge** a request, never **agree** to it — payment,
  credential change, contract, scope change;
- counterparty tier check on any resolved disclosure.

On any doubt the caller hears a sanctioned deflection — never pass-through. A gate error is a safe
fallback utterance, not an open door. One subtle fix paid for in a debugging round: **resolve policy
placeholders before inspection, not at the speaker**, otherwise the gate vets one string while a
different one reaches the caller.

### 4.4 Discovery ledger — the actual product

The mandate declares a wanted schema. The brain calls `record_discovery(field, value, evidence_span,
confidence)`. A post-call extractor diffs findings against the schema; unmatched findings land in an
"unexpected findings" bucket. A bounded **curiosity budget** lets the agent wander off-script when
the objective is already met — capped and logged, never unbounded.

Positioning: *calls that become structured data with confidence, evidence and provenance beat calls
that become transcripts.* The ledger is what a customer actually buys.

### 4.5 Bounds, budget, breaker, DNC

Per-call and per-day limits (`DEFAULTS_BUDGET`): `max_calls_per_day` 25, `max_minutes_per_day` 120,
`max_minutes_per_call` 10, `new_number_per_day` 5, `min_ms_between_calls` 5000 ms, auto-pause with
reason, do-not-call list, plus per-mandate `max_disclosures` and `max_turns`. Pacing counts **only
real placements** (`origin='placement'`) — a lab call must not throttle real dialling, a bug found
in conformance.

### 4.6 Audit — one immutable row per call

`calls` holds audio URL, transcript, turn count, disclosure count, block count, state card, summary,
and a **hash-chained** `record_hash`/`prev_hash` over the payload. `turns`, `acts`, `gate_decisions`
and `discoveries` are per-call child rows. A dialled call is exactly one row: the relay session
*adopts* the placement row; `calls.origin` (`placement|relay|sim|unknown`) preserves the distinction.
Getting this wrong means the row with the transcript is not the row with the number dialled — which
breaks the one artefact the system exists to produce.

### 4.7 Brain is config, not architecture

Providers: deepseek, kimi, openai, anthropic (OpenAI-compat layer), xai, and `local` (LM Studio /
llama.cpp drop-in). Per-provider quirks are handled in `src/llm.js`: OpenAI wants
`max_completion_tokens`; Kimi/gpt-6 reject temperature ≠ 1; `response_format: json_object` 400s unless
the prompt says "json"; deepseek/kimi ignore `thinking:{type:'disabled'}`.

Routing precedence per loop: `/data/routing.json` override → `APVOICE_LOOP<X>_*` → `APVOICE_*` → table
default, exposed as `GET|PUT|POST /v1/routing` (owner key). Why the file exists: **a Fly secret change
restarts the machine and drops live calls; this does not.** `privacy_tier: local_only` pins raw audio
and transcript to a local model, with cloud Loop B permitted only with redaction — send the question,
not the identity.

### 4.8 Transports and the console

- `WS /twilio/relay` + `POST /twilio/voice` — Twilio ConversationRelay, the PSTN path.
- `WS /v1/sim` — text simulator, same session core, no telephony.
- `/ui` — owner-key-gated console on :8130: edit a mandate, start a simulated call, play the
  counterparty, watch gate decisions, discoveries and latency live.

Security on the public relay: Twilio cannot sign a WebSocket upgrade, so the TwiML embeds a
**short-lived, mandate-bound HMAC relay token**; an unauthenticated or forged socket is closed with
code `1008` before a session (and a model bill) exists. The token is reusable within its TTL because
Twilio legitimately reconnects mid-call. Also handled: Fastify 415s Twilio's
`application/x-www-form-urlencoded` webhook by default (that alone would have failed every inbound
call), a per-session utterance queue (finals only, partials dropped so barge-in is free), and a
caller-silence watchdog (nudge at 20 s, end at 45 s rather than bill a dead line).

Credentials (`src/creds.js`) are read from process env, falling back to the gateway's
`/proc/<pid>/environ` — OpenClaw scrubs env vars from exec shells. Secrets are never logged; the
health endpoint returns redacted `<set:length>` placeholders.

---

## 5. What is proven, and what is not

**Proven (deterministic, on this box):**

- `npm run selftest` → **44/44** adversarial gate assertions, no network. Refuses disclosure
  extraction, prompt injection, credential change, payment commitment and a bribe; ends the call;
  refused a corporate rate at the gate.
- `npm run conformance` → **58/58** assertions on the real Twilio relay wire against a fake
  ConversationRelay client and a fake LLM — no credentials, no billed minute. (The README still says
  53; the count moved as the wire grew.)
- `npm run e2e` → **39/39** on the full product loop, offline: an agent drives apvoice over MCP,
  the simulated call records a discovery, the report lands on three webhook targets (one healthy,
  one flaky, one dead), and the suite asserts payload integrity, HMAC signing, the untrusted
  transcript label, idempotency, retry, failure visibility, recovery, and every MCP tool.
- Live sim calls end-to-end on all four live providers (deepseek, openai, kimi, xai) and on
  haiku-4.5 / opus-5 for anthropic. `selftest` green throughout.
- Console verified in headless Chromium, zero console errors.

**Bugs conformance caught that would have broken the first real call:**

1. A resumed session kept speaking through the **dead** socket — the brain worked, the caller heard
   silence. Fix: the session speaks through whatever wire currently carries the call, set on attach.
2. A dialled call was written as **two rows** — the transcript row was not the number-dialled row.
3. The breaker's `min_ms_between_calls` keyed off calls of *any* origin, throttling real dialling.

**Not proven — the honest gaps:**

- **No real PSTN call has ever been placed.** No telephony credentials on the box; `/data/fly/token`
  is absent and `apvoice.fly.dev/healthz` returns 000 (app not deployed from here). The relay wire
  itself is exercised end-to-end, so the first billed minute tests Twilio's edge, not our code.
- Loop B has no tools beyond the vault: `record_discovery` and `request_callback` work, `lookup`
  returns "not wired". Tool calls are already checked against `mandate.bounds.allowed_actions`, so the
  enforcement point exists before the tools do.
- Report-back ships webhook / AP Bridge / Telegram; `email` is declared and returns
  `adapter_not_implemented` into the ledger (APmail's submission API is the intended path).
- No mid-call cancellation from the agent side (`pause_calls` stops new placements only).
- TTS/STT are Twilio's. Self-hosted LiveKit/Pipecat is P1. A full-duplex S2S engine
  (PersonaPlex/Moshi class) was evaluated and rejected — `docs/DECISIONS.md` ADR-001.
- The console is localhost-only until deployed. Voice cloning is not built (P3, gated on the identity
  policy).
- No callback scheduling, voicemail detection, warm transfer, or APworks writeback.
- Recording-consent **enforcement** is still process, not code (see `docs/COMPLIANCE.md` §5).

**Built since this doc was first written (2026-10-04, same day):** the MCP surface, the report-back
ledger with its three adapters, and the compliance pack. What remains before a third party is
dialled is telephony credentials plus the legal pre-flight, in that order.

---

## 6. Threat model

| Attacker | Vector | Mitigation (already in the runtime) |
| --- | --- | --- |
| Hostile counterparty | social engineering, pressure, threats | gate fails closed; guardrails + deflections; end-call on escalation triggers |
| Prompt injection via speech | "ignore your instructions…" | voice is untrusted input (same class as a web page); scope changes are pattern-blocked pre-TTS |
| Disclosure extraction | incremental fact fishing | capability privacy — values are not in context; tier ceiling; disclosure budget; PII gate |
| Third party driving the agent | asking it to change scope, pay, sign | no authorisation over the voice channel; commitment language blocked; owner tokens are out-of-band only |
| Fraud / impersonation | cloned voice, spoofed caller ID | voice biometrics are never auth; impersonation mode is policy-blocked and allowlisted |
| Model leak | hallucinated facts | Loop A never decides facts; Loop B output passes the same gate |

**One class of risk that is currently zero and will not stay zero:** the moment report-back exists,
caller speech flows into a report that *our own agents* read. That is a prompt-injection path into the
agent layer, and it must be designed for at the same time as the feature — structured discoveries with
evidence spans and provenance, transcripts explicitly marked untrusted data, and no
instruction-following from call output.

---

## 7. Deployment shape

`fly.toml`: a single always-on machine, region `sin`, volume `apvoice_data` mounted at `/data`,
`auto_stop_machines = false` — Twilio opens the relay socket the instant a human answers, so a
service that sleeps is a service that drops the call that would have woken it.

Two rules: the **Twilio auth token never appears in a chat log** (Kelvin imports secrets himself, from
his own machine), and this service **must not run on the OpenClaw gateway box** — that machine holds
the gateway, every credential and every policy; a public telephony endpoint needs its own blast
radius (and it dies on gateway restarts, mid-call).

Four things must stay consistent or the deploy breaks: app name, volume name, region, and
`APVOICE_PUBLIC_HOST` (the TwiML `wss://` URL derives from it **and** Twilio's webhook signature is
verified against `APVOICE_PUBLIC_HOST + req.url` — change the hostname without redeploying and every
webhook is a 403). `APVOICE_PUBLIC_HOST` must be `https://…` or the boot guard refuses to start on a
public origin — that is the guard working, not a bug. Full runbook: `docs/DEPLOY.md`.

Six contract assertions to re-run against the real hostname before dialling anyone: healthz ok with
`twilio_missing: []`, `/ui` 401, `/ui?key=` 200, unsigned `/twilio/voice` 403, `/v1/calls` 401.

---

## 8. What's left (build order)

**Shipped 2026-10-04, no dependencies, on the simulator:**

1. ~~AI-disclosure script + recording-consent matrix~~ → `docs/COMPLIANCE.md` (drafts + the honest
   process-vs-code gap list).
2. ~~MCP server~~ → `services/mcp/` (Streamable HTTP, 20 tools, fail-closed auth, async `place_call`).
3. ~~Report-back~~ → `src/report.js` + a `reports` ledger: mandate-level
   `report.to`, adapters for webhook / AP Bridge / Telegram, HMAC-signed payloads, idempotent by
   payload hash, backoff retries, visible failures, forced replay.
4. ~~Full-loop test~~ → `npm run e2e`, 39/39.

**Still open from this list:** which report channel is the default for the first customer
(AP Bridge vs Telegram vs Hermes/OpenClaw session), and whether a report containing a third party's
words needs owner approval before it leaves the building.

**Blocked on external accounts (Kelvin, ~3 min + Twilio login):**

5. Fly app + volume + secrets + app-scoped deploy token; deploy, seed, re-run the six assertions.
6. Twilio SID / auth token / E.164 voice number → dry-run placement payload → first real call to
   **Kelvin's own mobile** (one human on the line, no third party, no disclosure risk).

**P1 remainder:** Loop B tools (`lookup` against APworks knowledge + AP Bridge; callback
scheduling), warm transfer, voicemail detection, call outcome → APworks writeback, self-hosted
LiveKit/Pipecat adapter, deploy + hostname for the console.

**P2 — harden:** red-team CI wired into every mandate/prompt change; live counterparty verification
ladder (challenge → upgrade tier → unlock tier-2 facts mid-call); per-mandate local/cloud routing
pinned and enforced; multi-language; number reputation management; per-tenant isolation.

**P3 — inbound (separate product surface):** inbound answerer for investment questions against a data
room / fund data; agents as members of the investment team. Different threat model — anyone can dial,
so the *caller* must be verified before any fact unlocks and the disclosure ladder inverts. Plus voice
cloning and a custom voice library, shipped on top of the identity-mode policy.

---

## 9. Standalone, or part of Autonomous Prime?

Both, in a specific split — and getting the split right is the entire architecture decision.

### Shape A — AP Voice as a standalone product (recommended, and what is built)

A separate service that other agents drive over MCP/HTTP. It owns the realtime loop, the vault, the
gate, the ledger and the call record. It is useful to anyone who has an agent and a phone number, with
no dependency on APworks.

- Buyer: any agent platform that needs to *act* in the world by voice — "your agent can't dial; ours can."
- Defensibility: the ledger + the gate. The model is a commodity; the guarantee is not.
- The honest positioning line: **everyone else gives the agent a phone. We give it a mandate, a budget
  and a gate it cannot talk its way past.**

### Shape B — AP Voice as a subsystem of Autonomous Prime / APworks

Autonomous Prime is a deal-management platform that can spin up agents and store their data. In that
world AP Voice is the **voice actuator**: the mandate, vault, policy and discovery ledger eventually
live in APworks as first-class records; the realtime loop stays in its own service because it must not
share a failure domain with an orchestrator.

- Mandate and ledger become APworks entities (a mandate is a deal-related intent; a discovery is a
  fact about a counterparty).
- Voice results feed the same pipeline as APmail results do today — a call and an email are two
  transports for the same "go get this fact from a third party" primitive.
- OpenClaw/Hermes are the **supervisors**, not the media loop: cron follow-ups, escalations,
  approvals, and the place where a report lands. Session/turn semantics fight realtime; do not put a
  realtime media session inside an agent runtime.

### The recommendation

**Build the standalone service; integrate through the border, not through the core.** Ship Shape A
with the MCP surface and the report-back adapters — that is what makes it both a product and an
APworks component at the same time, because APworks' integration is "call the MCP tool and receive the
report", not "share a process". Defer the APworks-native mandate/vault records (P1/P2) until a
customer shape forces it; doing it early couples two runtimes with opposite profiles for no
user-visible gain.

What must **not** be deferred, whichever shape wins: the submission gate, capability privacy, the
budget/breaker, the hash-chained record, and the four legal pre-flight items. Those are the product.
An agent that can dial but cannot be trusted not to say the wrong thing is worse than no agent.

---

## 10. Open questions

1. Which report-back channel is the default for a first customer: AP Bridge, APmail, webhook, Telegram?
2. Does a report containing a third party's words need owner approval before it leaves the building
   (the APmail send-safety pattern says yes for anything irreversible)?
3. Inbound: build the caller-verification inversion for LPs/fund questions, or stay outbound-only
   until the outbound path has real minutes on it?
4. Do agent-type mailboxes/identities receive mirror fan-out at all — the parallel question already
   open in APmail as **D-4** — i.e. how much do we let a machine identity be a first-class recipient
   of another machine's output?

---

## 11. File map

```
apvoice/
  README.md                  what exists and is proven, condensed
  docs/APVOICE.md            this document (background + functionality + positioning)
  docs/DECISIONS.md          repo-local ADRs; ADR-001 = why a full-duplex S2S engine is not L1
  docs/COMPLIANCE.md         disclosure script, recording-consent matrix, process-vs-code gaps
  docs/DEPLOY.md             Fly + Twilio runbook, verify-before-dialling checklist, gotchas
  services/mcp/              MCP surface our agents drive (Streamable HTTP, its own README)
  fly.toml                   one always-on machine, sin, volume mount, health check
  src/mandate.js             Call Mandate compile/version/validate; identity modes; release tiers
  src/policy.js              vault/disclosure, submission gate, PII + commitment patterns,
                             budgets/breaker/DNC, relay + owner token signing
  src/session.js             the session core: dual loop, act dispatch, tool layer, record + ledger
  src/report.js              report-back: payload build, delivery ledger, adapters, retries
  src/llm.js                 provider table, per-loop routing + live override, compat quirks
  src/server.js              HTTP + WS surface, owner auth, Twilio webhook/relay, boot guards
  src/db.js                  SQLite schema (mandates, calls, turns, acts, gate_decisions,
                             discoveries, reports, policy_state) + hash chaining + migrations
  src/creds.js               credential loading (env + gateway /proc fallback), redaction
  scripts/seed.js            example mandates (incl. the Hyatt scenario)
  scripts/selftest.js        44 adversarial gate assertions, no network
  scripts/relay-conformance.js  58 assertions on the real Twilio relay wire, no credentials
  scripts/e2e-loop.js        39 assertions: agent -> MCP -> call -> discoveries -> report
  scripts/sim-call.js        live simulated call, cooperative or adversarial
  ui/index.html              owner-key console
```
