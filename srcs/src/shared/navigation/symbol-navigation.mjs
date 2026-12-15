import { navigationHash, navigationRef } from "./navigation-identity.mjs";
export { navigationHash, navigationRef } from "./navigation-identity.mjs";
import { Gunzip } from "fflate";
import { ReaderFeatureReader } from "../reader/reader-features.mjs";
import {
  SOURCE_POSITION_ABI,
  sourcePositionBefore,
  sourceWindowOffset,
  sourceWindowPoint,
} from "../source/source-window-geometry.mjs";

export function decodeNavigation(packed, ref) {
  navigationRef(ref);
  let length = 0;
  const parts = [];
  const inflater = new Gunzip((part) => {
    length += part.length;
    if (length > ref.bytes) throw Error("Navigation decompression exceeds budget");
    parts.push(part);
  });
  // Streaming bounds each inflation step; never allocate according to an untrusted gzip footer.
  for (let at = 0; at < packed.length; at += 1024)
    inflater.push(packed.subarray(at, at + 1024), at + 1024 >= packed.length);
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  if (length !== ref.bytes || navigationHash(bytes) !== ref.data)
    throw Error("Navigation content digest mismatch");
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (value.version !== 1 || !Array.isArray(value.refs)) throw Error("Navigation protocol mismatch");
  value.refs.forEach(navigationRef);
  return value;
}

/** Shared by worker, offline export and tests. Work scales with the requested paths, not the project. */
export class NavigationReader {
  constructor(load, { maxEntries = 128, maxBytes = 4 * 1024 * 1024, onDecoded } = {}) {
    if (
      !Number.isSafeInteger(maxEntries) ||
      maxEntries < 1 ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1
    )
      throw Error("Invalid navigation cache budget");
    this.load = load;
    this.onDecoded = onDecoded;
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.cache = new Map();
    this.bytes = 0;
    this.requests = 0;
  }
  async read(ref) {
    navigationRef(ref);
    const old = this.cache.get(ref.hash);
    if (old) {
      if (old.ref.data !== ref.data || old.ref.bytes !== ref.bytes)
        throw Error("Conflicting navigation identity");
      this.cache.delete(ref.hash);
      this.cache.set(ref.hash, old);
      return old.value;
    }
    const record = { ref, value: null };
    record.value = (async () => {
      this.requests++;
      const packed = await this.load(ref);
      const value = decodeNavigation(packed, ref);
      if (this.onDecoded) await this.onDecoded(value, ref, packed);
      return value;
    })();
    this.cache.set(ref.hash, record);
    this.bytes += ref.bytes;
    while (this.cache.size > this.maxEntries || this.bytes > this.maxBytes) {
      const key = this.cache.keys().next().value;
      this.bytes -= this.cache.get(key).ref.bytes;
      this.cache.delete(key);
    }
    try {
      return await record.value;
    } catch (error) {
      if (this.cache.get(ref.hash) === record) {
        this.cache.delete(ref.hash);
        this.bytes -= ref.bytes;
      }
      throw error;
    }
  }
  withSignal(signal) {
    const scoped = Object.create(this);
    scoped.read = async (ref) => {
      signal.throwIfAborted();
      const value = await this.read(ref);
      signal.throwIfAborted();
      return value;
    };
    return scoped;
  }
  async lookup(ref, key) {
    const route = navigationHash(key);
    let depth = 0;
    while (ref) {
      const node = await this.read(ref);
      if (node.kind !== "table") throw Error("Expected navigation route");
      if (node.entries) return node.entries.find(([name]) => name === key)?.[1];
      if (depth === 64) throw Error("Navigation route depth exceeded");
      ref = node.children[route[depth++]];
    }
    return undefined;
  }
  async list(ref, { after = "", limit = 64 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 64 || (after && !/^[a-f0-9]{64}$/.test(after)))
      throw Error("Invalid navigation page");
    const pending = [[ref, ""]],
      items = [];
    let boundary = after;
    while (pending.length) {
      const [current, prefix] = pending.pop();
      if (after && prefix < after.slice(0, prefix.length)) continue;
      const node = await this.read(current);
      if (node.kind !== "table") throw Error("Expected relation table");
      if (node.entries) {
        const entries = node.entries
          .map(([key, value]) => [navigationHash(key), value])
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        for (const [route, value] of entries)
          if (route > after) {
            // A full page alone is not proof of another page. Probe one
            // further record, returning the last delivered cursor only when
            // that record exists; the delivered page remains bounded by limit.
            if (items.length === limit) return { items, after: boundary };
            items.push(value);
            boundary = route;
          }
      } else
        for (const edge of Object.keys(node.children).sort().reverse())
          pending.push([node.children[edge], prefix + edge]);
    }
    return { items, after: null };
  }
  async file(index, name) {
    const root = await this.read(index);
    if (
      root.kind !== "index" ||
      ![
        "airi-navigation/4",
        "airi-navigation/5",
        "airi-navigation/6",
        "airi-navigation/7",
        "airi-navigation/8",
        "airi-navigation/9",
      ].includes(root.abi)
    )
      throw Error("Incompatible semantic index");
    const ref = await this.lookup(root.files, name);
    if (!ref) throw Error(`Indexed source is missing: ${name}`);
    const file = await this.read(ref);
    if (file.kind !== "file") throw Error("Invalid source descriptor");
    if (
      file.occurrenceWindow !== undefined &&
      (!Number.isSafeInteger(file.occurrenceWindow) ||
        file.occurrenceWindow < 1 ||
        file.occurrenceWindow > 2048)
    )
      throw Error("Invalid occurrence window");
    return file;
  }
  async selected(index, variant, file) {
    const root = await this.read(index);
    if (root.kind !== "index") throw Error("Incompatible semantic index");
    if (
      [
        "airi-navigation/4",
        "airi-navigation/6",
        "airi-navigation/7",
        "airi-navigation/8",
        "airi-navigation/9",
      ].includes(root.abi)
    ) {
      if (variant !== undefined) throw Error("Unexpected navigation variant");
      return { index };
    }
    if (root.abi !== "airi-navigation/5" || !root.variants || typeof root.variants !== "object")
      throw Error("Incompatible semantic index");
    const names = Object.keys(root.variants).sort();
    if (names.length < 2 || names.some((name) => !/^[a-z][a-z0-9-]*$/.test(name)))
      throw Error("Invalid navigation variants");
    let available = names;
    if (file && root.fileVariants) {
      navigationRef(root.fileVariants);
      const limited = await this.lookup(root.fileVariants, file);
      if (limited !== undefined) {
        if (
          !Array.isArray(limited) ||
          !limited.length ||
          new Set(limited).size !== limited.length ||
          limited.some((name) => !Object.hasOwn(root.variants, name))
        )
          throw Error("Invalid navigation file variant availability");
        available = limited;
      }
    }
    if (variant === undefined && available.length === 1) variant = available[0];
    if (variant === undefined) return { variants: available };
    if (!available.includes(variant)) throw Error("Unknown navigation variant for source file");
    navigationRef(root.variants[variant]);
    return { index: root.variants[variant], variant, availableVariants: available };
  }
  async fileCapabilities(root, file, window) {
    let language = file.language ?? window?.code?.language;
    // Formats /4-/8 originally omitted the file language. Read only this
    // file's first display window for compatibility, not a project inventory.
    if (!language) {
      const first = await this.lookup(file.windows, "0");
      if (first) language = (await this.read(first)).code?.language;
    }
    return root.coverage?.[language]?.actions ?? {};
  }
  async resolve(index, name, offset, variant) {
    const selected = await this.selected(index, variant, name);
    if (selected.variants) return { symbols: [], guides: [], variants: selected.variants };
    const file = await this.file(selected.index, name);
    const root = await this.read(selected.index);
    const capabilities = await this.fileCapabilities(root, file);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.bytes)
      throw Error("Invalid source offset");
    if (file.semanticScope && !file.semanticScope.ranges.some(([a, b]) => a <= offset && offset < b))
      return {
        symbols: [],
        guides: [],
        uncoveredReason: "outside-document-semantic-scope",
        semanticScope: file.semanticScope,
        capabilities,
      };
    const ref = await this.lookup(
      file.occurrences,
      String(Math.floor(offset / (file.occurrenceWindow ?? 2048))),
    );
    if (!ref)
      return {
        symbols: [],
        guides: [],
        capabilities,
        ...(selected.variant
          ? { variant: selected.variant, availableVariants: selected.availableVariants }
          : {}),
      };
    const page = await this.read(ref);
    const covering = page.items.filter(([start, end]) => start <= offset && offset < end);
    const width = Math.min(...covering.map(([start, end]) => end - start));
    const targets = [
      ...new Set(covering.filter(([start, end]) => end - start === width).map(([, , target]) => target)),
    ];
    return {
      tokenStart: covering.find(([start, end]) => end - start === width)?.[0],
      symbols: targets.filter((target) => target.startsWith("s:")).map((target) => target.slice(2)),
      capabilities,
      guides: targets.filter((target) => target.startsWith("g:")).map((target) => target.slice(2)),
      ...(selected.variant ? { variant: selected.variant } : {}),
      ...(selected.availableVariants ? { availableVariants: selected.availableVariants } : {}),
    };
  }
  async documentComments(request, file, start, end) {
    // Explicit null clears the current collection layer. An omitted overlay
    // retains the immutable snapshot embedded by historical/standalone pages.
    const comments = Object.hasOwn(request, "comments")
      ? request.comments
      : (await this.read(request.index)).docComments;
    if (!comments) return [];
    navigationRef(comments);
    const rows = [];
    for (let part = Math.floor(start / 32768); part <= Math.floor(end / 32768); part++) {
      const table = await this.lookup(comments, JSON.stringify([request.file, part]));
      if (!table) continue;
      // This table is already the requested source window's comment closure.
      // Read it once, with bounded parallel I/O, instead of restarting a
      // 64-result cursor traversal for each page of the same visible window.
      const pending = [table],
        entries = [];
      while (pending.length) {
        const nodes = await Promise.all(pending.splice(-4).map((ref) => this.read(ref)));
        for (const node of nodes) {
          if (node.kind !== "table") throw Error("Expected relation table");
          if (node.entries) entries.push(...node.entries);
          else pending.push(...Object.values(node.children));
        }
      }
      const ordered = entries
        .map(([key, row]) => [navigationHash(key), row])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (const [, row] of ordered)
        if (row.offset >= start && (row.offset < end || (end === file.bytes && row.offset === end)))
          rows.push(row);
    }
    return rows;
  }
  async sourceWindow(file, request) {
    const read = async (bucket) => {
      let ref = await this.lookup(file.windows, String(bucket));
      // Older descriptors predate the actual window count. A UTF-8-safe final
      // cut can cover the last nominal bucket completely, leaving no next
      // entry. Resolve that boundary through the existing preceding window.
      if (!ref && bucket > 0 && bucket === Math.ceil(file.bytes / 32768) - 1)
        ref = await this.lookup(file.windows, String(bucket - 1));
      if (!ref) throw Error("Source window missing");
      return this.read(ref);
    };
    if (request.position) {
      const point = request.position;
      if (
        file.sourceGeometry?.abi !== SOURCE_POSITION_ABI ||
        !Number.isSafeInteger(point.lineNumber) ||
        !Number.isSafeInteger(point.column) ||
        point.lineNumber < 1 ||
        point.column < 1 ||
        point.lineNumber > file.sourceGeometry.lines
      )
        throw Error("Invalid logical source position");
      let low = 0,
        high = file.sourceGeometry.windows ?? Math.max(1, Math.ceil(file.bytes / 32768));
      // The existing authenticated byte-bucket directory also supplies a
      // sorted position index. Only a logarithmic path and the final bounded
      // window are read, including for a single extremely long line.
      while (low + 1 < high) {
        const middle = Math.floor((low + high) / 2),
          window = await read(middle);
        if (sourcePositionBefore(window.geometry, point)) low = middle;
        else high = middle;
      }
      const window = await read(low),
        offset = sourceWindowOffset(window, point);
      return { window, offset, position: sourceWindowPoint(window, offset) };
    }
    const offset = request.offset;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.bytes)
      throw Error("Invalid source offset");
    const bucket = Math.min(
      Math.floor(Math.min(offset, Math.max(0, file.bytes - 1)) / 32768),
      (file.sourceGeometry?.windows ?? Math.max(1, Math.ceil(file.bytes / 32768))) - 1,
    );
    let window = await read(bucket);
    // UTF-8-safe cuts may extend a bucket by up to three bytes. A routing
    // offset (for example start - 1 when reading a neighbour) need not itself
    // be a code point boundary and may still belong to the preceding bucket.
    if (offset < window.start) window = await read(bucket - 1);
    return { window, offset };
  }
  async query(request) {
    if (request.op === "reader") {
      const selected = await this.selected(request.index, request.variant, request.file);
      if (selected.variants)
        return { status: "not-covered", variants: selected.variants, reason: "choose-build-variant" };
      const current = await this.read(selected.index),
        attachment = current.readerFeatures;
      if (!attachment) return { status: "not-covered", reason: "reader-features-not-collected" };
      if (current.abi !== "airi-navigation/9" || Object.keys(attachment).sort().join() !== "index,root")
        throw Error("Incompatible reader navigation attachment");
      navigationRef(attachment.index);
      navigationRef(attachment.root);
      const base = await this.read(attachment.index);
      if (
        base.kind !== "index" ||
        ["project", "request", "snapshot", "inventory"].some((key) => base[key] !== current[key])
      )
        throw Error("Reader navigation build context mismatch");
      const features = new ReaderFeatureReader(this);
      const manifest = await this.lookup(await features.required(attachment.root, "meta"), "value");
      if (
        manifest?.abi !== "airi-reader-registry/1" ||
        !Array.isArray(manifest.contexts) ||
        !manifest.contexts.length ||
        manifest.contexts.length > 64 ||
        manifest.contexts.some((key) => !/^[a-f0-9]{64}$/u.test(key)) ||
        new Set(manifest.contexts).size !== manifest.contexts.length
      )
        throw Error("Invalid reader context registry");
      const scopes = await features.required(attachment.root, "scopes");
      let target;
      if (request.readerContext !== undefined) {
        if (!manifest.contexts.includes(request.readerContext))
          throw Error("Unknown reader language/build context");
        target = await features.required(scopes, request.readerContext);
      } else if (request.file)
        target = await this.lookup(await features.required(attachment.root, "files"), request.file);
      target ??= await features.required(scopes, manifest.contexts[0]);
      const context = await features.context(target, attachment.index);
      if (!manifest.contexts.includes(context.context))
        throw Error("Reader route is outside context registry");
      if (request.file) {
        const source = await this.file(selected.index, request.file);
        const boundRef = await this.lookup(base.files, request.file);
        if (!boundRef) return { status: "not-covered", reason: "file-added-after-reader-collection" };
        const bound = await this.read(boundRef);
        if (source.hash !== bound.hash || source.bytes !== bound.bytes)
          throw Error("Reader source does not match frozen feature context");
      }
      if (request.featureOp === "context")
        return { status: "result", ...context, contexts: manifest.contexts };
      return features.query({
        root: target,
        index: attachment.index,
        op: request.featureOp,
        file: request.file,
        feature: request.feature,
        id: request.item,
        prefix: request.prefix,
        after: request.after,
        limit: request.limit,
        offset: request.offset,
        rangeStart: request.rangeStart,
        rangeEnd: request.rangeEnd,
      });
    }
    if (request.op === "excerptMappings") {
      const map = await this.read(request.map);
      if (map.kind !== "excerpt" || !Array.isArray(request.lines) || request.lines.length > 64)
        throw Error("Invalid excerpt coordinate request");
      const lines = await Promise.all(
        request.lines.map(async ({ line: number, text }) => {
          if (!Number.isSafeInteger(number) || typeof text !== "string") throw Error("Invalid excerpt line");
          const line = await this.lookup(map.lines, String(number));
          if (!line || line.hash !== navigationHash(text)) throw Error("Excerpt coordinates are stale");
          return { line: number, segments: line.segments };
        }),
      );
      return { file: map.file, lines };
    }
    if (request.op === "excerpt") {
      const map = await this.read(request.map);
      if (map.kind !== "excerpt") throw Error("Invalid excerpt map");
      const line = await this.lookup(map.lines, String(request.line));
      if (!line || line.hash !== navigationHash(request.text))
        throw Error("Code was edited or source mapping is stale; navigation is disabled for this line");
      const segment = line.segments.find(([start, end]) => start <= request.offset && request.offset < end);
      return {
        index: map.index,
        file: map.file,
        ...(segment
          ? {
              sourceOffset: segment[2] + request.offset - segment[0],
              ...(await this.resolve(
                map.index,
                map.file,
                segment[2] + request.offset - segment[0],
                request.variant,
              )),
            }
          : { symbols: [], guides: [], uncoveredReason: line.annotation ?? "no-proven-source-offset" }),
      };
    }
    if (request.op === "resolve")
      return {
        index: request.index,
        file: request.file,
        sourceOffset: request.offset,
        ...(await this.resolve(request.index, request.file, request.offset, request.variant)),
      };
    if (request.op === "guide") {
      const selected = await this.selected(request.index, request.variant);
      if (selected.variants) throw Error("Choose a navigation variant before opening a guide");
      const index = await this.read(selected.index);
      if (
        index.kind !== "index" ||
        ![
          "airi-navigation/4",
          "airi-navigation/6",
          "airi-navigation/7",
          "airi-navigation/8",
          "airi-navigation/9",
        ].includes(index.abi)
      )
        throw Error("Incompatible semantic index");
      const ref = await this.lookup(index.guides, request.guide);
      if (!ref) throw Error("Guide missing from immutable index");
      const card = await this.read(ref);
      if (card.kind !== "guide") throw Error("Invalid guide card");
      return card;
    }
    if (request.op === "source-comments") {
      const selected = await this.selected(request.index, request.variant, request.file);
      if (selected.variants) throw Error("Choose a navigation variant before opening source");
      const file = await this.file(selected.index, request.file);
      return { docComments: await this.documentComments(request, file, 0, file.bytes) };
    }
    if (request.op === "source") {
      const selected = await this.selected(request.index, request.variant, request.file);
      if (selected.variants) throw Error("Choose a navigation variant before opening source");
      const file = await this.file(selected.index, request.file);
      const root = await this.read(selected.index);
      const replacement = root.replacements?.find((item) => request.file.startsWith(item.path + "/"));
      const { window, offset, position } = await this.sourceWindow(file, request);
      const docComments = await this.documentComments(request, file, window.start, window.end);
      return {
        ...window,
        code: {
          ...window.code,
          docComments: docComments.map((row) => ({ ...row, offset: row.offset - window.start })),
        },
        file: request.file,
        bytes: file.bytes,
        offset,
        ...(file.sourceGeometry ? { sourceGeometry: file.sourceGeometry } : {}),
        ...(position ? { position } : {}),
        capabilities: await this.fileCapabilities(root, file, window),
        ...(root.readerFeatures ? { readerFeatures: true } : {}),
        ...(file.semanticScope ? { semanticScope: file.semanticScope } : {}),
        ...(replacement ? { replacement } : {}),
      };
    }
    if (request.op === "hover") {
      const selected = await this.selected(request.index, request.variant, request.file);
      if (selected.variants) return { status: "uncovered", variants: selected.variants };
      const file = await this.file(selected.index, request.file);
      if (!Number.isSafeInteger(request.offset) || request.offset < 0 || request.offset > file.bytes)
        throw Error("Invalid hover offset");
      if (
        file.semanticScope &&
        !file.semanticScope.ranges.some(([a, b]) => a <= request.offset && request.offset < b)
      )
        return { status: "uncovered", reason: "outside-document-semantic-scope" };
      if (!file.hovers) return { status: "legacy" };
      const { hoverWindow = 512 } = await this.read(file.hovers);
      const ref = await this.lookup(file.hovers, String(Math.floor(request.offset / hoverWindow)));
      if (!ref) return { status: "uncovered" };
      const page = await this.read(ref);
      if (page.kind !== "hovers") throw Error("Invalid hover page");
      const matches = page.items.filter(
        (item) =>
          item.queryOffset === request.offset || (item.start <= request.offset && request.offset < item.end),
      );
      matches.sort(
        (a, b) =>
          Number(b.queryOffset === request.offset) - Number(a.queryOffset === request.offset) ||
          a.end - a.start - (b.end - b.start) ||
          Number(b.status === "result") - Number(a.status === "result"),
      );
      const match = matches[0];
      if (!match) return { status: "uncovered" };
      if (!match.blocks?.some((block) => block.codeRef)) return match;
      const blocks = await Promise.all(
        match.blocks.map(async (block) => {
          if (!block.codeRef) return block;
          const artifact = await this.read(block.codeRef);
          if (artifact.kind !== "hover-code" || !artifact.code) throw Error("Invalid hover code resource");
          return { ...block, code: artifact.code };
        }),
      );
      return { ...match, blocks };
    }
    if (request.op === "relations") {
      if (
        !["definitions", "declarations", "typeDefinitions", "implementations", "references"].includes(
          request.action,
        )
      )
        throw Error("Unsupported navigation action");
      const selected = await this.selected(request.index, request.variant);
      if (selected.variants) throw Error("Choose a navigation variant before viewing relations");
      const index = await this.read(selected.index),
        ref = await this.lookup(index.symbols, request.symbol);
      if (!ref) throw Error("Symbol missing from immutable index");
      const symbol = ref.tag === "symbol-record" ? ref : await this.read(ref);
      const relation = symbol[request.action];
      return {
        name: symbol.name,
        kind: symbol.kind,
        hover: symbol.hover,
        status: symbol.status,
        capabilities: symbol.capabilities,
        relationStatus: symbol.relationStatus?.[request.action],
        ...(symbol.relationStatus?.[request.action] === "failed"
          ? {
              reason:
                symbol.relationErrors?.[request.action]?.reason ?? "static-language-service-query-failed",
              failure: symbol.relationErrors?.[request.action] ?? null,
            }
          : {}),
        ...(symbol.relationStatus?.[request.action] === "out-of-scope"
          ? { reason: "outside-document-semantic-scope" }
          : {}),
        ...(["airi-navigation/8", "airi-navigation/9"].includes(index.abi)
          ? { scopeLabel: "仅统计文档索引范围" }
          : {}),
        ...(Array.isArray(relation)
          ? { items: relation, after: null }
          : await this.list(relation, { after: request.after })),
      };
    }
    if (request.op === "symbol") {
      const selected = await this.selected(request.index, request.variant);
      if (selected.variants) throw Error("Choose a navigation variant before viewing a symbol");
      const index = await this.read(selected.index);
      const ref = await this.lookup(index.symbols, request.symbol);
      if (!ref) throw Error("Symbol missing from immutable index");
      const symbol = ref.tag === "symbol-record" ? ref : await this.read(ref);
      return {
        name: symbol.name,
        kind: symbol.kind,
        hover: symbol.hover,
        status: symbol.status,
        capabilities: symbol.capabilities,
        relationStatus: symbol.relationStatus,
        relationReasons: symbol.relationReasons,
        ...(symbol.relationErrors
          ? {
              relationErrorCodes: Object.fromEntries(
                Object.entries(symbol.relationErrors).map(([action, failure]) => [
                  action,
                  failure.response?.error?.code,
                ]),
              ),
            }
          : {}),
        available: Object.fromEntries(
          ["definitions", "declarations", "typeDefinitions", "implementations", "references"].map(
            (action) => [
              action,
              Array.isArray(symbol[action]) ? symbol[action].length > 0 : Boolean(symbol[action]),
            ],
          ),
        ),
      };
    }
    throw Error("Unknown navigation query");
  }
}
