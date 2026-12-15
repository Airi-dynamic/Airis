/** Bounded, lazy feature queries over authenticated NavigationReader tables.
 * HTTP, file and embedded exports use the same existing resource loader. */
import { navigationHash, navigationRef } from "../navigation/navigation-identity.mjs";
import { searchReaderSymbols } from "../navigation/reader-symbol-search.mjs";
import { readInlayRange } from "../navigation/reader-inlay-range.mjs";

const ABI = "airi-reader-features/1";
const statuses = new Set(["result", "queried-empty", "not-covered", "failed", "unsupported"]);
export class ReaderFeatureReader {
  constructor(reader) {
    this.reader = reader;
  }
  async required(ref, key) {
    const value = await this.reader.lookup(ref, key);
    if (!value) throw Error(`Missing reader feature resource: ${key}`);
    return value?.abi === "reader-record-ref/1" ? value : navigationRef(value);
  }
  async json(ref) {
    if (ref?.abi === "reader-record-ref/1") {
      if (Object.keys(ref).sort().join() !== "abi,key,page" || !/^\d{1,5}$/u.test(ref.key))
        throw Error("Invalid reader record reference");
      navigationRef(ref.page);
      const text = await this.reader.lookup(ref.page, ref.key);
      if (typeof text !== "string" || new TextEncoder().encode(text).byteLength > 32768)
        throw Error("Invalid reader record page");
      return JSON.parse(text);
    }
    const inline = await this.reader.lookup(ref, "value");
    if (inline !== undefined) {
      if (
        inline?.abi !== "reader-json-inline/1" ||
        typeof inline.text !== "string" ||
        inline.text.length > 4096 ||
        new TextEncoder().encode(inline.text).byteLength !== inline.bytes ||
        navigationHash(inline.text) !== inline.digest
      )
        throw Error("Invalid inline reader JSON");
      return JSON.parse(inline.text);
    }
    const descriptor = await this.reader.lookup(await this.required(ref, "meta"), "value");
    if (
      descriptor?.abi !== "reader-json/1" ||
      !Number.isSafeInteger(descriptor.bytes) ||
      descriptor.bytes < 1 ||
      descriptor.bytes > 8 * 1024 * 1024 ||
      !Number.isSafeInteger(descriptor.parts) ||
      descriptor.parts < 1 ||
      descriptor.parts > 8192 ||
      !/^[a-f0-9]{64}$/u.test(descriptor.digest ?? "")
    )
      throw Error("Invalid reader JSON descriptor");
    const chunks = await this.required(ref, "chunks");
    let text = "",
      bytes = 0;
    // Chunk keys are known upfront. Keep a bounded batch in flight, then
    // account for UTF-8 bytes and assemble in descriptor order.
    for (let at = 0; at < descriptor.parts; at += 8) {
      const parts = await Promise.all(
        Array.from({ length: Math.min(8, descriptor.parts - at) }, (_, i) =>
          this.reader.lookup(chunks, String(at + i)),
        ),
      );
      for (const part of parts) {
        if (typeof part !== "string" || part.length > 4096) throw Error("Invalid reader JSON shard");
        bytes += new TextEncoder().encode(part).byteLength;
        if (bytes > descriptor.bytes) throw Error("Reader JSON exceeds byte budget");
        text += part;
      }
    }
    if (bytes !== descriptor.bytes || navigationHash(text) !== descriptor.digest)
      throw Error("Reader JSON digest mismatch");
    return JSON.parse(text);
  }
  async context(root, index) {
    const meta = await this.json(await this.required(root, "meta"));
    const actual = await this.required(root, "index");
    if (
      meta.abi !== ABI ||
      actual.hash !== meta.index?.hash ||
      actual.data !== meta.index?.data ||
      actual.bytes !== meta.index?.bytes ||
      (index && (actual.hash !== index.hash || actual.data !== index.data || actual.bytes !== index.bytes))
    )
      throw Error("Reader feature base index mismatch");
    return { ...meta, index: actual };
  }
  async page(ref, { after = 0, limit = 64 } = {}) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 64)
      throw Error("Invalid reader feature page");
    const meta = await this.json(await this.required(ref, "meta"));
    if (
      !statuses.has(meta.status) ||
      !Number.isSafeInteger(meta.count) ||
      meta.count < 0 ||
      after > meta.count
    )
      throw Error("Invalid reader feature metadata");
    const table = await this.required(ref, "items"),
      items = [];
    const end = Math.min(meta.count, after + limit);
    if (meta.itemsEncoding !== undefined && meta.itemsEncoding !== "record-batches/1")
      throw Error("Unknown reader item encoding");
    const batches = new Map();
    const item = (at) => {
      if (!meta.itemsEncoding) return this.required(table, String(at));
      const number = Math.floor(at / 64);
      if (!batches.has(number)) batches.set(number, this.required(table, String(number)));
      return batches.get(number).then((batch) => this.required(batch, String(at % 64)));
    };
    items.push(
      ...(await Promise.all(
        Array.from({ length: end - after }, (_, at) => item(after + at).then((ref) => this.json(ref))),
      )),
    );
    const { itemsEncoding: _encoding, ...visible } = meta;
    return { ...visible, items, after: end < meta.count ? end : null };
  }
  async symbolCapability(root) {
    const catalog =
        (await this.reader.lookup(root, "symbolCatalog")) ??
        (await this.reader.lookup(root, "workspaceSymbols")),
      search = await this.reader.lookup(root, "symbolSearch");
    if (!catalog || !search) return { status: "not-covered", reason: "symbol-name-index-not-collected" };
    const meta = await this.json(await this.required(catalog, "meta"));
    if (!statuses.has(meta.status) || !Number.isSafeInteger(meta.count) || meta.count < 0)
      throw Error("Invalid reader symbol capability");
    // An empty service-defined workspace/symbol("") catalog cannot answer
    // arbitrary prefix queries. Keep the raw catalog state unchanged; only
    // the search capability reflects that genuine coverage limitation.
    if (["result", "queried-empty"].includes(meta.status) && meta.count === 0 && meta.complete !== true)
      return {
        ...meta,
        status: "not-covered",
        reason: meta.reason ?? "empty-partial-service-symbol-catalog",
      };
    return meta;
  }
  async prepareHierarchy({ root, index, ref, source, context, file, feature, offset }) {
    if (
      !["callHierarchy", "typeHierarchy"].includes(feature) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > source.bytes
    )
      throw Error("Invalid hierarchy preparation position");
    let nativeRejection;
    const unavailable = (reason) => ({
      status: "not-covered",
      reason,
      items: [],
      after: null,
      context: context.context,
      ...nativeRejection,
    });
    const target = await this.reader.lookup(ref, feature);
    if (!target) return unavailable("feature-not-collected");
    const meta = await this.json(await this.required(target, "meta"));
    if (!statuses.has(meta.status)) throw Error("Invalid hierarchy preparation state");
    if (!["result", "queried-empty"].includes(meta.status))
      return { ...meta, items: [], after: null, context: context.context };
    const positions = await this.reader.lookup(target, "positions");
    if (!positions) return unavailable("legacy-hierarchy-position-index-missing");
    let resolvedPromise, namesPromise;
    const resolve = () => (resolvedPromise ??= this.reader.resolve(index, file, offset));
    const names = () =>
      (namesPromise ??= resolve()
        .then((value) =>
          Promise.all(
            (value.symbols ?? []).map((symbol) => this.reader.query({ op: "symbol", index, symbol })),
          ),
        )
        .then((values) => new Set(values.map((value) => value.name))));
    const declarations = new Map();
    const declarationsFor = (action) => {
      if (!declarations.has(action))
        declarations.set(
          action,
          (async () => {
            const resolved = await resolve();
            if (resolved.uncoveredReason) return { reason: resolved.uncoveredReason, locations: [] };
            const locations = new Map();
            for (const symbol of resolved.symbols ?? []) {
              let after;
              do {
                const relation = await this.reader.query({ op: "relations", index, symbol, action, after });
                if (relation.relationStatus === "failed")
                  return {
                    status: "failed",
                    reason: relation.reason ?? "hierarchy-declaration-query-failed",
                    locations: [],
                  };
                // Legacy unverified relations cannot authenticate a declaration route.
                if (relation.relationStatus !== "result") break;
                for (const location of relation.items) {
                  if (
                    typeof location.file !== "string" ||
                    !Number.isSafeInteger(location.start) ||
                    !Number.isSafeInteger(location.end) ||
                    location.start < 0 ||
                    location.end < location.start
                  )
                    throw Error("Invalid hierarchy declaration location");
                  locations.set(JSON.stringify([location.file, location.start, location.end]), location);
                }
                after = relation.after;
              } while (after !== null);
            }
            return { locations: [...locations.values()] };
          })(),
        );
      return declarations.get(action);
    };
    let hierarchyPromise;
    const readNode = async (id) => {
      hierarchyPromise ??= this.required(root, "hierarchy");
      const nodeRef = await this.required(await hierarchyPromise, id);
      const node = await this.json(await this.required(nodeRef, "identity"));
      if (
        node.id !== id ||
        !Number.isSafeInteger(node.selection?.start) ||
        !Number.isSafeInteger(node.selection?.end) ||
        node.selection.start < 0 ||
        node.selection.end < node.selection.start
      )
        throw Error("Invalid hierarchy item selection");
      return node;
    };
    const originMatches = (node) =>
      (node.family ?? "callHierarchy") === feature &&
      (node.queryOrigin === undefined || node.queryOrigin === file);
    const matches = (node, location) =>
      originMatches(node) &&
      node.file === location.file &&
      node.selection.start === location.start &&
      node.selection.end === location.end;
    const exact = await this.reader.lookup(positions, String(offset));
    if (exact) {
      const answer = await this.json(exact);
      if (
        !statuses.has(answer.status) ||
        !Array.isArray(answer.items) ||
        answer.context !== context.context ||
        answer.items.some((id) => !/^[a-f0-9]{64}$/u.test(id))
      )
        throw Error("Invalid captured hierarchy preparation");
      if (feature !== "typeHierarchy" || answer.status !== "result" || !answer.items.length)
        return { ...answer, after: null };
      const verified = new Set(),
        resolved = await resolve();
      let rejected = 0;
      for (const id of answer.items) {
        const node = await readNode(id);
        // Some native services return the enclosing class for a method. JDT
        // can even project that class onto the method's selection. Only the
        // exact selected semantic symbol, or its proven typeDefinition, may
        // authorize a type item; containing ranges and ordinary definitions do not.
        const direct =
          originMatches(node) &&
          !resolved.uncoveredReason &&
          node.file === file &&
          node.selection.start === (resolved.tokenStart ?? offset) &&
          node.selection.start <= offset &&
          offset < node.selection.end &&
          (await names()).has(node.name);
        if (direct) verified.add(id);
        else {
          const evidence = await declarationsFor("typeDefinitions");
          if (evidence.status === "failed")
            return {
              status: "failed",
              reason: evidence.reason,
              items: [],
              after: null,
              context: context.context,
              nativeStatus: answer.status,
              nativeItemCount: answer.items.length,
            };
          if (evidence.locations.some((location) => matches(node, location))) verified.add(id);
          else rejected++;
        }
      }
      if (verified.size)
        return {
          ...answer,
          items: [...verified],
          after: null,
          ...(rejected
            ? {
                nativeStatus: answer.status,
                nativeItemCount: answer.items.length,
                rejectedNativeItemCount: rejected,
              }
            : {}),
        };
      nativeRejection = {
        nativeStatus: answer.status,
        nativeItemCount: answer.items.length,
        nativeReason: "enclosing-type-without-selected-symbol-or-type-definition-proof",
      };
    }
    // Definitions are service-produced semantic relations, not a textual or
    // nearest-declaration guess. Type uses only the typeDefinition route.
    const selections = await this.reader.lookup(root, "hierarchySelections");
    if (!selections) return unavailable("hierarchy-selection-index-missing");
    const action = feature === "typeHierarchy" ? "typeDefinitions" : "definitions";
    const evidence = await declarationsFor(action);
    if (evidence.status === "failed")
      return {
        status: "failed",
        reason: evidence.reason,
        items: [],
        after: null,
        context: context.context,
        ...nativeRejection,
      };
    if (evidence.reason) return unavailable(evidence.reason);
    const ids = new Set();
    for (const location of evidence.locations) {
      const candidates = await this.reader.lookup(
        selections,
        JSON.stringify([feature, location.file, location.start]),
      );
      if (!candidates) continue;
      for (const id of await this.json(candidates)) if (matches(await readNode(id), location)) ids.add(id);
    }
    return ids.size
      ? {
          status: "result",
          items: [...ids],
          after: null,
          context: context.context,
          via: action,
          ...nativeRejection,
        }
      : unavailable(
          nativeRejection ? "native-type-hierarchy-position-not-proven" : "hierarchy-position-not-collected",
        );
  }
  async query({ root, index, op, file, feature, id, after, limit, prefix, offset, rangeStart, rangeEnd }) {
    const context = await this.context(root, index);
    if (op === "context") return context;
    if (op === "symbolSearch") {
      const capability = await this.symbolCapability(root);
      if (!["result", "queried-empty"].includes(capability.status))
        return { ...capability, items: [], after: null };
      const search = await this.reader.lookup(root, "symbolSearch");
      if (!search) return { status: "not-covered", reason: "symbol-name-index-not-collected" };
      return searchReaderSymbols(this.reader, search, { prefix, after, limit }, (ref) => this.json(ref));
    }
    if (op === "workspaceSymbols")
      return this.page(await this.required(root, "workspaceSymbols"), { after, limit });
    if (
      op === "file" ||
      op === "capabilities" ||
      op === "documentHighlights" ||
      op === "inlayHints" ||
      op === "hierarchyPrepare"
    ) {
      const files = await this.required(root, "files");
      const ref = await this.reader.lookup(files, file);
      if (!ref) return { status: "not-covered", reason: "file-outside-reader-feature-scope" };
      const [identity, source] = await Promise.all([
        this.required(ref, "identity").then((key) => this.json(key)),
        this.required(root, "sources").then((sources) => this.reader.lookup(sources, file)),
      ]);
      if (identity.context !== context.context || identity.sourceHash !== source?.hash)
        throw Error("Reader feature file identity mismatch");
      if (op === "hierarchyPrepare")
        return this.prepareHierarchy({ root, index, ref, source, context, file, feature, offset });
      if (op === "inlayHints") {
        if (
          !Number.isSafeInteger(rangeStart) ||
          !Number.isSafeInteger(rangeEnd) ||
          rangeStart < 0 ||
          rangeEnd < rangeStart ||
          rangeEnd > source.bytes
        )
          throw Error("Invalid inlay source range");
        const target = await this.reader.lookup(ref, "inlayHints");
        if (!target)
          return { status: "not-covered", reason: "feature-not-collected", items: [], after: null };
        const meta = await this.json(await this.required(target, "meta"));
        if (!statuses.has(meta.status)) throw Error("Invalid inlay feature state");
        if (!["result", "queried-empty"].includes(meta.status)) return { ...meta, items: [], after: null };
        const ranges = await this.reader.lookup(target, "byteRanges");
        if (ranges)
          return {
            ...meta,
            ...(await readInlayRange(
              this.reader,
              ranges,
              { start: rangeStart, end: rangeEnd, after, limit },
              (ref) => this.json(ref),
            )),
          };
        // Older formats remain functional. Only new derived resources promise
        // viewport-bounded loading; never fabricate coverage for a legacy root.
        if (after !== undefined && after !== "") throw Error("Invalid legacy inlay cursor");
        const items = [];
        let cursor;
        do {
          const page = await this.page(target, { after: cursor });
          items.push(...page.items.filter((item) => item.offset >= rangeStart && item.offset <= rangeEnd));
          cursor = page.after;
        } while (cursor !== null);
        return { ...meta, items, after: null };
      }
      if (op === "documentHighlights") {
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > source.bytes)
          throw Error("Invalid document highlight offset");
        const target = await this.reader.lookup(ref, "documentHighlights");
        if (!target) return { status: "not-covered", reason: "feature-not-collected", items: [] };
        const meta = await this.json(await this.required(target, "meta"));
        if (!["result", "queried-empty"].includes(meta.status)) return { ...meta, items: [] };
        const positions = await this.reader.lookup(target, "positions");
        if (!positions)
          return { status: "not-covered", reason: "legacy-highlight-position-index-missing", items: [] };
        const answer = await this.reader.lookup(positions, String(offset));
        return answer
          ? this.json(answer)
          : { status: "not-covered", reason: "highlight-position-not-collected", items: [] };
      }
      if (op === "capabilities") {
        const names = [
          "outline",
          "diagnostics",
          "inlayHints",
          "documentHighlights",
          "callHierarchy",
          "typeHierarchy",
        ];
        const requested = feature && names.includes(feature) ? [feature] : ["symbolSearch", ...names];
        const entries = await Promise.all(
          requested.map(async (name) => {
            if (name === "symbolSearch") return [name, await this.symbolCapability(root)];
            const target = await this.reader.lookup(ref, name);
            return [
              name,
              target
                ? await this.json(await this.required(target, "meta"))
                : { status: "not-covered", reason: "feature-not-collected" },
            ];
          }),
        );
        return {
          status: "result",
          context: context.context,
          features: Object.fromEntries(entries),
        };
      }
      const target = await this.reader.lookup(ref, feature);
      if (!target) return { status: "not-covered", reason: "feature-not-collected" };
      return this.page(target, { after, limit });
    }
    if (op === "hierarchy" || op === "hierarchyItem") {
      if (
        !/^[a-f0-9]{64}$/u.test(id ?? "") ||
        (op === "hierarchy" && !["incoming", "outgoing"].includes(feature))
      )
        throw Error("Invalid reader hierarchy query");
      const ref = await this.reader.lookup(await this.required(root, "hierarchy"), id);
      if (!ref) return { status: "not-covered", reason: "hierarchy-item-not-collected" };
      if (op === "hierarchyItem")
        return { status: "result", item: await this.json(await this.required(ref, "identity")) };
      const item = await this.json(await this.required(ref, "identity"));
      if (item.continuation) {
        const route = item.continuation;
        if (route.policy !== "own-file-native-witness/1" || !/^[a-f0-9]{64}$/u.test(route.id ?? ""))
          throw Error("Invalid reader hierarchy continuation");
        const target = await this.reader.lookup(await this.required(root, "hierarchy"), route.id);
        if (!target) throw Error("Missing reader hierarchy continuation");
        const own = await this.json(await this.required(target, "identity"));
        if (
          own.continuation ||
          own.queryOrigin !== own.file ||
          own.queryOrigin !== route.queryOrigin ||
          item.file === item.queryOrigin ||
          own.file !== item.file ||
          own.family !== item.family ||
          own.kind !== item.kind ||
          own.selection.start !== item.selection.start ||
          own.selection.end !== item.selection.end ||
          item.semanticWitness?.kind !== "clangd17-issued-origin-data/1" ||
          own.semanticWitness?.kind !== item.semanticWitness.kind ||
          !/^[A-F0-9]{16}$/u.test(item.semanticWitness.symbolID) ||
          own.semanticWitness.symbolID !== item.semanticWitness.symbolID
        )
          throw Error("Unproven reader hierarchy continuation");
        return {
          item,
          ...(await this.page(await this.required(target, feature), { after, limit })),
          continuation: { ...route, originalQueryOrigin: item.queryOrigin },
        };
      }
      return {
        item,
        ...(await this.page(await this.required(ref, feature), { after, limit })),
      };
    }
    throw Error("Unsupported reader feature operation");
  }
}
