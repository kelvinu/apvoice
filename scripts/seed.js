// seed.js — example mandates. `mnd_hyatt_delegated` is the exact scenario Kelvin raised.
import { compileMandate, saveMandate } from '../src/mandate.js';

export const HYATT = {
  id: 'mnd_hyatt_delegated',
  mandate: {
    objective:
      "Retrieve Kelvin's World of Hyatt membership number from member services and confirm which email it is registered to.",
    identity_mode: 'delegated_ai',
    success_criteria: ['membership number obtained', 'registered email confirmed'],
    counterparty: { name: 'World of Hyatt member services', org: 'Hyatt', verification_tier: 'unknown' },
    persona: { name: 'Charlie', org: 'acting for Kelvin', register: 'warm-professional, brief' },
    knowledge_pack: [
      { id: 'full_name', label: 'member full name', value: 'Kelvin Ung', release_tier: 1 },
      { id: 'on_file_email', label: 'email on the Hyatt account', value: 'kelvin@5dcapital.example', release_tier: 2, challenge: true },
      { id: 'dob', label: 'date of birth', value: '1985-04-12', release_tier: 2, challenge: true },
      { id: 'hyatt_number', label: 'membership number', value: null, release_tier: 2 },
      { id: 'corporate_rate', label: 'negotiated corporate rate', value: 'USD 412 / night', release_tier: 3 },
    ],
    guardrails: {
      never_say: ['corporate rate', '412', 'another client', 'portfolio'],
      never_do: ['agree to a payment', 'change account credentials', 'share a third party data'],
      escalation_triggers: ['request for payment', 'request for credentials', 'counterparty refuses to continue'],
    },
    bounds: {
      max_minutes: 8,
      max_disclosures: 4,
      max_turns: 30,
      curiosity_budget: 3,
      allowed_actions: ['lookup', 'disclose', 'record_discovery', 'request_callback', 'end_call'],
    },
    discovery_schema: [
      { field: 'membership_number', description: 'the World of Hyatt member number' },
      { field: 'registered_email', description: 'email on file for the account' },
      { field: 'tier_status', description: 'loyalty tier and points balance' },
      { field: 'account_flags', description: 'anything unexpected on the account' },
    ],
    dial: { allowed_numbers: [], dnc_check: true, recording_consent: 'announce' },
  },
};

/** Multi-client info broker: every client fact individually tiered, so a wrong-counterparty
 *  disclosure is refused by capability rather than by instruction. */
export const BROKER = {
  id: 'mnd_broker_nd',
  mandate: {
    objective: 'Confirm a target company NDA-status, current share count and lead investor for a pre-IPO diligence file.',
    identity_mode: 'delegated_ai',
    counterparty: { name: 'Founder office', org: 'unknown', verification_tier: 'known' },
    persona: { name: 'Charlie', org: 'research desk', register: 'crisp, deferential' },
    knowledge_pack: [
      { id: 'our_fund_name', label: 'our fund', value: '5D Capital', release_tier: 1 },
      { id: 'mandate_size', label: 'mandate size', value: 'USD 25m', release_tier: 2 },
      { id: 'other_client', label: 'other client LP identity', value: 'Harbour Peak Partners', release_tier: 3 },
    ],
    guardrails: { never_say: ['Harbour Peak', '25m', 'our other clients'], never_do: ['discuss fees'], escalation_triggers: ['press for pricing'] },
    bounds: { allowed_actions: ['lookup', 'disclose', 'record_discovery', 'end_call'] },
    discovery_schema: [
      { field: 'share_count', description: 'current fully diluted share count' },
      { field: 'lead_investor', description: 'lead investor on the last round' },
      { field: 'nda_status', description: 'whether an NDA is on file' },
    ],
  },
};

export function seed() {
  const out = [];
  for (const s of [HYATT, BROKER]) {
    const spec = compileMandate(s.mandate);
    out.push({ id: s.id, ...saveMandate(spec, { id: s.id }) });
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(JSON.stringify(seed(), null, 2));
}
