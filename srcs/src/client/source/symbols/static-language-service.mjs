import { copyReaderText } from "../../clipboard.ts";
import { readingExperienceAction } from "../../reading/reading-experience.ts";
import { codeCommands, readerCommandIds, readerFeatureAvailable } from "../../code/code-commands.mjs";
import { createReaderFeaturePanel } from "../../reader/preferences/reader-feature-panel.mjs";
import { createCodeSourceCoordinates } from "../../code/code-source-coordinates.mjs";
import {
  createCodeWindowPositions,
  createCodeWindowPositionBuilder,
} from "../../../shared/source/code-window-positions.mjs";
import { documentHighlightProvider } from "../../reading/document-highlights.mjs";
import { bytePosition, positionByte, mergeCodeWindows } from "../../../shared/source/code-windows.mjs";
import { createSourceReader } from "../source-reader.mjs";
import { readSourceSelection } from "../source-selection.mjs";
import { createImmutableModelCache } from "../../resources/immutable-model-cache.mjs";
import { sourceWindowPoint } from "../../../shared/source/source-window-geometry.mjs";
import { sourceLocationPreview } from "../../../shared/source/source-location-preview.mjs";
import { SourceReferenceVisits, sourceReferenceViewKey } from "../history/source-reference-visits.mjs";
import { SourcePeekHistory } from "../history/source-peek-history.mjs";
import { replaceHoverCodeBlock } from "../../../shared/source/hover-markdown-blocks.mjs";
import {
  supportsNavigationAction,
  contextNavigationCapabilities,
  staticQueryPosition,
  staticHoverPosition,
  historicalSourceFallback,
  navigationActionUnavailable,
  unavailableCodeAction,
} from "../../code/code-menu-capabilities.mjs";

const actions = [
  ["goto", "转到定义"],
  ["definitions", "速览定义"],
  ["declarations", "速览声明"],
  ["typeDefinitions", "速览类型定义"],
  ["implementations", "速览实现"],
  ["references", "查找所有引用"],
  ["source", "查看对应历史源码"],
];
const textEncoder = new TextEncoder();
const escapeMarkdown = (text) => String(text).replace(/[\\`*_{}[\]<>]/g, "\\$&");
const RESOLVED_LIMIT = 32;
const commentRequest = (context) => (context ? { comments: context.comments } : {});
export function showNavigationFailure(error, { retry, dismiss }) {
  const feedback = document.createElement("div");
  feedback.className = "airi-navigation-failure reader-notice reader-notice--toast";
  const message = document.createElement("span");
  message.setAttribute("role", "alert");
  message.textContent = `源码操作失败：${error.message}`;
  feedback.append(message);
  const button = (label, activate) => {
    const node = document.createElement("button");
    node.type = "button";
    node.className = "reader-notice-action";
    node.textContent = label;
    node.onclick = () => {
      feedback.remove();
      activate();
    };
    feedback.append(node);
  };
  button("重试", retry);
  button("关闭", dismiss);
  const overlay = globalThis.__AIRI_MONACO_OVERLAYS__;
  if (!overlay) feedback.style.zIndex = "var(--layer-cv, 2200)";
  (overlay ?? document.body).append(feedback);
  return { element: feedback, outcome: "failed" };
}

function excerptRequest(host, position, start = 0, variant) {
  const context = host?.closest("[data-symbols-map]"),
    line = host?.querySelectorAll("[data-symbol-line]")[start + position.lineNumber - 1];
  if (!context || !line) return null;
  variant ??= context.dataset.symbolVariant;
  return {
    op: "excerpt",
    map: JSON.parse(context.dataset.symbolsMap),
    line: Number(line.dataset.symbolLine),
    text: line.textContent,
    offset: textEncoder.encode(line.textContent.slice(0, position.column - 1)).length,
    ...(variant ? { variant } : {}),
  };
}

async function resolveInspection(query, request, signal) {
  const resolved = await query(request, signal);
  if (resolved.variants)
    return {
      ...resolved,
      reason: `此处有多个构建目标，请通过右键菜单选择：${resolved.variants.join("、")}`,
    };
  const symbols = await Promise.all(
    resolved.symbols.map(async (symbol) => ({
      symbol,
      ...(await query({ op: "symbol", index: resolved.index, variant: resolved.variant, symbol }, signal)),
    })),
  );
  return {
    ...resolved,
    symbols,
    reason:
      {
        "outside-document-semantic-scope": "此位置超出当前文档索引范围。",
        "comment-only": "这是文档补充的注释，没有对应的原文件位置。",
        "no-proven-source-offset": "这处摘录没有可核对的原文件位置。",
      }[resolved.uncoveredReason] ?? "源码索引没有记录当前位置的符号关系。",
  };
}

/** The painted source already proves the clicked excerpt coordinates. Start
 * that query while Monaco loads; its eventual model must confirm the exact
 * request, including Monaco's language-specific word-tail adjustment. */
export function prepareColdStaticInspection(host, position, query, signal) {
  const request = excerptRequest(host, position);
  if (!request) return;
  const result = resolveInspection(query, request, signal);
  // Closing before Monaco arrives abandons this consumer, not a UI error.
  void result.catch(() => {});
  return { request, result };
}

export function createStaticLanguageService({ monaco, query, sourceComments = async () => undefined }) {
  let active = null,
    generation = 0,
    modelSequence = 0,
    paging,
    historyTask;
  const cancelPaging = () => {
    paging?.controller.abort();
    (paging?.session ?? active)?.peek.pageState("");
    paging = undefined;
  };
  let history = new SourcePeekHistory(monaco);
  const cancelHistory = () => {
    historyTask?.controller.abort();
    (historyTask?.session ?? active)?.peek.historyState("");
    historyTask = undefined;
  };
  // Resolution is async, but Monaco builds a context menu synchronously from the context keys
  // at the instant it opens — and it moves the caret to the clicked token immediately before.
  // Without a synchronous answer the menu is built from keys that a still-pending update has
  // just cleared, so a right-click straight onto a token offers only "Copy". Memoizing every
  // resolution by its exact request lets a position that was already resolved (by the hover
  // provider, by a pointer move, or by the caret simply landing there) answer in the same tick.
  const resolvedRequests = new Map();
  const resolvingRequests = new Map();
  const lookup = (request) => {
    if (!request) return undefined;
    const key = JSON.stringify(request),
      known = resolvedRequests.get(key);
    if (known === undefined) return undefined;
    resolvedRequests.delete(key);
    resolvedRequests.set(key, known);
    return known;
  };
  const remember = (key, value) => {
    resolvedRequests.delete(key);
    resolvedRequests.set(key, value);
    while (resolvedRequests.size > RESOLVED_LIMIT)
      resolvedRequests.delete(resolvedRequests.keys().next().value);
    return value;
  };
  const resolving = (request, operation) => {
    const key = JSON.stringify(request),
      pending = operation.then((resolved) => remember(key, resolved));
    resolvingRequests.set(key, pending);
    const clearPending = () => {
      if (resolvingRequests.get(key) === pending) resolvingRequests.delete(key);
    };
    void pending.then(clearPending, clearPending);
    return pending;
  };
  const close = () => {
    cancelPaging();
    cancelHistory();
    generation++;
    const old = active;
    active = null;
    old?.peek.dispose();
    old?.release?.();
    history = new SourcePeekHistory(monaco);
  };
  const sourceReader = createSourceReader({
    monaco,
    query,
    bind,
    closePeek: close,
    loadWindow: (link, offset, signal) => source(link, offset, signal, "workspace"),
    readCopy: (link, selection, signal) => readSourceSelection(query, link.binding, selection, signal),
    acquireSource: async (link, signal) => {
      // The standalone workspace is a source view, not a document excerpt.
      // Explicit null also disables annotations embedded in older source indexes.
      const context = { comments: null, generation: "native" };
      signal.throwIfAborted();
      const acquired = await navigationModels.acquire(sourceKey(link), { link, context }, signal);
      try {
        return { ...acquired, view: await acquired.refreshComments(context, signal) };
      } catch (error) {
        acquired.dispose();
        throw error;
      }
    },
  });
  const uriFor = (index, variant, file) =>
    monaco.Uri.from({
      scheme: "airi-source",
      authority: index.hash,
      path: "/" + file,
      query: variant ? `variant=${encodeURIComponent(variant)}` : "",
    });
  // Monaco resolves a definition's model before invoking an opener. Its preview
  // needs only the target's authenticated source window; the opener retains the
  // real file range separately. Never prepare an entire file for this preflight.
  const sourceKey = (link) =>
    JSON.stringify([
      link.binding.index.hash,
      link.binding.index.data,
      link.binding.index.bytes,
      link.binding.variant ?? null,
      link.binding.location.file,
    ]);
  const navigationModels = createImmutableModelCache({
    isPinned: (value) => monaco.editor.getEditors().some((editor) => editor.getModel() === value.model),
    load: async ({ link, context }, signal) => {
      const { index, variant, location } = link.binding,
        windows = [],
        positionBuilder = createCodeWindowPositionBuilder();
      let offset = 0,
        bytes;
      do {
        const part = await query(
          {
            op: "source",
            index,
            variant,
            file: location.file,
            offset,
            ...commentRequest(context),
          },
          signal,
        );
        signal.throwIfAborted();
        windows.push(part);
        positionBuilder.append(part);
        bytes = part.bytes;
        if (part.end <= offset && part.end < bytes) throw Error("源码分片没有前进");
        offset = part.end;
      } while (offset < bytes);
      let view = mergeCodeWindows(windows);
      const positions = positionBuilder.finish(view.text);
      // One URI for both paths: native definition resolution needs airi-navigation,
      // while the reader's file identity comes from the immutable binding.
      const uri = uriFor(index, variant, location.file).with({ scheme: "airi-navigation" });
      const existing = monaco.editor.getModel(uri);
      if (existing && existing.getValue() !== view.text) throw Error("冻结源码模型身份冲突");
      const model = existing ?? monaco.editor.createModel(view.text, "plaintext", uri);
      const tokens = existing ? null : globalThis.__AIRI_CODE_TOKENS__.attach(model, view.code);
      if (existing) globalThis.__AIRI_CODE_TOKENS__.updateDocumentComments(model, view.code.docComments);
      // A borrowed model is never disposed by this cache.
      let commentGeneration = context?.generation ?? "native",
        commentRevision = 0;
      return {
        model,
        get view() {
          return view;
        },
        positions,
        capabilities: windows[0]?.capabilities,
        readerFeatures: windows[0]?.readerFeatures,
        language: tokens?.language ?? model.getLanguageId(),
        bytes: view.text.length * 2,
        async refreshComments(current, signal) {
          const next = current?.generation ?? "native";
          const revision = ++commentRevision;
          if (next === commentGeneration) return view;
          const result = await query(
            {
              op: "source-comments",
              index,
              variant,
              file: location.file,
              ...commentRequest(current),
            },
            signal,
          );
          if (revision === commentRevision) {
            globalThis.__AIRI_CODE_TOKENS__.updateDocumentComments(model, result.docComments);
            view = { ...view, code: { ...view.code, docComments: result.docComments } };
            commentGeneration = next;
          }
          return view;
        },
        dispose() {
          if (!existing) {
            tokens?.dispose();
            model.dispose();
          }
        },
      };
    },
  });
  const windowModels = createImmutableModelCache({
    isPinned: (value) => monaco.editor.getEditors().some((editor) => editor.getModel() === value.model),
    load({ windows, uri }, signal) {
      signal.throwIfAborted();
      const view = mergeCodeWindows(windows),
        positions = createCodeWindowPositions(windows, view.text),
        // Monaco removes an initial BOM. A nonzero window's U+FEFF is content;
        // protect it during construction, then remove only our own sentinel.
        preserveFirst = view.start > 0 && view.text.startsWith("\uFEFF"),
        model = monaco.editor.createModel(
          (preserveFirst ? "_" : "") + view.text,
          "plaintext",
          uri.with({ fragment: `window-${++modelSequence}` }),
        );
      let tokens;
      try {
        if (preserveFirst) model.applyEdits([{ range: new monaco.Range(1, 1, 1, 2), text: "" }]);
        tokens = globalThis.__AIRI_CODE_TOKENS__.attach(model, view.code);
        return {
          ...view,
          positions,
          model,
          firstColumn: windows[0].geometry?.column ?? 1,
          language: tokens.language,
          // This is cache residency, not the immutable file's byte extent.
          bytes: view.text.length * 3,
          dispose() {
            tokens.dispose();
            model.dispose();
          },
        };
      } catch (error) {
        tokens?.dispose();
        model.dispose();
        throw error;
      }
    },
  });
  const definitionModels = createImmutableModelCache({
    isPinned: (value) => monaco.editor.getEditors().some((editor) => editor.getModel() === value.model),
    async load({ link }, signal) {
      const lease = await source(link, undefined, signal, "definition");
      return { ...lease, bytes: lease.text.length * 2 };
    },
  });
  async function ensureNavigationModel(link) {
    const context = await sourceComments(link.binding.index);
    const key = JSON.stringify([
      sourceKey(link),
      Math.floor(link.binding.location.start / 32768),
      context?.generation ?? "native",
    ]);
    const value = await definitionModels.get(key, { link });
    const point = (offset) =>
        value.binding.positions(Math.max(value.start, Math.min(value.end, offset)) - value.start),
      from = point(link.binding.location.start),
      to = point(link.binding.location.end);
    return {
      uri: value.model.uri,
      range: new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column),
    };
  }
  async function source(link, offset = link.binding.location.start, signal, consumer) {
    signal?.throwIfAborted();
    const { index, variant, location } = link.binding;
    const context =
      consumer === "workspace" ? { comments: null, generation: "native" } : await sourceComments(index);
    signal?.throwIfAborted();
    const center = await query(
      {
        op: "source",
        index,
        file: location.file,
        offset,
        variant,
        ...commentRequest(context),
      },
      signal,
    );
    signal?.throwIfAborted();
    const leaseFor = async (windows, lifetime = signal) => {
      // A navigation alias identifies the request, not a different immutable
      // window. Keep one model per reading surface: semantic providers are
      // registered per editor, so simultaneous editors must not share a model
      // and accidentally answer each other's hover/definition requests.
      const uri = uriFor(index, variant, location.file),
        key = JSON.stringify([
          consumer,
          sourceKey(link),
          context?.generation ?? "native",
          uri.toString(),
          windows.map(({ start, end }) => [start, end]),
        ]),
        resource = await windowModels.acquire(key, { windows, uri }, lifetime);
      try {
        const { positions } = resource,
          from = positions(Math.max(0, Math.min(resource.end, location.start) - resource.start)),
          to = positions(Math.max(0, Math.min(resource.end, location.end) - resource.start));
        return {
          ...resource,
          bytes: center.bytes,
          sourceGeometry: center.sourceGeometry,
          loadOffset: offset,
          selection: new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column),
          binding: {
            index,
            variant,
            file: location.file,
            start: resource.start,
            text: resource.text,
            byteLength: resource.end - resource.start,
            positions,
            capabilities: center.capabilities,
          },
        };
      } catch (error) {
        resource.dispose();
        throw error;
      }
    };
    // The requested source is usable before neighbouring resources arrive. The
    // widget extends this lease in the background without moving the read point.
    const lease = await leaseFor([center]);
    if (center.start || center.end < center.bytes)
      lease.extend = async () => {
        const operation = new AbortController(),
          lifetime = signal ? AbortSignal.any([signal, operation.signal]) : operation.signal;
        try {
          const windows = (
            await Promise.all([
              center.start
                ? query(
                    {
                      op: "source",
                      index,
                      file: location.file,
                      offset: center.start - 1,
                      variant,
                      ...commentRequest(context),
                    },
                    lifetime,
                  )
                : null,
              center,
              center.end < center.bytes
                ? query(
                    {
                      op: "source",
                      index,
                      file: location.file,
                      offset: center.end,
                      variant,
                      ...commentRequest(context),
                    },
                    lifetime,
                  )
                : null,
            ])
          ).filter(Boolean);
          lifetime.throwIfAborted();
          return await leaseFor(windows, lifetime);
        } finally {
          operation.abort();
        }
      };
    return lease;
  }
  function requestFor(record, position, exact = false) {
    if (!exact) position = staticQueryPosition(record.model, position);
    if (record.request) return { ...record.request, ...(record.variant ? { variant: record.variant } : {}) };
    if (record.binding)
      return {
        op: "resolve",
        index: record.binding.index,
        file: record.binding.file,
        offset:
          record.binding.start +
          (record.binding.positions?.byteOffset(position) ?? positionByte(record.binding.text, position)),
        ...((record.variant ?? record.binding.variant)
          ? { variant: record.variant ?? record.binding.variant }
          : {}),
      };
    return excerptRequest(record.host, position, record.start, record.variant);
  }
  async function inspect(record, position, cancellation, exact = false) {
    const request = requestFor(record, position, exact);
    if (!request) return { symbols: [], reason: "此代码块未关联对应版本的源码索引，暂时无法查询符号。" };
    const key = JSON.stringify(request);
    let value = lookup(request);
    // A cached answer is used only after its own cancellation check; a caller that cancels
    // before the position is resolved must still see `null` rather than a stale card.
    if (value === undefined) {
      let pending = resolvingRequests.get(key);
      if (!pending) pending = resolving(request, resolveInspection(query, request));
      value = await pending;
      if (cancellation?.isCancellationRequested) return null;
    } else if (cancellation?.isCancellationRequested) return null;
    if (value.variants ?? value.availableVariants)
      record.variants = value.variants ?? value.availableVariants;
    return value;
  }
  async function pageFor(resolved, action, cursors, signal) {
    if (action === "source") {
      const window = await query(
        {
          op: "source",
          index: resolved.index,
          file: resolved.file,
          offset: resolved.sourceOffset,
          variant: resolved.variant,
        },
        signal,
      );
      let point;
      if (window.geometry) point = sourceWindowPoint(window, resolved.sourceOffset);
      else {
        const local = bytePosition(window.text, resolved.sourceOffset - window.start);
        point = {
          lineNumber: window.line + local.lineNumber - 1,
          column: local.column + (local.lineNumber === 1 ? (window.column ?? 0) : 0),
        };
      }
      const location = { file: resolved.file, start: resolved.sourceOffset, end: resolved.sourceOffset };
      return {
        links: [
          {
            uri: uriFor(resolved.index, resolved.variant, resolved.file),
            range: new monaco.Range(point.lineNumber, point.column, point.lineNumber, point.column),
            ...sourceLocationPreview(
              textEncoder.encode(window.text),
              resolved.sourceOffset - window.start,
              undefined,
              {
                fileStart: window.start === 0,
              },
            ),
            binding: { index: resolved.index, variant: resolved.variant, location },
          },
        ],
        afters: {},
        name: "历史源码",
      };
    }
    const links = [];
    const afters = {};
    let scopeLabel;
    for (const symbol of resolved.symbols) {
      if (cursors && cursors[symbol.symbol] === null) {
        afters[symbol.symbol] = null;
        continue;
      }
      const page = await query(
        {
          op: "relations",
          index: resolved.index,
          variant: resolved.variant,
          symbol: symbol.symbol,
          action,
          ...(cursors?.[symbol.symbol] ? { after: cursors[symbol.symbol] } : {}),
        },
        signal,
      );
      // A collected server error is not an empty navigation result. Throw
      // through the existing operation error/retry surface; never open Peek.
      if (page.relationStatus === "failed")
        throw Object.assign(Error(`此位置的静态语言服务查询失败：${page.reason ?? "未提供错误详情"}`), {
          code: "STATIC_SEMANTIC_QUERY_FAILED",
          failure: page.failure,
        });
      afters[symbol.symbol] = page.after;
      scopeLabel ??= page.scopeLabel;
      for (const location of page.items) {
        const range = location.range;
        const uri = uriFor(resolved.index, resolved.variant, location.file);
        links.push({
          uri,
          range: new monaco.Range(
            range.start.line + 1,
            range.start.character + 1,
            range.end.line + 1,
            range.end.character + 1,
          ),
          preview: location.preview,
          highlight: location.highlight,
          binding: { index: resolved.index, variant: resolved.variant, location },
        });
      }
    }
    const unique = [
      ...new Map(links.map((link) => [link.uri.toString() + JSON.stringify(link.range), link])).values(),
    ];
    return {
      links: unique,
      afters,
      name:
        resolved.symbols.map((symbol) => symbol.name).join(" / ") +
        (action === "references" && scopeLabel ? ` · ${scopeLabel}` : ""),
    };
  }
  async function navigate(record, action, remember = true, position = record.editor.getPosition()) {
    const observation = readingExperienceAction(
      `code-navigation:${action}`,
      record.binding?.file ?? record.model.uri?.path,
    );
    try {
      const outcome = await navigateTo(record, action, remember, position);
      observation?.finish(outcome ?? "cancelled");
      return outcome ?? "cancelled";
    } catch (error) {
      observation?.finish(
        record.disposed || error?.name === "AbortError" || error?.name === "Canceled"
          ? "cancelled"
          : "failed",
      );
      throw error;
    }
  }
  async function navigateTo(record, action, remember, position) {
    cancelPaging();
    cancelHistory();
    let ticket = ++generation;
    const model = record.model,
      originRevision = record.positionRevision ?? 0,
      command = record.commandRevision;
    const current = () =>
      ticket === generation &&
      !record.disposed &&
      record.navigationCurrent?.() !== false &&
      record.editor.getModel() === model &&
      (record.positionRevision ?? 0) === originRevision &&
      record.commandRevision === command;
    let resolved, fallback, page;
    try {
      // Definition queries may move a trailing-edge query inside its token.
      // Opening source preserves the actual caret, including the file's end.
      resolved = await inspect(record, position, undefined, action === "source");
      if (!current()) return;
      if (!resolved) return "unavailable";
      fallback = historicalSourceFallback(
        resolved,
        action,
        record.variant ?? requestFor(record, position, action === "source")?.variant,
      );
      if (fallback) {
        resolved = await resolveInspection(query, fallback.request);
        if (!current()) return;
      }
      if (resolved.variants) {
        const variant = await globalThis.__AIRI_CHOOSE_BUILD_TARGET__(resolved.variants, record.editor);
        if (!variant || !current()) return;
        record.variant = variant;
        const host = record.host?.closest("[data-symbols-map]");
        if (host) host.dataset.symbolVariant = variant;
        return navigateTo(record, action, remember, position);
      }
      if (navigationActionUnavailable(resolved, action)) return "unavailable";
      page = await pageFor(resolved, action === "goto" ? "definitions" : action);
      if (!current()) return;
      if (!page.links.length) return "unavailable";
    } catch (error) {
      if (!current()) return;
      throw error;
    }
    if (
      action === "source" ||
      (action === "goto" && page.links.length === 1 && !Object.values(page.afters).some(Boolean))
    ) {
      if (fallback) page.links[0].sourceNotice = fallback.notice;
      // Source open reports cancellation and failure inside its own action;
      // its legacy false result intentionally does not distinguish the two.
      return (await sourceReader.open(page.links[0], record)) ? "ready" : "not-opened";
    }
    if (active && record !== active.record && record.peekOwner !== active.record) {
      close();
      ticket = generation;
    }
    if (!active) {
      const release = record.hold?.();
      const peek = globalThis.__AIRI_NATIVE_PEEK__(record.editor, {
        query,
        loadWindow: (link, offset, signal) => source(link, offset, signal, "peek"),
        readCopy: (link, selection, signal) => readSourceSelection(query, link.binding, selection, signal),
        bindPreview: (editor, lease) =>
          bind({
            editor,
            model: lease.model,
            language: lease.language,
            binding: lease.binding,
            returnFocus: record.host ?? record.returnFocus,
            hold: record.hold,
            peekOwner: active?.record,
          }),
        openSource: (link) => sourceReader.open(link, record),
        // Escape/close disposes the focused preview editor. Return focus to the
        // originating code surface rather than leaving it on <body>.
        onClose: () => {
          const owner = active?.record;
          close();
          const focused = globalThis.document?.activeElement;
          if (owner && !owner.disposed && (!focused || focused === globalThis.document.body))
            owner.editor.focus();
        },
        back: () => travel(-1),
        forward: () => travel(1),
        jump: (index) => travelTo(index),
        previousPage: () => changePage(-1),
        nextPage: () => changePage(1),
      });
      active = { peek, release, position, record };
    }
    const entry = {
      ...page,
      resolved,
      action: action === "goto" ? "definitions" : action,
      visits: new SourceReferenceVisits(),
      pageCursor: undefined,
      page: 0,
      historyLabel: `${actions.find(([id]) => id === (action === "goto" ? "definitions" : action))?.[1] ?? action} · ${page.name}`,
    };
    if (remember) {
      if (!history.total) history.start(entry);
      else if (!(await moveHistory(entry, history.cursor + 1, true, current))) return;
    }
    if (!current()) return;
    const session = active;
    await show(entry);
    if (!current() || active !== session || active?.entry !== entry) return;
    return session.peek.completionStatus;
  }
  async function show(entry) {
    if (!active) return;
    const session = active,
      state = session.peek.captureState();
    // The cursor/page may already have advanced; save against what is still displayed.
    if (session.entry && session.entry.page === session.page && state) session.entry.viewState = state;
    session.entry = entry;
    session.page = entry.page;
    session.peek.pagination(entry.page > 0, Object.values(entry.afters).some(Boolean));
    active.peek.history(history.trail, history.cursor, history.total);
    await session.peek.show(session.position, entry.links, entry.name, entry.viewState);
  }
  async function changePage(delta) {
    if (!active) return;
    cancelHistory();
    const session = active,
      entry = history.current;
    if (paging?.session === session && paging.entry === entry) {
      paging.target = Math.max(0, paging.target + delta);
      return paging.done;
    }
    if (entry.page + delta < 0 || (delta > 0 && !Object.values(entry.afters).some(Boolean))) return;
    cancelPaging();
    const task = (paging = {
        session,
        entry,
        target: entry.page + delta,
        controller: new AbortController(),
      }),
      signal = task.controller.signal,
      ticket = ++generation;
    session.peek.pageState("正在读取引用页…");
    task.done = (async () => {
      // A scalar destination coalesces repeated clicks. Only one page query
      // runs at a time; opaque cursors still come from the required prior page.
      while (!signal.aborted && task.target !== entry.page) {
        const step = Math.sign(task.target - entry.page),
          page = entry.page + step;
        if (step > 0 && !Object.values(entry.afters).some(Boolean)) break;
        const saved = await entry.visits.read(page, signal);
        if (step < 0 && !saved) throw Error("引用页的阅读记录暂不可用");
        const cursors = step > 0 ? entry.afters : saved.cursor,
          result = await pageFor(entry.resolved, entry.action, cursors, signal);
        signal.throwIfAborted();
        if (ticket !== generation || active !== session || history.current !== entry) return;
        // A reversal can make the in-flight page unnecessary. Retain the
        // committed page rather than presenting that now-obsolete result.
        if (Math.sign(task.target - entry.page) !== step) continue;
        // Save the actual departing page and prepare the target's cursor in
        // one small immutable edit. A continued scroll/selection gets its
        // latest logical point saved before the new page is committed.
        let view;
        for (;;) {
          view = session.peek.captureState() ?? entry.viewState;
          const identity = sourceReferenceViewKey(view);
          await entry.visits.write(
            [
              [entry.page, { cursor: entry.pageCursor ?? null, view }],
              [page, { cursor: cursors ?? null, view: saved?.view }],
            ],
            signal,
          );
          signal.throwIfAborted();
          if (ticket !== generation || active !== session || history.current !== entry) return;
          if (Math.sign(task.target - entry.page) !== step) break;
          if (identity === sourceReferenceViewKey(session.peek.captureState() ?? entry.viewState)) break;
        }
        if (Math.sign(task.target - entry.page) !== step) continue;
        Object.assign(entry, result, { page, pageCursor: cursors, viewState: saved?.view });
        await show(entry);
      }
    })()
      .catch((error) => {
        if (!signal.aborted) {
          task.error = error;
          if (active === session) session.peek.pageState(`引用翻页失败：${error.message}`);
          throw error;
        }
      })
      .finally(() => {
        task.controller.abort();
        if (paging === task) {
          paging = undefined;
          if (!task.error && active === session) session.peek.pageState("");
        }
      });
    return task.done;
  }
  async function moveHistory(entry, next, append, current) {
    const session = active,
      owner = history,
      task = (historyTask = {
        session,
        owner,
        travel: !append,
        target: next,
        controller: new AbortController(),
      }),
      signal = task.controller.signal;
    session.peek.historyState("正在读取速览历史…");
    task.done = (async () => {
      do {
        const destination = task.target,
          targetEntry = append ? entry : await owner.read(destination, signal);
        for (;;) {
          signal.throwIfAborted();
          if (!current() || active !== session || history !== owner) return false;
          if (task.target !== destination) break;
          if (!append && destination === owner.cursor) return true;
          const view = session.peek.captureState() ?? owner.current.viewState;
          owner.current.viewState = view;
          const identity = sourceReferenceViewKey(view),
            prepared = await owner.prepare(targetEntry, destination, append, signal);
          signal.throwIfAborted();
          if (!current() || active !== session || history !== owner) return false;
          if (task.target !== destination) break;
          if (identity !== sourceReferenceViewKey(session.peek.captureState() ?? owner.current.viewState))
            continue;
          prepared.commit();
          if (!append) await show(owner.current);
          break;
        }
      } while (!append && task.target !== owner.cursor);
      return true;
    })()
      .catch((error) => {
        if (!signal.aborted) {
          task.error = error;
          if (active === session) session.peek.historyState(`速览历史读取失败：${error.message}`);
          throw error;
        }
        return false;
      })
      .finally(() => {
        task.controller.abort();
        if (historyTask === task) {
          historyTask = undefined;
          if (!task.error && active === session) session.peek.historyState("");
        }
      });
    return task.done;
  }
  async function travelTo(next) {
    if (!active || next < 0 || next >= history.total) return;
    if (historyTask?.travel && historyTask.session === active && historyTask.owner === history) {
      historyTask.target = next;
      return historyTask.done;
    }
    if (next === history.cursor) return;
    cancelPaging();
    cancelHistory();
    const ticket = ++generation;
    return moveHistory(undefined, next, false, () => ticket === generation);
  }
  function travel(delta) {
    const origin = historyTask?.travel ? historyTask.target : history.cursor;
    return travelTo(Math.max(0, Math.min(history.total - 1, origin + delta)));
  }
  function bind(record) {
    const { editor, language } = record;
    const initial = record.coldInspection,
      request = initial && requestFor(record, editor.getPosition());
    delete record.coldInspection;
    if (request && JSON.stringify(request) === JSON.stringify(initial.request)) {
      const key = JSON.stringify(request);
      if (!resolvedRequests.has(key) && !resolvingRequests.has(key)) resolving(request, initial.result);
    }
    let disposed = false,
      revision = 0,
      hoverLeases = [];
    let failure,
      featurePanel,
      featureIdentity,
      featurePending,
      featureRelease,
      positionRevision = 0,
      operationRevision = 0,
      featureCapabilities = {},
      featureFailure;
    const coordinates = createCodeSourceCoordinates(record, query);
    const setFeatureKeys = () => {
      for (const command of codeCommands.filter((command) => command.feature))
        context[command.id].set(
          Boolean(featureFailure) || readerFeatureAvailable(featureCapabilities[command.feature]),
        );
    };
    const loadFeatures = (resolved) => {
      if (!resolved?.index || resolved.variants || !resolved.file) return Promise.resolve();
      const identity = JSON.stringify([resolved.index.hash, resolved.variant ?? null, resolved.file]);
      if (identity === featureIdentity) return featurePending ?? Promise.resolve(featureCapabilities);
      featureIdentity = identity;
      featureCapabilities = {};
      featureFailure = null;
      featurePanel?.dispose();
      featurePanel = null;
      publishToggleStates();
      setFeatureKeys();
      featurePending = query({
        op: "reader",
        featureOp: "capabilities",
        // The command palette only exposes outline today. Keep the complete
        // capability query available if the catalog gains another feature.
        feature:
          readerCommandIds.size === 1 ? codeCommands.find((entry) => entry.feature).feature : undefined,
        index: resolved.index,
        variant: resolved.variant,
        file: resolved.file,
      })
        .then((value) => {
          const capabilities = value.features ?? {};
          if (!disposed && identity === featureIdentity) {
            featureCapabilities = capabilities;
            setFeatureKeys();
          }
          return capabilities;
        })
        .catch((error) => {
          if (disposed || identity !== featureIdentity) return;
          featureIdentity = null;
          featurePending = null;
          featureFailure = error;
          setFeatureKeys();
          throw error;
        });
      return featurePending;
    };
    const publishToggleStates = () => {
      for (const id of ["inlayHints", "diagnosticMarkers"])
        commands.checkedKeys[id]?.set(Boolean(featurePanel?.state(id)?.pressed));
    };
    const featureUnavailable = (value, error) => {
      if (error || value?.status === "failed")
        return unavailableCodeAction("编译或读取当前文件的大纲时发生错误。", true);
      if (readerFeatureAvailable(value)) return;
      if (value?.status === "queried-empty") return unavailableCodeAction("当前文件没有可列入大纲的声明。");
      return unavailableCodeAction(
        value?.status === "unsupported" ? "当前语言服务不提供文档大纲。" : "本次编译未收集当前文件的大纲。",
      );
    };
    const menuActions = async (position = editor.getPosition(), onNavigation) => {
      const bound = Boolean(record.binding || contextHost || record.request);
      if (!bound) return [];
      const entries = codeCommands.filter(({ id }) => id !== "platform" || record.variants?.length);
      let resolved;
      try {
        resolved = await inspect(record, position);
      } catch {
        return entries.map((entry) =>
          entry.id === "platform"
            ? entry
            : { ...entry, ...unavailableCodeAction("无法读取此位置的静态源码索引。", true) },
        );
      }
      if (!resolved || disposed) return [];
      const word = record.model.getWordAtPosition(staticQueryPosition(record.model, position))?.word ?? "";
      const navigation = codeCommands
        .filter(({ id }) => id !== "platform" || record.variants?.length)
        .map((entry) => {
          if (entry.id === "platform") return entry;
          if (entry.feature && !resolved.variants) return { ...entry, pending: true };
          return { ...entry, ...navigationActionUnavailable(resolved, entry.id, word) };
        });
      if (resolved.variants) return navigation;
      const ready = loadFeatures(resolved).catch(() => null);
      // Only file features depend on the reader registry. Position-based
      // commands already have their exact, verified answer.
      if (!Object.keys(featureCapabilities).length) onNavigation?.(navigation);
      const capabilities = await ready;
      return navigation.map((entry) =>
        entry.feature
          ? {
              ...entry,
              pending: false,
              ...featureUnavailable(capabilities?.[entry.feature], capabilities === null),
            }
          : entry,
      );
    };
    const runFeature = async (action, position = editor.getPosition()) => {
      const model = record.model,
        at = positionRevision,
        ticket = ++operationRevision,
        command = record.commandRevision;
      let variant = record.variant ?? record.binding?.variant;
      const current = () =>
        !disposed &&
        ticket === operationRevision &&
        at === positionRevision &&
        editor.getModel() === model &&
        (record.variant ?? record.binding?.variant) === variant &&
        record.commandRevision === command;
      let resolved = await inspect(record, position);
      if (!current() || !resolved) return;
      if (resolved.variants) {
        const selected = await globalThis.__AIRI_CHOOSE_BUILD_TARGET__(resolved.variants, editor);
        if (!selected || !current()) return;
        record.variant = selected;
        variant = selected;
        const host = record.host?.closest("[data-symbols-map]");
        if (host) host.dataset.symbolVariant = selected;
        if (record.onVariantChanged) {
          await record.onVariantChanged(selected);
          return;
        }
        resolved = await inspect(record, position);
      }
      if (!current()) return;
      if (
        !resolved?.index ||
        !resolved.file ||
        (["callHierarchy", "typeHierarchy"].includes(action) && resolved.sourceOffset === undefined)
      )
        throw Error(resolved?.reason ?? "当前位置没有经过核对的源码位置。");
      const capabilities = await loadFeatures(resolved);
      if (!current()) return;
      if (featureUnavailable(capabilities?.[action])) return "unavailable";
      if (!featurePanel) {
        const binding = { index: resolved.index, variant: resolved.variant, file: resolved.file };
        featurePanel = createReaderFeaturePanel({
          monaco,
          editor,
          model: record.model,
          language,
          binding,
          query,
          coordinates,
          container: record.featureContainer ?? globalThis.__AIRI_MONACO_OVERLAYS__,
          before: record.featureBefore,
          detached: !record.featureContainer,
          onState: publishToggleStates,
          onVisibility: (visible) => {
            if (visible) featureRelease ??= record.hold?.();
            else {
              featureRelease?.();
              featureRelease = null;
            }
          },
          navigate: (location) => {
            // Restore the originating editor before releasing its result-pane
            // lease; sourceReader.open acquires the navigation lease in this task.
            if (!record.featureContainer) featurePanel?.escape();
            return sourceReader.open({ binding: { ...binding, location } }, record);
          },
        });
      }
      await featurePanel.run(action, resolved.tokenStart ?? resolved.sourceOffset, current);
      if (current()) publishToggleStates();
    };
    const execute = (action, position) => {
      if (readerCommandIds.has(action)) return runFeature(action, position);
      if (action === "find") return Promise.resolve(editor.trigger("airi-code-find", "actions.find", {}));
      if (action === "copyAll")
        return copyReaderText(record.model.getValue()).catch(() => {
          editor.setSelection(record.model.getFullModelRange());
          editor.focus();
        });
      return navigate(record, action, true, position);
    };
    const run = (action, target) => {
      failure?.remove();
      failure = null;
      const command = (record.commandRevision = (record.commandRevision ?? 0) + 1);
      const model = record.model,
        position = positionRevision;
      const current = () =>
        !disposed &&
        record.commandRevision === command &&
        positionRevision === position &&
        editor.getModel() === model;
      return Promise.resolve()
        .then(() => (current() ? execute(action, target) : undefined))
        .catch((error) => {
          if (!current()) return;
          failure?.remove();
          const feedback = showNavigationFailure(error, {
            retry: () => void run(action, target),
            dismiss: () => {
              if (!disposed && editor.getModel() === model) editor.focus();
            },
          });
          failure = feedback.element;
          return feedback.outcome;
        });
    };
    const callbacks = {
      ...Object.fromEntries(
        codeCommands
          .filter((command) => command.id !== "platform")
          .map(({ id }) => [id, (target) => run(id, target)]),
      ),
      bound: Boolean(record.binding || record.host?.closest("[data-symbols-map]") || record.request),
      prepareMenu: menuActions,
      async platform(target = editor.getPosition()) {
        const command = (record.commandRevision = (record.commandRevision ?? 0) + 1);
        const position = positionRevision;
        const current = () =>
          !disposed && record.commandRevision === command && positionRevision === position;
        const result = await inspect(record, target);
        const variants = result?.variants ?? record.variants;
        if (!variants || !current()) return;
        const selected = await globalThis.__AIRI_CHOOSE_BUILD_TARGET__(variants, editor);
        if (!selected || !current()) return;
        record.variant = selected;
        const context = record.host?.closest("[data-symbols-map]");
        if (context) context.dataset.symbolVariant = selected;
        await record.onVariantChanged?.(selected);
        if (disposed) return;
        await update();
      },
    };
    const commands = globalThis.__AIRI_READONLY_ACTIONS__(editor, callbacks);
    const disposables = [commands],
      context = commands.keys;
    const hideDetachedFeatures = (event) => {
      if (record.featureContainer || event.detail?.main !== "source") return;
      operationRevision++;
      record.commandRevision = (record.commandRevision ?? 0) + 1;
      featurePanel?.hide(false);
    };
    addEventListener("airi:reader-surface", hideDetachedFeatures);
    disposables.push({ dispose: () => removeEventListener("airi:reader-surface", hideDetachedFeatures) });
    disposables.push(
      globalThis.__AIRI_HOVER_LIFECYCLE__(editor, () => {
        for (const lease of hoverLeases.splice(0)) lease.dispose();
      }),
    );
    const openedLinks = new Map();
    for (const [register, method, action] of [
      ["registerDefinitionProvider", "provideDefinition", "definitions"],
      ["registerDeclarationProvider", "provideDeclaration", "declarations"],
      ["registerTypeDefinitionProvider", "provideTypeDefinition", "typeDefinitions"],
      ["registerImplementationProvider", "provideImplementation", "implementations"],
      ["registerReferenceProvider", "provideReferences", "references"],
    ]) {
      disposables.push(
        monaco.languages[register](language, {
          async [method](model, position, contextOrToken, referenceToken) {
            if (model !== record.model || disposed) return null;
            const token = referenceToken ?? contextOrToken;
            const resolved = await inspect(record, position, token);
            if (!resolved || token?.isCancellationRequested || disposed) return null;
            if (navigationActionUnavailable(resolved, action)) return null;
            const page = await pageFor(resolved, action);
            if (token?.isCancellationRequested || disposed) return null;
            const providerLinks =
              action === "definitions"
                ? page.links.map((link) => ({ ...link, uri: link.uri.with({ scheme: "airi-navigation" }) }))
                : page.links;
            const targets =
              action === "definitions"
                ? await Promise.all(providerLinks.map((link) => ensureNavigationModel(link)))
                : providerLinks;
            if (token?.isCancellationRequested || disposed) return null;
            for (let i = 0; i < providerLinks.length; i++) {
              const link = providerLinks[i],
                target = targets[i];
              openedLinks.set(
                target.uri.toString() + ":" + target.range.startLineNumber + ":" + target.range.startColumn,
                { link, range: target.range },
              );
            }
            while (openedLinks.size > 256) openedLinks.delete(openedLinks.keys().next().value);
            return targets.map(({ uri, range }) => ({ uri, range }));
          },
        }),
      );
    }
    disposables.push(
      monaco.editor.registerEditorOpener({
        async openCodeEditor(origin, uri, selection) {
          if (origin !== editor || disposed) return false;
          const line = selection?.startLineNumber ?? selection?.lineNumber ?? 1;
          const column = selection?.startColumn ?? selection?.column ?? 1;
          const uriKey = uri.toString();
          let opened = openedLinks.get(uriKey + ":" + line + ":" + column);
          // Monaco's definition-link gesture can normalize the target selection to either edge
          // of the provider range. The resource identity is stable, but requiring the exact
          // starting column makes the standalone fallback try to open our private URI and emit
          // “Model not found”. Pick the nearest already-authorized result for the same resource.
          if (!opened && ["airi-source", "airi-navigation"].includes(uri.scheme)) {
            opened = [...openedLinks.entries()]
              .filter(([key]) => key.startsWith(uriKey + ":"))
              .map(([, candidate]) => candidate)
              .sort(
                (a, b) =>
                  Math.abs(a.range.startLineNumber - line) - Math.abs(b.range.startLineNumber - line) ||
                  Math.abs(a.range.startColumn - column) - Math.abs(b.range.startColumn - column),
              )[0];
          }
          const link = opened?.link;
          if (!link) return false;
          await sourceReader.open(link, record);
          return true;
        },
      }),
    );
    // Monaco decides which items a context menu offers by reading the context keys synchronously,
    // in the same tick in which it moves the caret onto the clicked token. Nothing async can fit
    // in that tick, so the only way a right-click straight onto a token can offer its semantic
    // actions is for the answer to already be known. Two things warm it: the caret landing on a
    // position, and the pointer passing over one — Monaco computes the pointer target with the
    // same `_createMouseTarget` call the later context menu uses, so the request warmed here is
    // keyed by the exact offset the menu will ask for.
    const contextHost = record.host?.closest("[data-symbols-map]");
    if (!record.variants) {
      try {
        const variants = JSON.parse(contextHost?.dataset.symbolsVariants ?? "null");
        if (Array.isArray(variants) && variants.length > 1) record.variants = variants;
      } catch {
        /* malformed metadata stays fail-closed and the exact query may still recover it */
      }
    }
    let declared = contextNavigationCapabilities(
      contextHost?.dataset,
      record.binding?.capabilities ?? {},
      record.variant,
    );
    let hasDeclaredCapabilities =
      record.binding?.capabilities !== undefined || contextHost?.dataset.symbolsCapabilities !== undefined;
    const providerEnabled = (action) => {
      if (!hasDeclaredCapabilities) return Boolean(record.binding);
      return supportsNavigationAction(declared, action);
    };
    const publishProviderCapabilities = () => {
      if (contextHost?.dataset.symbolsContexts !== undefined)
        declared = contextNavigationCapabilities(contextHost.dataset, {}, record.variant);
      for (const [action] of actions) {
        if (action === "source") context.source.set(Boolean(record.binding || contextHost));
        else if (action !== "platform") context[action].set(providerEnabled(action));
      }
      context.platform.set(Boolean(record.variants?.length));
      setFeatureKeys();
    };
    const apply = (resolved) => {
      if (contextHost?.dataset.symbolsContexts !== undefined) {
        declared = contextNavigationCapabilities(contextHost.dataset, {}, resolved.variant ?? record.variant);
        hasDeclaredCapabilities = true;
      } else if (resolved.capabilities) {
        declared = resolved.capabilities;
        hasDeclaredCapabilities = true;
      }
      // Exact results drive hover and the eventual action, but menu presence is a provider-level
      // property in VS Code. Keeping these keys stable prevents a cold query from rebuilding and
      // flashing the first context menu.
      context.platform.set(Boolean(record.variants?.length));
      // Provider capabilities are stable, not predicates on the latest caret
      // result. A selection end/queried-empty position must not hide a menu or
      // prevent a later click on a supported word; navigation itself resolves
      // the exact position and reports that position's retained result status.
      for (const [action] of actions) {
        if (action === "source" || action === "platform") continue;
        context[action].set(providerEnabled(action));
      }
      if (resolved.sourceOffset !== undefined && !resolved.variants) context.source.set(true);
      void loadFeatures(resolved).catch(() => {
        /* The next menu/action retries the recorded failure. */
      });
    };
    const at = () => {
      const request = requestFor(record, editor.getPosition());
      return { request, known: request ? lookup(request) : undefined };
    };
    const update = async () => {
      const ticket = ++revision;
      const { known } = at();
      if (known !== undefined) {
        if (disposed) return;
        if (known.variants ?? known.availableVariants)
          record.variants = known.variants ?? known.availableVariants;
        apply(known);
        return;
      }
      publishProviderCapabilities();
      try {
        const resolved = await inspect(record, editor.getPosition());
        if (disposed || ticket !== revision || !resolved) return;
        apply(resolved);
      } catch {
        /* precise failure is reported by the hover provider */
      }
    };
    publishProviderCapabilities();
    disposables.push(
      editor.onDidChangeCursorPosition(() => {
        positionRevision++;
        record.positionRevision = positionRevision;
        void update();
      }),
    );
    // A pointer move is the one signal that reliably precedes the right-click, and a right-click
    // whose token the caret already sits on fires no cursor change at all — so the warmer has to
    // publish, not merely prefetch. Applying is still gated on the caret having stayed where the
    // pointer was, so a sweep that ends somewhere else cannot leave the caret's own keys stale.
    let warming = null,
      pendingPosition = null;
    const warmLoop = async () => {
      while (pendingPosition && !disposed) {
        const position = pendingPosition;
        pendingPosition = null;
        const ticket = ++revision;
        const request = requestFor(record, position);
        if (!request) continue;
        try {
          const resolved = await inspect(record, position);
          if (disposed || ticket !== revision || !resolved) continue;
          if (warmingPositionMatches(position)) apply(resolved);
        } catch {
          /* the hover provider reports precise failures */
        }
      }
      warming = null;
    };
    const samePosition = (a, b) => Boolean(a && b) && a.lineNumber === b.lineNumber && a.column === b.column;
    const warmingPositionMatches = (position) => samePosition(editor.getPosition(), position);
    disposables.push(
      editor.onMouseMove((event) => {
        if (disposed) return;
        const position = event.target?.position;
        if (!position) return;
        pendingPosition = position;
        warming ??= warmLoop();
      }),
    );
    disposables.push(
      monaco.languages.registerDocumentHighlightProvider(
        language,
        documentHighlightProvider({ monaco, query, inspect, record, isDisposed: () => disposed }),
      ),
    );
    disposables.push(
      monaco.languages.registerHoverProvider(language, {
        // Providers are registered per language, so a page holding several blocks of the same
        // language has one live provider per mounted block. Monaco asks all of them and merges the
        // answers, so a provider that ignored its model would describe another block's line with
        // this block's binding. Answer only for the model this binding was made for; a model that
        // is not ours is not an error, it simply belongs to whichever binding owns it.
        async provideHover(hoverModel, position, token) {
          if (hoverModel !== record.model) return null;
          const queryPosition = staticHoverPosition(hoverModel, position);
          let result;
          try {
            result = await inspect(record, queryPosition, token);
          } catch {
            return null;
          }
          if (!result || token.isCancellationRequested || disposed) return null;
          for (const lease of hoverLeases) lease.dispose();
          hoverLeases = [];
          const ownedLeases = hoverLeases;
          const retainCode = (text, artifact) => {
            const model = monaco.editor.createModel(text, "plaintext");
            let tokens;
            try {
              tokens = globalThis.__AIRI_CODE_TOKENS__.attach(model, artifact);
            } catch (error) {
              model.dispose();
              throw error;
            }
            // A token lease still clears model decorations and refreshes its
            // tokenizer on theme changes. Keep that small model alive for the
            // same hover lifetime, then release the provider before the model.
            let released = false;
            ownedLeases.push({
              dispose() {
                if (released) return;
                released = true;
                try {
                  tokens.dispose();
                } finally {
                  model.dispose();
                }
              },
            });
            return tokens.language;
          };
          const cancelled = token.onCancellationRequested(() => {
            if (hoverLeases === ownedLeases) hoverLeases = [];
            for (const lease of ownedLeases.splice(0)) lease.dispose();
          });
          hoverLeases.push(cancelled);
          const contents = [];
          let preciseRange;
          let positionHover;
          if (result.sourceOffset !== undefined && !result.variants) {
            try {
              positionHover = await query({
                op: "hover",
                index: result.index,
                variant: result.variant,
                file: result.file,
                offset: result.sourceOffset,
              });
            } catch {
              return null;
            }
            if (token.isCancellationRequested || disposed || editor.getModel() !== hoverModel) return null;
            if (positionHover.status === "result") {
              let markdown = positionHover.markdown;
              for (const block of positionHover.blocks ?? []) {
                const language = retainCode(block.text, block.code);
                markdown = replaceHoverCodeBlock(markdown, block, language);
              }
              // Static documentation is not trusted executable Markdown; external images never load.
              markdown = markdown
                .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
                .replace(/\[([^\]]*)\]\((?!https?:\/\/|mailto:)[^)]*\)/gi, "$1");
              contents.push({ value: markdown, isTrusted: false, supportHtml: false });
              preciseRange = await coordinates.rangeAt(positionHover.start, positionHover.end);
              if (token.isCancellationRequested || disposed || editor.getModel() !== hoverModel) return null;
            }
          }
          for (const symbol of positionHover && positionHover.status !== "legacy" ? [] : result.symbols) {
            const card = symbol.hover;
            if (card?.code && card.declaration) {
              const language = retainCode(card.declaration, card.code);
              contents.push({ value: `\`\`\`${language}\n${card.declaration}\n\`\`\`` });
            } else if (card?.raw) contents.push({ value: escapeMarkdown(card.raw), isTrusted: false });
            else if (card) contents.push({ value: `**${escapeMarkdown(symbol.name)}**` });
            if (card?.doc?.summary) contents.push({ value: escapeMarkdown(card.doc.summary.join("\n")) });
          }
          for (const guide of result.guides ?? []) {
            const card = await query({ op: "guide", index: result.index, variant: result.variant, guide });
            if (token.isCancellationRequested || disposed) return null;
            contents.push({ value: `**${escapeMarkdown(card.titleZh)}**\n\n${escapeMarkdown(card.bodyZh)}` });
            for (const source of card.sources ?? [])
              contents.push({ value: `[${escapeMarkdown(source.title)}](${source.url})` });
          }
          if (!contents.length) return null;
          const word = hoverModel.getWordAtPosition(position);
          return {
            contents,
            range:
              preciseRange ??
              (word
                ? new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn)
                : new monaco.Range(
                    position.lineNumber,
                    position.column,
                    position.lineNumber,
                    position.column + 1,
                  )),
          };
        },
      }),
    );
    disposables.push(
      editor.onKeyDown((event) => {
        const e = event.browserEvent;
        if (e.key !== "Escape") return;
        // Monaco's menu/find/hover owns the first Escape. A nested source
        // reader owns its Escape, unless this record itself owns a live Peek.
        if (
          editor.getContribution("editor.contrib.contextmenu")?._contextMenuIsBeingShownCount > 0 ||
          editor.getContribution("editor.contrib.findController")?.getState().isRevealed ||
          editor.getContribution("editor.contrib.contentHover")?.isHoverVisible
        )
          return;
        if (featurePanel?.escape()) {
          event.preventDefault();
          event.stopPropagation();
          editor.focus();
          return;
        }
        if (record.onEscape || active) {
          event.preventDefault();
          event.stopPropagation();
          if (active?.record === record) close();
          else if (record.onEscape) record.onEscape();
          else close();
        }
      }),
    );
    const ready = update()
      .then(() => featurePending)
      .catch(() => {});
    return {
      ready,
      cancelPendingCommand() {
        record.commandRevision = (record.commandRevision ?? 0) + 1;
      },
      prepareMenu: menuActions,
      runMenuAction: (action, position) => callbacks[action]?.(position),
      escape: () => featurePanel?.escape() ?? false,
      dispose() {
        disposed = true;
        record.disposed = true;
        revision++;
        failure?.remove();
        operationRevision++;
        featurePanel?.dispose();
        featureRelease?.();
        featureRelease = null;
        for (const item of disposables) item.dispose();
        for (const lease of hoverLeases) lease.dispose();
        if (active?.record === record) close();
      },
    };
  }
  return {
    bind,
    openSource: (link) => sourceReader.open(link, null, true, link.restore ? false : "push"),
    modelStats() {
      const files = navigationModels.stats(),
        windows = windowModels.stats();
      return {
        entries: files.entries + windows.entries,
        bytes: files.bytes + windows.bytes,
        leases: files.leases + windows.leases,
        pending: files.pending + windows.pending,
      };
    },
    close() {
      close();
      sourceReader.close();
    },
    dispose() {
      close();
      sourceReader.dispose();
      resolvedRequests.clear();
      navigationModels.dispose();
      definitionModels.dispose();
      windowModels.dispose();
    },
    navigate,
    restore: () => sourceReader.restore(),
  };
}
