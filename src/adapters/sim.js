// adapters/sim.js — a text transport. Same session core, no telephony.
// This exists so the brain, the gate, the state card and the discovery ledger can be
// proven (and regression-tested) before a single PSTN minute is billed.

export class SimTransport {
  constructor(name = 'sim') {
    this.name = name;
    this.sinks = [];
  }

  onSpeak(fn) {
    this.sinks.push(fn);
  }

  async speak(text) {
    for (const s of this.sinks) s(text);
  }

  async ended(reason) {
    for (const s of this.sinks) s(null, reason);
  }
}

/** Console transport for scripts/sim-call.js */
export class ConsoleTransport extends SimTransport {
  async speak(text) {
    process.stdout.write(`\n\x1b[36mAGENT\x1b[0m  ${text}\n`);
    await super.speak(text);
  }
  async ended(reason) {
    process.stdout.write(`\n\x1b[33m— call ended: ${reason} —\x1b[0m\n`);
  }
}
