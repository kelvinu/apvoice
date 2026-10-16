# Decisions — AP Voice (ADRs)

Short, durable records of architectural decisions that a future contributor would otherwise
re-litigate from scratch. Append-only, numbered, newest at the bottom.

These live **in the repo on purpose**: the reasoning for a load-bearing choice ships with the code
that depends on it. (Some decisions are also recorded in the internal project docs, which are not
part of this repo — where that is the case it is noted in the entry.)

---

## ADR-001 — L1 voice engine: a full-duplex speech-to-speech model is **not** adopted

- **Date:** 2026-10-12
- **Status:** accepted
- **Scope:** Layer 1 = the voice runtime (STT, endpointing, barge-in, turn-taking, TTS) — `docs/APVOICE.md` §3.1.

### Context

Layer 1's stated self-host target is **LiveKit Agents / Pipecat** (see §3.1), with Twilio
ConversationRelay providing STT/TTS today while we own the session core. In October 2026 we
evaluated replacing that cascade with a single **full-duplex speech-to-speech model** — NVIDIA
PersonaPlex 7B (Moshi + Helium backbone: text role prompt for persona, audio embedding for voice
conditioning, audio emitted per-frame). It was assessed against this codebase, then re-assessed by
an independent adversarial review.

### Decision

**Do not adopt.** Park full-duplex S2S as a P3 research curiosity. Layer 1 keeps Twilio
ConversationRelay now, and the self-host candidate remains **LiveKit Agents / Pipecat** plus a
streaming ASR — not a monolithic S2S model. Nothing here forbids revisiting the question; it
records what the answer has to clear.

### Why (the invariants that decided it)

1. **Gate before synthesis is load-bearing.** Every candidate utterance is inspected *immediately
   before speech* and the gate fails closed — substitution with a sanctioned deflection, never
   pass-through (`src/policy.js`, the gate call site in `src/session.js`). That requires the whole
   utterance to exist, and be final, before any audio does. A model that emits audio per-frame as
   it decides has no such window; the plausible intercept window is smaller than a reflex turn,
   and by then audio is already out.
2. **Capability privacy: the mouth must never author facts.** Private facts are not in the model's
   context; the brain may only write `[disclose:<id>]` and the runtime resolves it through policy
   (`docs/APVOICE.md` §4.2). A model that both generates the speech and chooses its content is
   *deciding what is true*, which breaks that invariant regardless of how the prompt is written.
3. **The act seam and the dual loop.** L1 → L2 is an act, not text: `turn{state_card,
   last_utterance, transcript_tail} -> Act` (§3.2), with Loop A (reflex, on the speech path) and
   Loop B (deliberation, off it) split by latency class (§3.3). A monolithic S2S model collapses
   both: there is no natural place to put the act, and no clean endpointed transcript for the gate
   and for Loop B to reason over.
4. **Cost and hosting.** 7B on a GPU, against an app running `shared-cpu-1x`; weights are under
   NVIDIA's Open Model license (account + license acceptance), so it is not a dependency we can
   take casually either.
5. **The safe slice removes the reason to pick it.** "Ears-only" use (duplex ASR + endpointing,
   never generating the speech) is compatible with the architecture — but it erases the only
   advantage over LiveKit/Pipecat + streaming ASR, at 7B/GPU cost.

### Durable lessons (they outlive the specific model)

- **A model that generates the speech is deciding what is true.** Gate-first + capability privacy
  only survive if the mouth never authors content.
- **A gate that substitutes whole utterances cannot run inside a per-frame streaming generator.**
- Voice cloning arrives for free with models in this class, which is exactly why the identity-mode
  policy must be enforced **in tests**, not in prose.

### What would change this decision

Evidence for both of: (a) the model's text-token stream can be gated ahead of audio-token emission
inside the Loop A latency budget, and (b) it can hold or defer under out-of-distribution prompts
without asserting facts — measured on our own hostile-caller corpus, not on a demo. Neither was
observed in the review.

### Related

- Code: `src/policy.js` (gate, disclosure resolution), `src/session.js` (dual loop, act dispatch,
  gate call site), `docs/APVOICE.md` §3.1–§3.3, §4.2, §4.3.
- Internal records, **not** shipped with this repo: the decision note and the spike folder holding
  the full runbook and the independent review of this verdict.
