import { hasPreparedMetadata } from "./prepared-unit-metadata.mjs";
import { canonical } from "../../storage/content-identity.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
import { UnitDeliveryReader } from "./unit-delivery-reader.mjs";
import { readPreparedWebUnit, validatePreparedWebReference } from "../regions/prepared-web-unit.mjs";

// A retained consumer owns this bounded cache. No mutable occurrence is cached:
// relocation uses an occurrence-local lazy view of a borrowed immutable
// projection. The compatibility read API still returns an owned copy.
export class PreparedUnitReader {
  constructor(store, { maxBytes = 128 * 2 ** 20, deliveryBytes, residency } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw Error("invalid prepared unit budget");
    this.store = store;
    this.residency = residency;
    this.deliveryReader = new UnitDeliveryReader(store, {
      ...(deliveryBytes === undefined ? {} : { maxBytes: deliveryBytes }),
      residency,
    });
    this.maxBytes = maxBytes;
    this.bytes = 0;
    this.entries = new Map();
    this.generation = 0;
  }
  remove(key) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
    entry.reservation?.release();
  }
  borrow(reference, options = {}) {
    return this.read(reference, { ...options, borrow: true });
  }
  async read(reference, { signal, borrow = false } = {}) {
    signal?.throwIfAborted();
    reference = { ...reference };
    validatePreparedWebReference(reference);
    const generation = this.generation;
    const key = canonical([
      reference.analysisKey ?? null,
      reference.body,
      reference.analysis,
      reference.digest,
      reference.analysisBytes,
      reference.presentation,
    ]);
    const entry = this.entries.get(key);
    // Reuse the owned decode only while its original CAS children still exist.
    // A reader may remain idle across exclusive retirement between builds.
    if (entry) {
      let available = false;
      if (typeof this.store.has === "function") {
        const pending = [
          this.store.has(reference.body),
          hasPreparedMetadata(
            this.store,
            reference,
            ["analysis", ...(reference.presentation === undefined ? [] : ["presentation"])],
            { signal },
          ),
        ];
        try {
          available = (await Promise.all(pending)).every(Boolean);
        } catch (error) {
          await Promise.allSettled(pending);
          throw error;
        }
      }
      signal?.throwIfAborted();
      if (generation === this.generation && this.entries.get(key) === entry) {
        if (available) {
          this.entries.delete(key);
          this.entries.set(key, entry);
          entry.reservation?.touch();
          const value = borrow ? entry.unit.value : structuredClone(entry.unit.value);
          signal?.throwIfAborted();
          return {
            html: entry.unit.html,
            digest: entry.unit.digest,
            value,
            work: {
              readMs: 0,
              decodeMs: 0,
              analysisBytes: 0,
              bytesRead: 0,
              residentReused: 1,
              projectionCopies: Number(!borrow),
            },
          };
        }
        this.remove(key);
      }
    }
    const unit = await readPreparedWebUnit(this.store, reference, { signal });
    // Capture once; readers requesting an owned value keep the legacy API.
    const captured = immutable(borrow ? unit.value : structuredClone(unit.value));
    signal?.throwIfAborted();
    // clear() may have retired this cache while the content reads were pending.
    if (generation === this.generation) {
      const bytes = unit.html.length * 2 + (unit.work.logicalBytesRead ?? unit.work.bytesRead) * 4;
      if (bytes <= this.maxBytes) {
        // Concurrent misses can have admitted this key while our reads awaited.
        // Release its exact charge/reservation before sizing the new admission.
        const raced = this.entries.get(key);
        if (raced) this.remove(key);
        while (this.bytes + bytes > this.maxBytes && this.entries.size) {
          const oldest = this.entries.keys().next().value;
          this.remove(oldest);
        }
        const reservation = this.residency?.claim(bytes, () => this.remove(key));
        if (!this.residency || reservation) {
          this.entries.set(key, { bytes, unit: { ...unit, value: captured }, reservation });
          this.bytes += bytes;
        }
      }
    }
    signal?.throwIfAborted();
    return {
      ...unit,
      value: borrow ? captured : unit.value,
      work: { ...unit.work, projectionCopies: Number(!borrow) },
    };
  }
  clear() {
    this.generation++;
    this.deliveryReader.clear();
    for (const key of this.entries.keys()) this.remove(key);
  }
}
