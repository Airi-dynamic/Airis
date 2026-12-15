import { readPreparedMetadata, hasPreparedMetadata } from "./prepared-unit-metadata.mjs";
import { stat } from "node:fs/promises";
import { canonical } from "../../storage/content-identity.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
import {
  validatePreparedWebReference,
  validatePreparedWebFacts,
  decodePreparedWebMetadata,
  PREPARED_WEB_UNIT_ENCODING,
  PreparedWebUnitError,
} from "../regions/prepared-web-unit.mjs";
const hash = /^[a-f0-9]{64}$/u,
  natural = (x) => Number.isSafeInteger(x) && x >= 0;
const fail = (stage, message) => {
  throw new PreparedWebUnitError(stage, message);
};
class UnitCaptureChanged extends PreparedWebUnitError {
  constructor(message) {
    super("read", message);
    this.reason = "UNIT_DELIVERY_CAPTURE_CHANGED";
  }
}
const resourceTickets = new WeakMap(),
  nativeDeliveries = new WeakMap(),
  pageDeliveries = new WeakMap();
export const nativePageUnitDelivery = (value, delivery) =>
  Boolean(value && delivery && pageDeliveries.get(value) === delivery);
// Authority is granted after validation and deep ownership, never by a flag.
export const nativeUnitDelivery = (value, delivery) =>
  Boolean(
    value &&
    delivery &&
    typeof value === "object" &&
    typeof delivery === "object" &&
    nativeDeliveries.get(value) === delivery,
  );
export async function unitDeliveryResource(ticket) {
  const row = resourceTickets.get(ticket);
  if (!row) return null;
  // The command owner already authenticated this exact immutable output in
  // the accepted generation. Only this reader can issue its native ticket.
  if (row.retained) return { body: row.body, bytes: row.bytes };
  let current;
  try {
    current = stamp(await stat(row.file, { bigint: true }));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    fail("read", "delivery resource vanished before commit");
  }
  if (current !== row.stamp) fail("read", "delivery resource changed before commit");
  return { body: row.body, bytes: row.bytes };
}
const stamp = (s) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
const retainedResource = (trustedPayloads, body) => {
  const file = `content-shards/${body}.bin`;
  return Boolean(trustedPayloads && Object.hasOwn(trustedPayloads, file) && trustedPayloads[file] === body);
};
function validateDelivery(value, units) {
  if (
    value?.version !== 2 ||
    value.htmlUnits !== units ||
    !Array.isArray(value.parts) ||
    !Array.isArray(value.owners) ||
    !Array.isArray(value.collisionIds) ||
    value.collisionIds.some((id) => typeof id !== "string") ||
    !Array.isArray(value.resources) ||
    ["reading", "readingPositions", "chapterPositions"].some((key) => Object.hasOwn(value, key)) ||
    !natural(value.evidence?.contexts) ||
    ["errors", "code", "diagram"].some((key) => typeof value.evidence[key] !== "boolean")
  )
    fail("delivery", "invalid delivery envelope");
  let cursor = 0;
  const resources = new Map();
  for (const item of value.resources) {
    if (!hash.test(item.body) || !natural(item.bytes) || resources.has(item.body))
      fail("delivery", "invalid delivery resource");
    resources.set(item.body, item.bytes);
  }
  for (const part of value.parts) {
    if (part.from !== cursor || !natural(part.to) || part.to <= part.from || part.to > units)
      fail("coordinates", "invalid delivery part range");
    if (part.kind === "literal") {
      if (typeof part.text !== "string" || part.text.length !== part.to - part.from)
        fail("delivery", "invalid resident text");
    } else if (part.kind === "shard") {
      if (
        !hash.test(part.body) ||
        resources.get(part.body) !== part.packedBytes ||
        !natural(part.rawBytes) ||
        !Array.isArray(part.owners) ||
        part.owners.some((id) => typeof id !== "string") ||
        !Array.isArray(part.visibility) ||
        typeof part.hasDiagram !== "boolean"
      )
        fail("delivery", "invalid delivery shard");
    } else fail("delivery", "unknown delivery part");
    cursor = part.to;
  }
  if (cursor !== units) fail("coordinates", "incomplete delivery coverage");
  let prior = -1;
  for (const owner of value.owners) {
    if (!natural(owner.at) || owner.at <= prior || owner.at >= units || typeof owner.text !== "string")
      fail("coordinates", "invalid delivery owner");
    prior = owner.at;
  }
  const content = new Set(value.parts.filter((part) => part.kind === "shard").map((part) => part.body));
  if (value.resources.some((row) => !content.has(row.body)))
    fail("delivery", "unused resource in native delivery");
  return value;
}

/** Authenticated, bounded unit metadata residency. This reader never opens the
 * prepared HTML body. Page demand authenticates each new resource; exact
 * committed output ownership can retain an unchanged resource directly.
 * Search demand authenticates only metadata and cannot issue resource tickets.
 * Capability participates in residency, so a search hit cannot certify page
 * delivery. Resident metadata still checks abstract CAS availability; only
 * public resources carry current pathname stamps and availability tickets. */
export class UnitDeliveryReader {
  constructor(store, { maxBytes = 64 * 2 ** 20, residency } = {}) {
    if (!natural(maxBytes)) throw Error("invalid unit delivery budget");
    this.store = store;
    this.residency = residency;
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
  async resourceStamps(hashes) {
    try {
      return await Promise.all(
        hashes.map(async (name) => {
          const file = this.store.file(name),
            value = await stat(file, { bigint: true });
          // Only public delivery resources enter this file-availability proof.
          // Pure metadata is authenticated and owned by its decoded product.
          if (!value.isFile())
            throw Object.assign(Error("CAS object is not a regular file: " + file), {
              code: value.isDirectory() ? "EISDIR" : "EINVAL",
            });
          return stamp(value);
        }),
      );
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }
  #readContent(body) {
    return typeof this.store.getAuthenticated === "function"
      ? this.store.getAuthenticated(body)
      : this.store.get(body);
  }
  async read(reference, { signal, purpose = "page", trustedPayloads } = {}) {
    return this.#read(reference, { signal, purpose, trustedPayloads });
  }
  // Cache reachability owns the full page proof, but never hands out the
  // decoded graph or a resource ticket. Keep the same authenticated reads.
  async verify(reference, { signal } = {}) {
    await this.#read(reference, { signal, purpose: "page", verifyOnly: true });
  }
  async #read(reference, { signal, purpose, trustedPayloads, verifyOnly = false }) {
    // A duplicate resource publisher may replace a file during capture. Retry
    // the entire resource proof; private metadata is an owned authenticated
    // value and grants no pathname authority.
    reference = { ...reference };
    const generation = this.generation;
    const work = {
      unitDeliveryReadBytes: 0,
      unitDeliveryResourceReads: 0,
      unitDeliveryCaptureRetries: 0,
      unitDeliveryRetainedResources: 0,
      unitDeliveryRetainedBytes: 0,
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      try {
        const unit = await this.#capture(reference, {
          signal,
          purpose,
          trustedPayloads,
          verifyOnly,
          work,
          generation,
        });
        return unit ? { ...unit, work: { ...unit.work, ...work } } : null;
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof UnitCaptureChanged)) throw error;
        if (attempt === 2) {
          error.attempts = attempt + 1;
          error.work = Object.freeze({ ...work });
          throw error;
        }
        work.unitDeliveryCaptureRetries++;
      }
    }
  }
  async #capture(reference, { signal, purpose, trustedPayloads, verifyOnly, work, generation }) {
    if (!["page", "search"].includes(purpose)) fail("capability", "invalid unit delivery purpose");
    signal?.throwIfAborted();
    validatePreparedWebReference(reference);
    if (!reference.delivery) return null;
    if (
      !hash.test(reference.delivery) ||
      !natural(reference.htmlUnits) ||
      !hash.test(reference.facts) ||
      !natural(reference.factsBytes)
    )
      fail("reference", "invalid delivery reference");
    const key = verifyOnly
      ? undefined
      : canonical([
          purpose,
          reference.analysisKey ?? null,
          reference.analysis,
          reference.delivery,
          reference.digest,
          reference.htmlUnits,
          reference.analysisBytes,
          reference.facts,
          reference.factsBytes,
        ]);
    const prior = key === undefined ? undefined : this.entries.get(key);
    if (prior) {
      // Idle readers can outlive a build lease and exclusive cache retirement.
      // Owned metadata is immutable, but a new typed root must still name
      // available CAS children. Get-only adapters take the ordinary read path.
      const available = await hasPreparedMetadata(this.store, reference, ["facts", "delivery"], { signal });
      signal?.throwIfAborted();
      const stamps = available ? await this.resourceStamps(prior.hashes) : null;
      signal?.throwIfAborted();
      if (generation === this.generation && this.entries.get(key) === prior) {
        if (
          available &&
          stamps?.every((value, i) => value === prior.stamps[i]) &&
          prior.retained.every((row) => retainedResource(trustedPayloads, row.body))
        ) {
          this.entries.delete(key);
          this.entries.set(key, prior);
          prior.reservation?.touch();
          work.unitDeliveryRetainedResources += prior.retained.length;
          work.unitDeliveryRetainedBytes += prior.retained.reduce((sum, row) => sum + row.bytes, 0);
          return {
            ...prior.unit,
            work: {
              unitDeliveryReadBytes: 0,
              unitDeliveryBodyReads: 0,
              unitDeliveryResident: 1,
              unitDeliveryResourceReads: 0,
              unitDeliveryMetadataOnly: Number(purpose === "search"),
            },
          };
        }
        this.remove(key);
      }
    }
    const metadata = await readPreparedMetadata(this.store, reference, ["facts", "delivery"], { signal });
    const analysis = metadata.facts,
      envelope = metadata.delivery;
    work.unitDeliveryReadBytes += (analysis?.length ?? 0) + (envelope?.length ?? 0);
    signal?.throwIfAborted();
    if (!analysis || !envelope) fail("read", "missing unit delivery metadata");
    if (analysis.length !== reference.factsBytes) fail("length", "unit delivery facts length mismatch");
    let decoded, delivery;
    try {
      decoded = decodePreparedWebMetadata(analysis, { frozen: !verifyOnly });
      delivery = decodePreparedWebMetadata(envelope, { frozen: !verifyOnly });
    } catch {
      fail("encoding", "invalid unit delivery encoding");
    }
    if (
      decoded?.version !== PREPARED_WEB_UNIT_ENCODING ||
      decoded.engine !== process.versions.v8 ||
      decoded.htmlDigest !== reference.digest ||
      decoded.analysis !== reference.analysis ||
      decoded.delivery !== reference.delivery
    )
      fail("binding", "unit delivery belongs to a different body or encoding");
    const value = validatePreparedWebFacts(decoded.value, reference.htmlUnits);
    validateDelivery(delivery, reference.htmlUnits);
    const requestedResources = purpose === "search" ? [] : delivery.resources;
    // This is the same per-page committed ownership passed to page-template,
    // not authority inferred from a content-named path or serialized flag.
    const retained = requestedResources.filter((row) => retainedResource(trustedPayloads, row.body));
    const retainedBodies = new Set(retained.map((row) => row.body));
    const capturedResources = requestedResources.filter((row) => !retainedBodies.has(row.body));
    const hashes = capturedResources.map((resource) => resource.body);
    const before = await this.resourceStamps(hashes);
    if (!before) throw new UnitCaptureChanged("unit delivery resource unavailable during capture");
    for (const resource of capturedResources) {
      signal?.throwIfAborted();
      const buffer = await this.#readContent(resource.body);
      work.unitDeliveryReadBytes += buffer?.length ?? 0;
      work.unitDeliveryResourceReads++;
      if (!buffer || buffer.length !== resource.bytes) fail("read", "missing unit delivery resource");
    }
    const after = await this.resourceStamps(hashes);
    if (!after || before.some((v, i) => v !== after[i]))
      throw new UnitCaptureChanged("unit delivery changed during admission");
    signal?.throwIfAborted();
    if (verifyOnly) return null;
    const resources = new Map(
      capturedResources.map((row, index) => [row.body, { ...row, stamp: after[index], retained: false }]),
    );
    for (const row of retained) resources.set(row.body, { ...row, retained: true });
    const resource = (body) => {
      if (purpose !== "page") fail("capability", "search projection cannot deliver resources");
      const row = resources.get(body);
      if (!row) fail("delivery", "resource is not in unit closure");
      const ticket = Object.freeze({ body: row.body, bytes: row.bytes });
      resourceTickets.set(ticket, { ...row, file: this.store.file(body) });
      return ticket;
    };
    const unit = {
      value,
      delivery,
      reference: immutable({ ...reference }),
      htmlUnits: reference.htmlUnits,
      resource,
      ...(retained.length
        ? {
            retainedResourcesAvailable: (current) =>
              retained.every((row) => retainedResource(current, row.body)),
          }
        : {}),
    };
    nativeDeliveries.set(unit.value, unit.delivery);
    if (purpose === "page") pageDeliveries.set(unit.value, unit.delivery);
    const charge = (analysis.length + envelope.length) * 4;
    if (generation === this.generation && charge <= this.maxBytes) {
      const raced = this.entries.get(key);
      if (raced) {
        this.remove(key);
      }
      while (this.bytes + charge > this.maxBytes && this.entries.size) {
        const first = this.entries.keys().next().value;
        this.remove(first);
      }
      const reservation = this.residency?.claim(charge, () => this.remove(key));
      if (!this.residency || reservation) {
        this.entries.set(key, { unit, hashes, stamps: after, bytes: charge, reservation, retained });
        this.bytes += charge;
      }
    }
    work.unitDeliveryRetainedResources += retained.length;
    work.unitDeliveryRetainedBytes += retained.reduce((sum, row) => sum + row.bytes, 0);
    return {
      ...unit,
      work: {
        unitDeliveryReadBytes: work.unitDeliveryReadBytes,
        unitDeliveryBodyReads: 0,
        unitDeliveryResident: 0,
        unitDeliveryResourceReads: capturedResources.length,
        unitDeliveryMetadataOnly: Number(purpose === "search"),
      },
    };
  }
  clear() {
    this.generation++;
    for (const key of this.entries.keys()) this.remove(key);
  }
}
