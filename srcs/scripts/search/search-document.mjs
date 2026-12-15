import { SECTION_TABLE } from "../../compiler/search/projection/search-projection.mjs";
import { encodePartial } from "./postings/search-postings-worker.mjs";

const prepared = new WeakSet();
export const isPreparedSearchDocument = (value) => prepared.has(value);
/** Reconstituted only from this build's preparation-worker channel, after the
 * caller matches the exact current projection body and algorithm. No persisted
 * marker makes a projection or a previous receipt a prepared document. */
export function adoptPreparedSearchDocument(value) {
  if (value.document) {
    const bytes = value.document;
    if (!ArrayBuffer.isView(bytes) || bytes.byteLength % 2)
      throw Error("invalid prepared document transport");
    const header = JSON.parse(
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf16le"),
    );
    const { vocabulary, ...document } = header;
    value = { ...document, partial: { ...value.partial, vocabulary } };
  }
  prepared.add(value);
  return value;
}

export function createSearchAssembly() {
  const state = {
    docs: [],
    records: [],
    byText: new Map(),
    sections: [],
    bySection: new Map(),
    includeInSite: true,
    metadataComplete: true,
  };
  state.sectionIndex = ({ slug, d, crumb, title }) => {
    const key = JSON.stringify([slug, d, crumb, title]);
    let index = state.bySection.get(key);
    if (index === undefined) {
      index = state.sections.length;
      state.bySection.set(key, index);
      state.sections.push({ slug, d, crumb, ...(title !== undefined ? { title } : {}) });
    }
    return index;
  };
  return state;
}

/** The original document-consumption kernel, shared by late collection reads
 * and independent completion-order preparation. Empty documents contribute
 * publication flags but neither a document row nor a section dictionary. */
export function appendSearchProjection(state, r) {
  state.includeInSite &&= Boolean(r.includeInSite);
  state.metadataComplete &&= Boolean(r.metadataOk);
  if (!r.blocks.length) return;
  const doc = state.docs.length;
  state.docs.push({ n: r.n, t: r.t, f: r.relative, version: "" });
  if (r.format !== undefined && r.format !== SECTION_TABLE)
    throw Error("incompatible search projection format");
  if (r.format === SECTION_TABLE && !Array.isArray(r.sections))
    throw Error("missing search projection section table");
  const documentSections = r.format === SECTION_TABLE ? r.sections.map(state.sectionIndex) : null;
  for (const b of r.blocks) {
    const section = documentSections ? documentSections[b.s] : state.sectionIndex(b);
    if (section === undefined) throw Error("invalid search projection section reference");
    let record = state.byText.get(b.txt);
    if (record === undefined) {
      record = state.records.length;
      state.byText.set(b.txt, record);
      state.records.push({ id: record, t: b.txt, o: [] });
    }
    state.records[record].o.push([
      doc,
      b.id,
      section,
      b.folded ? 1 : 0,
      b.kind ?? "prose",
      b.source ?? "",
      b.role ?? "",
    ]);
  }
}

export function prepareSearchDocument(projection) {
  const state = createSearchAssembly();
  appendSearchProjection(state, projection);
  const value = {
    docs: state.docs,
    records: state.records,
    sections: state.sections,
    includeInSite: state.includeInSite,
    metadataComplete: state.metadataComplete,
    partial: encodePartial(
      state.records.map((record) => record.t),
      0,
    ),
  };
  return adoptPreparedSearchDocument(value);
}

/** Append by directory order, regardless of when a document finished. The map
 * marks only the first global owner of a text; repeated texts still append
 * their complete occurrence lists and can make a folded text globally visible. */
export function appendPreparedSearchDocument(state, value) {
  state.includeInSite &&= value.includeInSite;
  state.metadataComplete &&= value.metadataComplete;
  const mapping = new Int32Array(value.records.length).fill(-1);
  if (!value.docs.length) return mapping;
  if (value.docs.length !== 1) throw Error("invalid prepared search document count");
  const doc = state.docs.length;
  state.docs.push(value.docs[0]);
  const sections = value.sections.map(state.sectionIndex);
  for (let i = 0; i < value.records.length; i++) {
    const local = value.records[i];
    if (local.id !== i) throw Error("invalid prepared search record order");
    let id = state.byText.get(local.t);
    if (id === undefined) {
      id = state.records.length;
      state.byText.set(local.t, id);
      mapping[i] = id;
      state.records.push({ id, t: local.t, o: [] });
    }
    const occurrences = state.records[id].o;
    for (const occurrence of local.o) {
      const section = sections[occurrence[2]];
      if (occurrence[0] !== 0 || section === undefined) throw Error("invalid prepared search occurrence");
      occurrences.push([doc, occurrence[1], section, ...occurrence.slice(3)]);
    }
  }
  return mapping;
}

/** The original record/section/partial schema, in a phase-owned transfer packet.
 * All bulk data moves between preparation worker, coordinator and final worker;
 * structuredClone never duplicates the occurrence/record graph on the side. */
export function transportPreparedSearchDocument(value, retainedLimit = Infinity) {
  const { partial, ...document } = value;
  const { vocabulary, ...posting } = partial;
  const postingBytes =
    posting.keyBlob.byteLength +
    posting.keyLengths.byteLength +
    posting.counts.byteLength +
    posting.ids.byteLength +
    65536;
  if (postingBytes > retainedLimit) return null;
  const encoded = JSON.stringify({ ...document, vocabulary });
  if (postingBytes + encoded.length * 2 > retainedLimit) return null;
  const bytes = Buffer.allocUnsafeSlow(encoded.length * 2);
  if (bytes.write(encoded, 0, bytes.length, "utf16le") !== bytes.length)
    throw Error("incomplete prepared document transport");
  return { document: bytes, partial: posting };
}

/** Native buffers are exact; include slack for the small packet/view objects.
 * Oversized results are discarded, never retained without a memory owner. */
export function preparedSearchDocumentBytes(value) {
  const { partial } = value;
  return (
    value.document.byteLength +
    partial.keyBlob.byteLength +
    partial.keyLengths.byteLength +
    partial.counts.byteLength +
    partial.ids.byteLength +
    65536
  );
}

export const preparedSearchTransfers = (value) => [
  value.document.buffer,
  value.partial.keyBlob.buffer,
  value.partial.keyLengths.buffer,
  value.partial.counts.buffer,
  value.partial.ids.buffer,
];
