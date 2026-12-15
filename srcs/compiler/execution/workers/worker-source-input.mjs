import { canonical, captureCanonical } from "../../kernel/value-runtime.mjs";

/** Worker-owned input identity, never a verification result. Only accepted
 * compilations retain values, and retirement follows the worker's syntax lease.
 * Charge both canonical encodings; the immutable value is also held by its plan. */
export class WorkerSourceInputs {
  constructor(maxBytes = 16 * 2 ** 20) {
    this.maxBytes = maxBytes;
    this.entries = new Map();
    this.bytes = 0;
  }
  remove(document) {
    const prior = this.entries.get(document);
    if (prior) {
      this.entries.delete(document);
      this.bytes -= prior.charge;
    }
  }
  capture(document, input) {
    // A worker message loses native certificates. Compare every canonical byte,
    // including fields absent from the YAML identity or unknown to this version.
    const bytes = canonical(input),
      prior = this.entries.get(document);
    const value = prior?.bytes === bytes ? prior.value : captureCanonical(input);
    const charge = Buffer.byteLength(bytes) + bytes.length * 2;
    return {
      value,
      accept: () => {
        this.remove(document);
        if (charge > this.maxBytes) return;
        while (this.bytes + charge > this.maxBytes) this.remove(this.entries.keys().next().value);
        this.entries.set(document, { bytes, value, charge });
        this.bytes += charge;
      },
    };
  }
  retire(retained) {
    for (const document of this.entries.keys()) if (!retained?.has(document)) this.remove(document);
  }
}
