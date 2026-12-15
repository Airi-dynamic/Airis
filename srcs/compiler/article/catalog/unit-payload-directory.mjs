import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { gzipSync, gunzipSync } from "node:zlib";
import { canonical, digest, keyOf } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/storage-access.mjs";
import { wrapPayload, unwrapPayload } from "../../../scripts/page/payload-script.mjs";

const HASH = /^[a-f0-9]{64}$/u;
const certificates = new Map(),
  liveBindings = new Map(),
  LIMIT = 32768;
const stamp = (s) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
const remember = (key) => {
  if (certificates.size >= LIMIT) certificates.delete(certificates.keys().next().value);
  certificates.set(key, true);
};
const valid = (r) =>
  r &&
  HASH.test(r.input) &&
  HASH.test(r.body) &&
  Number.isSafeInteger(r.bytes) &&
  r.bytes > 0 &&
  Number.isSafeInteger(r.rawBytes) &&
  r.rawBytes >= 0 &&
  r.rawBytes <= 2 ** 30;

/** The delivery directory persists body -> packed payload references, not HTML.
 * A warm edit inherits certified CAS references. A cold process authenticates
 * both the payload and its relation to the input, before exposing any ticket. */
export class UnitPayloadDirectory {
  static async open({ store, document, implementation, signal, force = false, trustedPayloads = null }) {
    const identity = keyOf("unit-payload/1", document, implementation, "gzip-6/payload-script");
    const file = path.join(store.root, "unit-payloads", identity + ".json");
    const directory = new UnitPayloadDirectory({
      store,
      file,
      identity,
      signal,
      trusted: new Set(Object.values(trustedPayloads ?? {})),
    });
    if (!force) {
      try {
        const bytes = await readFile(file, "utf8"),
          data = JSON.parse(bytes);
        directory.previousBytes = bytes;
        if (
          data?.identity === identity &&
          Array.isArray(data.entries) &&
          data.entries.every(valid) &&
          data.digest === digest(canonical(data.entries))
        ) {
          for (const entry of data.entries) {
            signal?.throwIfAborted();
            if (await directory.certify(entry)) directory.previous.set(entry.input, entry);
          }
        }
      } catch (error) {
        if (!(error instanceof SyntaxError) && error.code !== "ENOENT") throw error;
      }
    }
    return directory;
  }
  constructor(options) {
    Object.assign(this, options);
    this.previous = new Map();
    this.next = new Map();
    this.tickets = new WeakMap();
    this.buffers = new Map();
    this.work = {
      unitPayloadEncoded: 0,
      unitPayloadReferences: 0,
      unitPayloadReadBytes: 0,
      unitPayloadInvalid: 0,
      unitPayloadInputHashedBytes: 0,
    };
  }
  binding(entry) {
    return this.store.root + ":" + entry.input + ":" + entry.body + ":" + entry.rawBytes;
  }
  external(entry) {
    return this.trusted.has(entry.body) && liveBindings.has(this.binding(entry));
  }
  async certify(entry) {
    if (this.external(entry)) return true;
    const file = this.store.file(entry.body);
    try {
      const before = stamp(await stat(file, { bigint: true }));
      const certificate = [file, before, entry.input, entry.bytes, entry.rawBytes].join(":");
      if (certificates.has(certificate)) return true;
      const bytes = await this.store.get(entry.body);
      this.work.unitPayloadReadBytes += bytes?.length ?? 0;
      if (!bytes || bytes.length !== entry.bytes) {
        this.work.unitPayloadInvalid++;
        return false;
      }
      let raw;
      try {
        raw = gunzipSync(unwrapPayload(bytes), { maxOutputLength: Math.max(1, entry.rawBytes) });
      } catch {
        this.work.unitPayloadInvalid++;
        return false;
      }
      if (
        raw.length !== entry.rawBytes ||
        digest(raw) !== entry.input ||
        stamp(await stat(file, { bigint: true })) !== before
      ) {
        this.work.unitPayloadInvalid++;
        return false;
      }
      remember(certificate);
      return true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.work.unitPayloadInvalid++;
      return false;
    }
  }
  encode(content) {
    if (this.committed) throw Error("unit payload directory already committed");
    this.signal?.throwIfAborted();
    const raw = Buffer.from(content, "utf8"),
      input = digest(raw);
    this.work.unitPayloadInputHashedBytes += raw.length;
    const previous = this.previous.get(input);
    if (previous) {
      const ticket = Object.freeze({ body: previous.body, bytes: previous.bytes });
      this.tickets.set(ticket, previous);
      this.next.set(input, previous);
      this.work.unitPayloadReferences++;
      return { value: ticket, digest: previous.body, bytes: previous.bytes };
    }
    const existing = this.next.get(input);
    if (existing)
      return { value: this.buffers.get(existing.body), digest: existing.body, bytes: existing.bytes };
    const value = wrapPayload(gzipSync(raw, { level: 6 })),
      body = digest(value);
    const entry = { input, body, bytes: value.length, rawBytes: raw.length };
    this.next.set(input, entry);
    this.buffers.set(body, value);
    this.tickets.set(value, entry);
    this.work.unitPayloadEncoded++;
    return { value, digest: body, bytes: value.length };
  }
  reference(ticket) {
    if (!this.committed) throw Error("unit payload references are not published");
    return this.tickets.get(ticket) ?? null;
  }
  async commit() {
    this.signal?.throwIfAborted();
    for (const [hash, bytes] of this.buffers) {
      if (!this.trusted.has(hash) && (await this.store.put(bytes)) !== hash)
        throw Error("unit payload publication changed");
    }
    for (const entry of this.next.values())
      if (this.buffers.has(entry.body) && this.trusted.has(entry.body)) {
        if (liveBindings.size >= LIMIT) liveBindings.delete(liveBindings.keys().next().value);
        liveBindings.set(this.binding(entry), true);
      }
    for (const entry of this.next.values()) {
      if (!this.buffers.has(entry.body) && !(await this.certify(entry)))
        throw Error("unit payload changed during generation");
      // New bytes were generated from this exact input; no decompression proof
      // is needed. Metadata is still captured after successful CAS publication.
      if (this.external(entry)) continue;
      const s = stamp(await stat(this.store.file(entry.body), { bigint: true }));
      if (this.buffers.has(entry.body))
        remember([this.store.file(entry.body), s, entry.input, entry.bytes, entry.rawBytes].join(":"));
    }
    const entries = [...this.next.values()].sort((a, b) => a.input.localeCompare(b.input));
    const bytes = canonical({ identity: this.identity, entries, digest: digest(canonical(entries)) });
    if (bytes !== this.previousBytes) await atomicWrite(this.file, bytes, { signal: this.signal });
    this.committed = true;
  }
}
