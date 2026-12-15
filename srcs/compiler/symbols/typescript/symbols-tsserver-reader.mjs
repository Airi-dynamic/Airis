/** Read-only source-reader answers from tsserver, not a synthetic compiler
 * symbol walk. Conversion follows Monaco 0.56.0's exact vscodeRef; semantic
 * answers remain raw service responses with frozen input/context identities.
 * Source: microsoft/vscode, MIT, f487add297079a02eb836810185b165e50cadabc,
 * extensions/typescript-language-features/src/languageFeatures/{documentSymbol,
 * workspaceSymbols,callHierarchy,inlayHints}.ts. No upstream code is vendored. */
import path from "node:path";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { TsServerSourceCoordinates } from "./symbols-tsserver.mjs";
import { tsResponseSourceBindings } from "./symbols-tsserver-frozen-paths.mjs";

export const TS_READER_ABI = "tsserver-static-reader-features/2";
export const TS_READER_UPSTREAM = "f487add297079a02eb836810185b165e50cadabc";
const tags = (value) => (value?.kindModifiers?.split(",").includes("deprecated") ? ["deprecated"] : []);
const contains = (a, b) => a.start <= b.start && b.end <= a.end;
const intersects = (a, b) => a.start <= b.end && b.start <= a.end;
const feature = (items, extra = {}) => ({
  status: items.length ? "result" : "queried-empty",
  items,
  ...extra,
});

/** All protocol coordinates are validated before exposing byte ranges. */
export function tsReaderSource(name, text, expectedHash = digest(text)) {
  if (digest(text) !== expectedHash) throw Error(`reader feature source digest mismatch: ${name}`);
  const bom = text.startsWith("\ufeff") ? 3 : 0;
  const compilerText = bom ? text.slice(1) : text;
  const coordinates = new TsServerSourceCoordinates(compilerText);
  // tsserver ScriptInfo may encode EOF as the last physical line's offset,
  // including its CRLF, rather than the following empty line. Range endpoints
  // may include those actual bytes; query/hint positions remain strict below.
  const rangeByte = ({ line, offset }) => {
    const starts = coordinates.starts;
    if (
      !Number.isSafeInteger(line) ||
      !Number.isSafeInteger(offset) ||
      line < 1 ||
      offset < 1 ||
      line > starts.length
    )
      throw Error("invalid tsserver range coordinate");
    const at = starts[line - 1] + offset - 1;
    const physicalEnd = line < starts.length ? starts[line] : compilerText.length;
    if (at > physicalEnd) throw Error("tsserver range column outside physical source line");
    const prior = compilerText.charCodeAt(at - 1),
      next = compilerText.charCodeAt(at);
    if (prior >= 0xd800 && prior <= 0xdbff && next >= 0xdc00 && next <= 0xdfff)
      throw Error("tsserver range coordinate splits a surrogate pair");
    const checkpoints = coordinates.checkpoints;
    let low = 0,
      high = checkpoints.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (checkpoints[mid][0] <= at) low = mid + 1;
      else high = mid;
    }
    const [index, bytes] = checkpoints[low - 1];
    return bom + bytes + Buffer.byteLength(compilerText.slice(index, at));
  };
  return {
    name,
    text,
    compilerText,
    hash: expectedHash,
    coordinates,
    span(raw) {
      const start = rangeByte(raw.start),
        end = rangeByte(raw.end);
      if (end < start) throw Error("tsserver reader range is reversed");
      return { start, end };
    },
    byte(raw) {
      return coordinates.byte(raw) + bom;
    },
    position(offset) {
      if (!Number.isSafeInteger(offset) || offset < bom || offset > Buffer.byteLength(text))
        throw Error("reader query byte offset outside frozen source");
      const bytes = Buffer.from(compilerText).subarray(0, offset - bom);
      const prefix = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return coordinates.position(prefix.length);
    },
  };
}

/** Preserve merged spans and nested ownership just as the native outline does.
 * Imported aliases and anonymous placeholders are not stand-alone entries. */
export function tsReaderOutline(tree, source, context) {
  if (
    !tree ||
    typeof tree.kind !== "string" ||
    !Array.isArray(tree.spans) ||
    !Array.isArray(tree.childItems ?? [])
  )
    throw Error("invalid tsserver navtree response");
  const convert = (item) => {
    if (typeof item.text !== "string" || typeof item.kind !== "string" || !Array.isArray(item.spans))
      throw Error("invalid tsserver outline entry");
    let include = item.kind !== "alias" && !!item.text && !["<function>", "<class>"].includes(item.text);
    const children = new Set(item.childItems ?? []),
      output = [];
    if (!include && !children.size) return output;
    for (const raw of item.spans) {
      const range = source.span(raw),
        converted = [];
      for (const child of children) {
        if (!Array.isArray(child.spans)) throw Error("invalid tsserver child outline spans");
        if (child.spans.some((span) => intersects(range, source.span(span)))) {
          const value = convert(child);
          converted.push(...value);
          include ||= value.length > 0;
          children.delete(child);
        }
      }
      let selection = item.nameSpan ? source.span(item.nameSpan) : range;
      if (!contains(range, selection)) selection = range;
      const name =
        item.kind === "getter"
          ? `(get) ${item.text}`
          : item.kind === "setter"
            ? `(set) ${item.text}`
            : item.text;
      if (include)
        output.push({
          id: keyOf(TS_READER_ABI, context, source.name, item.kind, name, range, selection),
          file: source.name,
          name,
          kind: item.kind,
          range,
          selection,
          tags: tags(item),
          children: converted,
        });
    }
    return output;
  };
  return (tree.childItems ?? []).flatMap(convert);
}

/** Collect separately from the existing hover/definition adapter while its
 * migration is in progress. No successful static-delivery claim is produced;
 * the caller must pack and verify these answers and their closed source set. */
export async function collectTsReaderFeatures({
  session,
  sources,
  names,
  context,
  beforeSave,
  onRaw,
  signal,
  highlightOffsets = {},
  limits = {},
  request,
  finishFile,
}) {
  if (
    typeof beforeSave !== "function" ||
    !context ||
    !/^[a-f0-9]{64}$/u.test(session.toolchain?.digest ?? "")
  )
    throw Error("frozen reader context, toolchain and input seal required");
  const budget = { symbols: 20000, ...limits };
  if (Object.values(budget).some((value) => !Number.isSafeInteger(value) || value < 1))
    throw Error("invalid reader feature budget");
  const sorted = [...new Set(names)].sort();
  if (!sorted.length) throw Error("reader features require selected frozen sources");
  const byFile = new Map([...sources].map(([absolute, source]) => [path.resolve(absolute), source]));
  const byName = new Map([...byFile.values()].map((source) => [source.name, source]));
  if (byName.size !== byFile.size) throw Error("ambiguous frozen reader source identities");
  const selected = new Map(
    sorted.map((name) => {
      const absolute = session.file(name),
        source = byFile.get(absolute);
      if (!source || source.name !== name) throw Error(`reader feature source is not frozen: ${name}`);
      return [name, { absolute, source }];
    }),
  );
  let queries = 0,
    responseBytes = 0;
  const raw = [],
    boundaries = [],
    files = {};
  const identity = keyOf(
    TS_READER_ABI,
    context,
    session.toolchain.digest,
    [...byFile.values()].map((source) => [source.name, source.hash]).sort(),
    highlightOffsets,
    budget,
  );
  const check = () => {
    if (signal?.aborted) throw signal.reason ?? Error("reader feature collection cancelled");
  };
  const query = async (command, args) => {
    check();
    queries++;
    if (budget.queries !== undefined && queries > budget.queries)
      throw Error("reader feature query budget exhausted; no success result");
    const captured = request
      ? await request(command, args, { signal })
      : { response: await session.request(command, args, { signal }), reused: false };
    const { response } = captured;
    responseBytes += Buffer.byteLength(JSON.stringify(response));
    if (budget.bytes !== undefined && responseBytes > budget.bytes)
      throw Error("reader feature response budget exhausted; no success result");
    const answer = {
      command,
      arguments: args,
      response: captured.originalResponse ?? response,
      requestDirectory: session.directory,
      sourceBindings:
        captured.sourceBindings ?? tsResponseSourceBindings(response, byFile, session.directory),
      reused: captured.reused === true,
      ...(captured.directory ? { directory: captured.directory } : {}),
    };
    raw.push(answer);
    await onRaw?.(answer);
    check();
    await beforeSave();
    return response.success ? response.body : undefined;
  };
  const location = (raw, from, action) => {
    if (!raw || typeof raw.file !== "string" || !path.isAbsolute(raw.file))
      throw Error(`invalid tsserver ${action} file location`);
    const source = byFile.get(path.resolve(raw.file));
    if (!source) {
      boundaries.push({ from, action, file: raw.file, reason: "unfrozen-source" });
      return null;
    }
    return { file: source.name, ...source.span(raw) };
  };
  const hierarchyItem = (item, from) => {
    const range = location({ file: item.file, ...item.span }, from, "callHierarchy");
    if (!range) return null;
    const selection = location({ file: item.file, ...item.selectionSpan }, from, "callHierarchy");
    if (typeof item.name !== "string" || typeof item.kind !== "string" || !contains(range, selection))
      throw Error("invalid tsserver call hierarchy item");
    const fileItem =
      item.kind === "script" ||
      (item.kind === "module" &&
        item.selectionSpan.start.line === 1 &&
        item.selectionSpan.start.offset === 1);
    const name = fileItem ? path.posix.basename(range.file) : item.name;
    return {
      id: keyOf(
        TS_READER_ABI,
        identity,
        range.file,
        range.start,
        range.end,
        selection.start,
        selection.end,
        item.kind,
      ),
      file: range.file,
      name,
      kind: item.kind,
      range: { start: range.start, end: range.end },
      selection: { start: selection.start, end: selection.end },
      detail: fileItem ? path.posix.dirname(range.file) : (item.containerName ?? ""),
      tags: tags(item),
    };
  };
  await beforeSave({ full: true });
  const nav = await query("navto", { searchValue: "", maxResultCount: budget.symbols + 1 });
  if (!Array.isArray(nav)) throw Error("tsserver omitted workspace symbol response");
  const workspaceSymbols = [];
  for (const item of nav.slice(0, budget.symbols)) {
    if (item.kind === "alias" && !item.containerName) continue;
    const target = location(item, "workspace", "symbolSearch");
    if (!target) continue;
    if (typeof item.name !== "string" || typeof item.kind !== "string")
      throw Error("invalid tsserver workspace symbol");
    workspaceSymbols.push({
      ...target,
      name: item.name + (["function", "method"].includes(item.kind) ? "()" : ""),
      kind: item.kind,
      detail: item.containerName ?? "",
      tags: tags(item),
    });
  }
  const initialHierarchy = [];
  for (const [name, { absolute, source }] of selected) {
    const tree = await query("navtree", { file: absolute });
    const outline = tsReaderOutline(tree, source, identity);
    const roots = [{ line: 1, offset: 1 }];
    const walk = (items) => {
      for (const item of items) {
        roots.push(source.position(item.selection.start));
        walk(item.children);
      }
    };
    walk(outline);
    const diagnostics = [];
    for (const command of [
      "syntacticDiagnosticsSync",
      "semanticDiagnosticsSync",
      "suggestionDiagnosticsSync",
    ]) {
      const values = await query(command, { file: absolute });
      if (!Array.isArray(values)) throw Error(`tsserver omitted ${command}`);
      for (const value of values) {
        if (typeof value.text !== "string" || typeof value.category !== "string")
          throw Error("invalid tsserver diagnostic");
        const related = [];
        for (const info of value.relatedInformation ?? []) {
          const span = info.span && location(info.span, name, "diagnostics");
          related.push({
            message: info.message,
            category: info.category,
            code: info.code,
            ...(span ? { location: span } : {}),
          });
        }
        diagnostics.push({
          file: name,
          ...source.span(value),
          message: value.text,
          severity: value.category,
          code: value.code,
          source: value.source ?? "tsserver",
          tags: [
            ...(value.reportsDeprecated ? ["deprecated"] : []),
            ...(value.reportsUnnecessary ? ["unnecessary"] : []),
          ],
          related,
        });
      }
    }
    await query("configure", {
      file: absolute,
      formatOptions: {},
      preferences: {
        displayPartsForJSDoc: true,
        includeInlayParameterNameHints: "all",
        includeInlayParameterNameHintsWhenArgumentMatchesName: false,
        includeInlayVariableTypeHints: true,
        includeInlayVariableTypeHintsWhenTypeMatchesName: false,
        includeInlayPropertyDeclarationTypeHints: true,
        includeInlayFunctionLikeReturnTypeHints: true,
        includeInlayFunctionParameterTypeHints: true,
        includeInlayEnumMemberValueHints: true,
      },
    });
    const hints = await query("provideInlayHints", {
      file: absolute,
      start: 0,
      length: source.compilerText.length,
    });
    if (!Array.isArray(hints)) throw Error("tsserver omitted inlay hint response");
    const inlayHints = hints.map((hint) => {
      if (typeof hint.text !== "string" || !["Type", "Parameter", "Enum"].includes(hint.kind))
        throw Error("invalid tsserver inlay hint");
      return {
        file: name,
        offset: source.byte(hint.position),
        label: hint.text,
        kind: hint.kind,
        paddingLeft: hint.whitespaceBefore === true,
        paddingRight: hint.whitespaceAfter === true,
        ...(hint.displayParts
          ? {
              parts: hint.displayParts.map((part) => {
                const target = part.span && location(part.span, name, "inlayHints");
                return { label: part.text, ...(target ? { location: target } : {}) };
              }),
            }
          : {}),
      };
    });
    const highlights = [];
    // Match the bounded native reader policy: real answers at file entry and
    // outline selections by default; explicitly configured offsets replace it.
    const selectedHighlightOffsets = highlightOffsets[name] ?? roots.map((position) => source.byte(position));
    for (const offset of [...new Set(selectedHighlightOffsets)].sort((a, b) => a - b)) {
      const values = await query("documentHighlights", {
        file: absolute,
        ...source.position(offset),
        filesToSearch: [...selected.values()].map((item) => item.absolute),
      });
      if (values !== undefined && !Array.isArray(values)) throw Error("invalid tsserver document highlights");
      const items = [];
      for (const value of values ?? [])
        for (const span of value.highlightSpans ?? []) {
          const target = location({ file: value.file, ...span }, name, "documentHighlight");
          if (target) items.push({ ...target, kind: span.kind });
        }
      highlights.push({ offset, ...feature(items) });
    }
    const prepare = [];
    for (const position of new Map(roots.map((item) => [JSON.stringify(item), item])).values()) {
      const value = await query("prepareCallHierarchy", { file: absolute, ...position });
      const nodes = (Array.isArray(value) ? value : value ? [value] : [])
        .map((item) => hierarchyItem(item, name))
        .filter(Boolean);
      initialHierarchy.push(...nodes);
      prepare.push({ offset: source.byte(position), ...feature(nodes.map((node) => node.id)) });
    }
    files[name] = {
      sourceHash: source.hash,
      context: identity,
      outline: feature(outline),
      diagnostics: feature(diagnostics, { defaultEnabled: false }),
      inlayHints: feature(inlayHints, { defaultEnabled: false }),
      documentHighlights: {
        status: highlights.length ? "result" : "not-covered",
        items: highlights,
        complete: false,
        coverage:
          highlightOffsets[name] === undefined ? "outline-selections-and-file-entry" : "explicit-positions",
      },
      callHierarchy: {
        status: prepare.some((item) => item.items.length) ? "result" : "queried-empty",
        items: prepare,
        coverage: "outline-selections-and-file-entry",
      },
      typeHierarchy: { status: "unsupported", reason: "tsserver has no native type hierarchy command" },
    };
    await finishFile?.(name);
  }
  const pending = [...new Map(initialHierarchy.map((node) => [node.id, node])).values()],
    hierarchy = {};
  const queued = new Set(pending.map((node) => node.id));
  let head = 0,
    hierarchyCount = 0;
  while (head < pending.length) {
    const node = pending[head++];
    if (hierarchy[node.id]) continue;
    hierarchyCount++;
    if (budget.hierarchy !== undefined && hierarchyCount > budget.hierarchy)
      throw Error("reader hierarchy budget exhausted; no success result");
    const item = [...selected.values()].find((value) => value.source.name === node.file);
    // A frozen compiler/library target may be displayed, but is not a queried
    // hierarchy leaf. Explicitly retain this boundary instead of inventing []
    if (!item) {
      boundaries.push({
        from: node.id,
        action: "callHierarchy",
        file: node.file,
        reason: "frozen-target-outside-selected-reader-scope",
      });
      hierarchy[node.id] = {
        ...node,
        incoming: { status: "not-covered" },
        outgoing: { status: "not-covered" },
      };
      continue;
    }
    const args = { file: item.absolute, ...item.source.position(node.selection.start) };
    const record = { ...node };
    for (const [direction, command] of [
      ["incoming", "provideCallHierarchyIncomingCalls"],
      ["outgoing", "provideCallHierarchyOutgoingCalls"],
    ]) {
      const values = await query(command, args);
      if (values !== undefined && !Array.isArray(values))
        throw Error("invalid tsserver call hierarchy response");
      const edges = [];
      for (const value of values ?? []) {
        const target = hierarchyItem(direction === "incoming" ? value.from : value.to, node.file);
        if (!target) continue;
        const source = byName.get(direction === "incoming" ? target.file : node.file);
        if (!source || !Array.isArray(value.fromSpans)) throw Error("invalid tsserver call-site source");
        edges.push({
          item: target.id,
          from: value.fromSpans.map((span) => ({ file: source.name, ...source.span(span) })),
        });
        if (!queued.has(target.id)) {
          queued.add(target.id);
          pending.push(target);
        }
      }
      record[direction] = feature(edges);
    }
    hierarchy[node.id] = record;
  }
  check();
  await beforeSave({ full: true });
  return {
    abi: TS_READER_ABI,
    context: identity,
    upstream: TS_READER_UPSTREAM,
    toolDigest: session.toolchain.digest,
    sourceIdentities: Object.fromEntries(
      [...byName]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, source]) => [name, { hash: source.hash, bytes: Buffer.byteLength(source.text) }]),
    ),
    files,
    workspaceSymbols: feature(workspaceSymbols, {
      complete: nav.length <= budget.symbols && !boundaries.some((item) => item.action === "symbolSearch"),
      scope: "frozen-files",
      truncated: nav.length > budget.symbols,
    }),
    hierarchy,
    boundaries,
    raw,
    counters: { queries, responseBytes },
    boundary:
      "Actual sealed tsserver reader answers only; production packing, closed static delivery, UI and PRE acceptance remain required",
  };
}
