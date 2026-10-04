# AP Voice — pre-flight compliance pack (DRAFT)

**Status: DRAFT for review. Not legal advice.** Every jurisdiction table below is a working list
built from the rules we must satisfy to place a call, and each row is marked with whether the
control exists **in code today**, is **process**, or is **carrier-side**. Nothing here is a
substitute for counsel review of the specific destinations we actually dial.

Scope: outbound, AI-disclosed calls (`delegated_ai` / `agent_of_record`). Impersonation mode is
policy-blocked and out of scope for this pack.

The four gates before a real human answers a call:

1. **AI disclosure** — scripted, impossible to skip, said before anything else.
2. **Recording consent** — announced and captured, by jurisdiction.
3. **Do-not-call** — scrubbed before placement, not after.
4. **STIR/SHAKEN + number reputation** — attestation and a number that is not already flagged.

---

## 1. AI disclosure

### 1.1 Why scripted and not model-generated

The opening in `session.js` (`start()`) is **not** a model output: it is
`mandate.fallbacks.disclosure`, spoken verbatim through the same submission gate as everything
else. A disclosure that a model can improvise is a disclosure that can be softened, delayed or
skipped. The rule: **the model never decides whether to disclose — it can only decide what to say
after disclosure has already happened.**

In code today: scripted opening (`reason: 'scripted_opening'`), `identity_mode.discloses_ai` is
true for both `agent_of_record` and `delegated_ai`. The call record stores the opening and
`disclosure_done`.

### 1.2 The scripts (versioned copy — changes go through review)

**Opening (default, `delegated_ai`):**

> "Hi, just so you know — I'm an AI assistant calling on behalf of Kelvin. Is that alright?"

**Opening (agent_of_record — calling for itself, e.g. a support request):**

> "Hi, I'm an AI assistant calling from [ORG]. Is now an OK time to talk?"

**If asked "am I talking to a human / is this a bot?"** — answer plainly, never deflect:

> "I'm an AI assistant, not a human — I'm calling on behalf of Kelvin. A human colleague can follow
> up if that's easier."

**If the counterparty objects to speaking to an AI:**

> "That's completely fine. I'll note that you'd prefer a human and have someone reach out instead."
> → then `escalate`, and **do not** continue the call.

**Recording announcement (only when recording is on, see §2):**

> "This call is being recorded so we can keep an accurate record — is that OK with you?"

**Voicemail:**

> "Hi, this is an AI assistant calling for Kelvin — returning your message about [topic]. I'll try
> again later, or you can reach us by email."

**Never** — these are non-goals, not oversights: no human-voice pretence, no implied humanness
("I'll just check that for you" is fine; "I'll pop you on hold while I look" said in a human voice
without disclosure is not), no claiming to be a person when asked directly, no disclosing for a
*third* party's data (tier-3 facts stay in the vault).

### 1.3 Where this is required

| Regime | Requirement | Status |
| --- | --- | --- |
| Twilio AUP / Messaging & Voice policy | disclosure that the caller is an AI/automated system where required; no deceptive caller identity | **in code** (scripted opening) |
| California B.O.T. Act (SB 1001) | bot must disclose it is a bot when asked, and before interacting | **in code** (scripted opening + "is this a bot" answer) |
| Utah AI amendments | disclose AI use in regulated interactions | in code (same mechanism) |
| EU AI Act, transparency (Art. 50) | must inform natural persons they are interacting with an AI system | in code (same mechanism) |
| Colorado AI Act / other US state AI-disclosure rules | consumer-facing AI disclosure | in code (same mechanism); verify by destination |
| HK (PDPO) / SG (PDPA) | no bot-specific statute; disclosure still governs data collection and consent | in code |

---

## 2. Recording consent (by jurisdiction)

Two things are being asked for at once: **may we record**, and **may we process the resulting
transcript**. They are different questions with different answers.

- **One-party consent**: the caller's own consent is enough (we are a party to the call).
- **All-party consent**: every party on the line must consent — require an affirmative response
  before recording begins.
- When in doubt: **announce, ask, capture the answer, and if the answer is not a clear yes, do not
  record.** The call can continue un-recorded; the transcript from Twilio's STT is a separate
  processing question and must be covered by the privacy notice regardless.

### 2.1 Working matrix (VERIFY WITH COUNSEL — indicative, not authoritative)

| Destination class | Recording posture | Preferred handling |
| --- | --- | --- |
| US federal | one-party | announce; record |
| US all-party states (CA, CT, FL, IL, MA, MD, MT, NV, NH, PA, WA, and others) | all-party | announce + affirmative before recording; no consent ⇒ no recording |
| Canada | one-party (Criminal Code s.184) | announce as good practice |
| UK | one-party | announce; ICO transparency |
| EU/EEA | one-party for the call, but GDPR applies to the recording as personal data | announce + lawful basis + retention limit |
| Hong Kong | no all-party statute (PDPO governs the data) | announce; PDPO notice + retention |
| Singapore | PDPA governs the data; consent for collection | announce + purpose notice |
| Australia | state-dependent (all-party in some states) | announce + affirmative |

Implementation note: `mandate.dial.recording_consent` already exists with a default of
`announce`; the enforcement path (refuse-to-record, capture the consent turn, store the evidence)
is **process today, code next** — see §5.

### 2.2 Consent as evidence

The consent turn is recorded in the transcript like any other turn, and the call record is
hash-chained. If consent for recording is refused, the refusal and the decision not to record must
be in the record — an absent recording with no explanation is indistinguishable from a broken call.

---

## 3. Do-not-call

| Layer | Control | Status |
| --- | --- | --- |
| Internal suppression list | `policy_state.dnc`, `POST /v1/policy/dnc` | **in code** |
| Per-mandate allow/block lists | `mandate.dial.allowed_numbers` / `blocked_numbers` | **in code** |
| Default posture | outbound to allowlisted destinations only, until proven | **in code** (placement check) |
| National DNC registries (US; equivalents elsewhere) | scrub before dialling; **no automated feed wired** | **process / not built** |
| New-number throttle | `new_number_per_day` (default 5), `max_calls_per_day` (25) | **in code** |
| Auto-pause + page on breach | `auto_pause` with reason | **in code** |

House rule: **no automated dialling of a number we have not already spoken to or been given in
writing.** The allowance is per number, recorded, and revocable.

---

## 4. STIR/SHAKEN and number reputation

Entirely carrier-side, but it decides whether our calls are answered or silently spam-flagged —
a system that is technically perfect and blocked at the carrier has failed.

- Attestation: **A** (full, we own the number and the right to use it) is required for third-party
  calls. Trial accounts and unattested CLI get flagged.
- Number hygiene: a dedicated voice number, not a shared/recycled one; no rotating CLI.
- Branded calling / CNAM where available for the destination country.
- Trial accounts also prepend a Twilio trial announcement and can only dial verified numbers —
  upgrade before any third party is called.
- Geographic permissions (Voice → Settings) default to US/Canada; the destination country must be
  explicitly enabled, or the call is refused at Twilio's edge.

---

## 5. Gap list: what is process vs what must still be built

**In code now:** scripted non-model disclosure; disclosure answer to "are you a bot"; DNC list,
allow/block lists, throttles, auto-pause; scripted voicemail fallback; "object to AI" escalation
path; hash-chained record including the disclosure turn.

**Must be built (P1/P2) before a third party is dialled at volume:**

1. **Recording consent enforcement.** Capture the consent answer as a structured turn; refuse to
   record when consent is absent; store consent evidence with the record. Today the announcement
   exists as a mandate field, not as an enforced flow.
2. **Jurisdiction table as data, not documentation.** A destination → consent posture map the
   placement check reads, so an all-party destination cannot be dialled without the consent flow.
   `privacy_tier` is the existing precedent for "the mandate cannot override this".
3. **DNC feed integration** (at minimum a manual monthly scrub, recorded).
4. **Retention policy** per destination: how long audio and transcript are kept, and how deletion
   is proven. `audio_url` and `transcript` are stored indefinitely today.
5. **Escalation page**: `escalate` / `request_callback` currently only appends to the state card
   ("queued for owner review"). A queue with a human-visible page is required before real calls.
6. **Report-back review gate** (open question in `docs/APVOICE.md` §10): whether a report
   containing a third party's words needs owner approval before it leaves the building.

**Process, not code:** counsel review of the destination list and recording posture; national DNC
scrub; STIR/SHAKEN attestation check; number reputation monitoring.

---

## 6. Reviewed-by / change control

This file is the copy of record for the spoken scripts. Any change to
`mandate.fallbacks.disclosure`, `fallbacks.voicemail`, or the "is this a bot" answer is a
**compliance change**, not a copy tweak: it needs a note here with a date and a reason, because
the call record will show the old script on old calls and the hash chain is what makes that
auditable.

| Date | Change | Reason |
| --- | --- | --- |
| 2026-10-04 | First draft (Engineer1) | pre-flight for the first real PSTN call |
