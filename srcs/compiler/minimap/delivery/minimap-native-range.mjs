import { canonical } from "../../../src/shared/canonical.mjs";
import { gzipSync, gunzipSync } from "node:zlib";
import { digest } from "../../storage/content-identity.mjs";
import { wrapPayload, unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { checkLogicalRangePage, readInlineLogicalRange } from "../../../src/shared/logical/logical-range.mjs";

/** Native directories remain normal LogicalRange products. A fixed pending
 * byte window publishes their closure through the existing CAS before the
 * caller commits the native product. It does not retain a second all-page set. */
export class NativeMinimapRangePublisher {
  #pending = new Map();
  #bytes = 0;
  constructor(store, emitReference, signal, prefix = "") {
    this.store = store;
    this.emitReference = emitReference;
    this.signal = signal;
    this.prefix = prefix;
  }
  emit = (body, hash) => {
    if (!this.#pending.has(hash)) {
      this.#pending.set(hash, body);
      this.#bytes += body.length;
    }
    return this.prefix + "reading-map/" + hash + ".bin";
  };
  async flush(force = false) {
    if (!force && this.#bytes < 1024 ** 2) return;
    for (const [hash, body] of this.#pending) {
      this.signal?.throwIfAborted();
      if ((await this.store.put(body)) !== hash) throw Error("Native directory identity changed");
      this.emitReference("reading-map/" + hash + ".bin", hash);
    }
    this.#pending.clear();
    this.#bytes = 0;
  }
  async write(page) {
    const raw = JSON.stringify(page),
      fields = { count: page.count, extent: page.extent };
    if (Buffer.byteLength(raw) <= 4096) {
      const wire = canonical(page),
        hash = digest(wire);
      return { ...fields, file: "logical-inline:" + hash, digest: hash, inline: JSON.parse(wire) };
    }
    const bytes = wrapPayload(gzipSync(Buffer.from(raw), { level: 6, mtime: 0 })),
      hash = digest(bytes),
      file = this.emit(bytes, hash);
    await this.flush();
    return { ...fields, file, digest: hash };
  }
  /** A measured reader geometry can contain private reader-state references.
   * Publish it bottom-up, rewriting every child into this product's resource
   * base. No browser-local URL or previous page's relative base is delivered. */
  async read(ref, readState) {
    this.signal?.throwIfAborted();
    let page;
    if (ref.inline) page = readInlineLogicalRange(ref, digest);
    else if (ref.file.startsWith("reader-state:")) {
      page = await readState(ref, this.signal);
      if (digest(JSON.stringify(page)) !== ref.digest) throw Error("Native reader geometry identity differs");
    } else {
      const bytes = await this.store.get(ref.digest);
      if (!bytes || digest(bytes) !== ref.digest) throw Error("Native source geometry is missing");
      page = JSON.parse(gunzipSync(unwrapPayload(bytes)));
    }
    return checkLogicalRangePage(page, ref);
  }
  async copy(root, readState, transform) {
    const visit = async (ref) => {
      const page = await this.read(ref, readState);
      const next = { ...page };
      if (page.children) {
        next.children = [];
        for (const child of page.children) next.children.push(await visit(child));
      }
      if (page.source) next.source = await visit(page.source);
      if (page.rows && transform) {
        next.rows = [];
        for (const row of page.rows) next.rows.push({ ...row, value: await transform(row.value) });
      }
      return this.write(next);
    };
    const result = await visit(root);
    await this.flush(true);
    return result;
  }
}
