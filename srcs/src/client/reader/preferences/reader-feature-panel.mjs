import { mutateReaderPanelLayout } from "./reader-panel-layout.mjs";

const names = {
  outline: ["大纲", "Outline", "symbol-class"],
  symbolSearch: ["符号搜索", "Workspace Symbols", "search"],
  callHierarchy: ["调用层级", "Call Hierarchy", "call-incoming"],
  typeHierarchy: ["类型层级", "Type Hierarchy", "type-hierarchy"],
  diagnostics: ["诊断", "Problems", "warning"],
};
const available = (value) => ["result", "queried-empty"].includes(value?.status);
export function readerFeatureExplanation(value) {
  const summary =
    {
      "queried-empty": "已查询，没有结果。",
      "not-covered": "当前源码索引不包含这项查询结果。",
      unsupported: "语言服务未提供此功能。",
      failed: "查询结果采集失败，暂时无法判断是否有匹配项。",
    }[value?.status] ?? "此版本尚未提供这项查询结果。";
  const reason = typeof value?.reason === "string" ? value.reason.trim().slice(0, 240) : "";
  // Render only as text/title. A raw service reason is never trusted Markdown.
  return reason ? `${summary} 原因：${reason}` : summary;
}
const explanation = readerFeatureExplanation;
export function readerCoverageExplanation(value) {
  if (value?.complete !== false) return "";
  if (
    value.coverage === "clangd17-same-file-index-projection/1" &&
    value.reason === "native-index-container-file-projection"
  )
    return "部分调用层级：语言服务的索引只能返回调用者所在文件的调用位置；跨文件共享符号的调用可能遗漏。";
  return "索引仅覆盖项目中的部分源码，未找到匹配项时仍可能在其他文件中存在该符号。";
}
export function readerContinuationExplanation(value) {
  const route = value?.continuation;
  if (
    route?.policy !== "own-file-native-witness/1" ||
    typeof route.queryOrigin !== "string" ||
    typeof route.originalQueryOrigin !== "string"
  )
    return "";
  return `使用 ${route.queryOrigin.slice(0, 240)} 自身编译上下文中的层级结果；目标最初来自 ${route.originalQueryOrigin.slice(0, 240)}。`;
}
/** VS Code starts call hierarchy with CallsTo (incoming). Choosing outgoing
 * first made native clangd17's genuinely supported incoming view look broken. */
export function readerInitialHierarchyDirection(name) {
  return name === "callHierarchy" ? "incoming" : "outgoing";
}

/** Storage directions are shared, but type inheritance is not a call graph.
 * Legacy tsserver nodes omit family and are call-only; never reuse them as types. */
export function readerHierarchyLabels(name) {
  if (name === "typeHierarchy")
    return {
      incoming: "父类型",
      outgoing: "子类型",
      moreIncoming: "继续查父类型",
      moreOutgoing: "继续查子类型",
    };
  if (name === "callHierarchy")
    return {
      incoming: "调用方",
      outgoing: "被调用方",
      moreIncoming: "继续查调用方",
      moreOutgoing: "继续查被调用方",
    };
  throw Error("Invalid reader hierarchy family");
}

/** Monaco's bounded native hint cache retains providers on cached hint items.
 * Keep that provider detached from the pane closure and explicitly clear its
 * model/items lease, even if the upstream cache still retains the provider. */
export function registerReaderHints(monaco, language, model, hints) {
  const state = { model, hints, disposed: false };
  const registered = monaco.languages.registerInlayHintsProvider(language, {
    provideInlayHints(requested, range, cancellation) {
      if (typeof state.hints === "function") {
        if (state.disposed || requested !== state.model || cancellation.isCancellationRequested)
          return { hints: [], dispose() {} };
        return Promise.resolve(state.hints(range, cancellation)).then((items) => ({
          hints:
            state.disposed || requested !== state.model || cancellation.isCancellationRequested
              ? []
              : items.filter((item) => range.containsPosition(item.position)),
          dispose() {},
        }));
      }
      return {
        hints:
          !state.disposed && requested === state.model && !cancellation.isCancellationRequested
            ? state.hints.filter((item) => range.containsPosition(item.position))
            : [],
        dispose() {},
      };
    },
  });
  return {
    dispose() {
      if (state.disposed) return;
      state.disposed = true;
      state.model = null;
      state.hints = [];
      registered.dispose();
    },
  };
}

/** Monaco hints/markers use the frozen byte coordinates, never window URIs.
 * Build per-line byte checkpoints once, not an O(file-size) encode per hint. */
export function readerSourcePositions(text) {
  const bytes = new TextEncoder().encode(text),
    starts = [0];
  for (let at = 0; at < bytes.length; at++) {
    if (bytes[at] === 13) {
      if (bytes[at + 1] === 10) at++;
      starts.push(at + 1);
    } else if (bytes[at] === 10) starts.push(at + 1);
  }
  const position = (offset) => {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > bytes.length ||
      (offset < bytes.length && (bytes[offset] & 0xc0) === 0x80)
    )
      throw Error("Invalid reader byte position");
    let low = 0,
      high = starts.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (starts[mid] <= offset) low = mid + 1;
      else high = mid;
    }
    const row = low - 1;
    return {
      lineNumber: row + 1,
      column:
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: row !== 0 }).decode(
          bytes.subarray(starts[row], offset),
        ).length + 1,
    };
  };
  const lines = text.replace(/^\uFEFF/u, "").split(/\r\n|\r|\n/u);
  position.byteOffset = ({ lineNumber, column }) => {
    const line = lines[lineNumber - 1];
    if (
      !Number.isSafeInteger(lineNumber) ||
      !Number.isSafeInteger(column) ||
      line === undefined ||
      column < 1 ||
      column > line.length + 1 ||
      (column > 1 && /[\ud800-\udbff]/u.test(line[column - 2]) && /[\udc00-\udfff]/u.test(line[column - 1]))
    )
      throw Error("Invalid reader UTF-16 position");
    return (
      starts[lineNumber - 1] +
      (lineNumber === 1 && text.startsWith("\uFEFF") ? 3 : 0) +
      new TextEncoder().encode(line.slice(0, column - 1)).byteLength
    );
  };
  return position;
}

/** Optional, file-scoped static reader surfaces. No theme mutation, background
 * project scan or fabricated unsupported features. Dispose invalidates every
 * late response and releases markers, hint provider, timers and DOM listeners. */
export function createReaderFeaturePanel({
  monaco,
  editor,
  model,
  language,
  text,
  binding,
  query,
  container,
  before,
  navigate,
  coordinates,
  detached = false,
  onState = () => {},
  onVisibility = () => {},
}) {
  const position = coordinates ? null : readerSourcePositions(text);
  let disposed = false,
    epoch = 0,
    timer,
    hintProvider,
    hintEpoch = 0,
    hintsEnabled = false,
    diagnosticsEnabled = false,
    diagnosticEpoch = 0,
    invocationRevision = 0,
    paneRead,
    hintRead,
    diagnosticRead;
  const lifetime = new AbortController(),
    controls = new Map(),
    markerOwner = "airi-static-reader-" + editor.getId();
  let paneSignal = lifetime.signal;
  const beginPaneRead = () => {
    paneRead?.abort();
    paneRead = new AbortController();
    return (paneSignal = AbortSignal.any([lifetime.signal, paneRead.signal]));
  };
  let readerContext,
    originOffset,
    invocationCurrent = () => true;
  const toolbar = document.createElement("div");
  toolbar.className = "airi-reader-command-feedback";
  const feedback = document.createElement("div"),
    notices = new Map();
  feedback.className = "airi-reader-feature-status";
  feedback.setAttribute("role", "status");
  feedback.setAttribute("aria-live", "polite");
  feedback.setAttribute("aria-atomic", "true");
  feedback.hidden = true;
  const pane = document.createElement("aside");
  pane.className = "airi-reader-feature-pane";
  pane.hidden = true;
  pane.tabIndex = -1;
  pane.setAttribute("aria-label", "源码语义信息");
  const style = document.createElement("style");
  style.textContent = `
.airi-source-workspace{display:flex;flex:1;min-height:0;min-width:0}
.airi-source-workspace .airi-source-editor{min-width:0}
.airi-reader-feature-pane{flex:0 0 clamp(260px,30vw,420px);min-width:0;border-left:1px solid var(--border-light,#343c43);overflow:auto;overscroll-behavior:contain;padding:10px;box-sizing:border-box;text-align:left;font:13px/1.5 var(--reader-mono,monospace);color:var(--text,#d5d9dc)}
.airi-reader-feature-pane[hidden]{display:none}
.airi-reader-feature-pane h2{display:flex;gap:8px;align-items:center;margin:0 0 8px;font-size:14px}
.airi-reader-feature-pane h2 button{margin-left:auto}
.airi-reader-feature-pane p{font-size:12px;color:var(--text-secondary,#a3aeb7);margin:6px 0}
.airi-reader-feature-pane input{box-sizing:border-box;width:100%;padding:7px;border:1px solid var(--border-light,#343c43);background:var(--bg-code,#1f1f1f);color:inherit;border-radius:0;font:inherit}
.airi-reader-feature-pane input:focus-visible{outline:2px solid var(--accent,#fb7299)}
.airi-reader-feature-search{display:flex;align-items:stretch;gap:6px}
.airi-reader-feature-search input{flex:1;min-width:0}
.airi-reader-feature-search button{flex:none}
.airi-reader-feature-pane button,.airi-reader-command-feedback button{font:inherit;color:inherit;background:var(--bg-surface,#181b1e);border:1px solid var(--border-light,#343c43);padding:4px 7px;cursor:pointer}
.airi-reader-feature-items{list-style:none;margin:8px 0;padding:0}
.airi-reader-feature-items ul{padding-left:14px}
.airi-reader-feature-items li{margin:3px 0}
.airi-reader-feature-items button.airi-reader-result{display:block;min-width:0;width:100%;padding:5px 7px;text-align:left;overflow-wrap:anywhere}
.airi-reader-result span,.airi-reader-result small{display:block}
.airi-reader-result span{color:var(--accent,#fb7299)}
.airi-reader-feature-items details>summary{display:flex;align-items:baseline;gap:6px;list-style:none;cursor:pointer;color:var(--text-secondary,#a3aeb7)}
.airi-reader-feature-items details>summary::-webkit-details-marker{display:none}
.airi-reader-feature-items details>summary::before{content:"";flex:none;width:6px;height:6px;border-right:1px solid currentColor;border-bottom:1px solid currentColor;transform:rotate(-45deg)}
.airi-reader-feature-items details[open]>summary::before{transform:rotate(45deg)}
.airi-reader-feature-status{font-size:12px;color:var(--text-secondary,#a3aeb7);overflow-wrap:anywhere}
.airi-reader-feature-status[hidden]{display:none}
.airi-reader-feature-status>div{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px;background:var(--bg-surface,#181b1e)}
@media(max-width:700px){.airi-source-workspace{flex-direction:column}.airi-reader-feature-pane{flex:0 0 min(40vh,360px);height:min(40vh,360px);border-left:0;border-top:1px solid var(--border-light,#343c43)}}
`;
  const on = (node, type, action) => node.addEventListener(type, action);
  function button(label, action, english, icon) {
    const node = document.createElement("button");
    node.type = "button";
    node.setAttribute("aria-label", label);
    if (icon) {
      const glyph = document.createElement("span");
      glyph.className = `codicon codicon-${icon}`;
      glyph.setAttribute("aria-hidden", "true");
      node.append(glyph);
    }
    const caption = document.createElement("span");
    caption.textContent = label;
    node.append(caption);
    if (english) {
      const secondary = document.createElement("small");
      secondary.textContent = english;
      node.append(secondary);
    }
    on(node, "click", action);
    return node;
  }
  function notice(name, text, retry) {
    if (disposed) return;
    if (text) notices.set(name, { text, retry });
    else notices.delete(name);
    feedback.replaceChildren();
    for (const [key, value] of notices) {
      const line = document.createElement("div"),
        label = document.createElement("span");
      line.dataset.feature = key;
      label.textContent = value.text;
      line.append(label);
      if (value.retry) line.append(button(value.retry.label, value.retry.action));
      feedback.append(line);
    }
    feedback.hidden = notices.size === 0;
  }
  function request(featureOp, args = {}, signal = paneSignal) {
    const { id, ...rest } = args;
    const payload = {
      op: "reader",
      index: binding.index,
      variant: binding.variant,
      file: binding.file,
      featureOp,
      ...(readerContext ? { readerContext } : {}),
      ...rest,
      ...(id === undefined ? {} : { item: id }),
    };
    // The shared query service owns request deduplication and subscription
    // cancellation. A pane-local promise must not keep an unsubscribed
    // traversal alive or let one cancelled caller cancel another consumer.
    return Promise.resolve().then(() => query(payload, signal));
  }
  // Rebuilding a focused control must not leave Escape targeting <body>.
  // Keep focus in this pane while loading, then restore its replacement only
  // if the user has not moved to another surface in the meantime.
  function retainPanelFocus(parent, ticket) {
    const focused = document.activeElement;
    if (!focused || focused === pane || !parent.contains(focused)) return () => {};
    const label = focused.getAttribute("aria-label"),
      tag = focused.tagName;
    pane.focus({ preventScroll: true });
    return (root = parent) => {
      if (
        disposed ||
        ticket !== epoch ||
        pane.hidden ||
        !pane.isConnected ||
        !invocationCurrent() ||
        document.activeElement !== pane
      )
        return;
      if (label) {
        const replacement = [...root.querySelectorAll("[aria-label]")].find(
          (node) => node.tagName === tag && node.getAttribute("aria-label") === label && !node.disabled,
        );
        replacement?.focus({ preventScroll: true });
      }
    };
  }
  function hide(restoreFocus = true) {
    paneRead?.abort();
    invocationRevision++;
    invocationCurrent = () => true;
    epoch++;
    clearTimeout(timer);
    if (detached) pane.hidden = true;
    else
      mutateReaderPanelLayout(editor, () => {
        pane.hidden = true;
      });
    // Reopening already starts a fresh query. Retaining its old result tree
    // while hidden would keep every visited outline row and handler alive.
    pane.replaceChildren();
    if (restoreFocus) editor.focus();
    onVisibility(false);
    for (const [name, node] of controls) if (names[name]) node.pressed = false;
  }
  function message(parent, value) {
    const line = document.createElement("p");
    line.textContent = value;
    parent.append(line);
  }
  function result(
    parent,
    item,
    action = () => navigate({ file: item.file, ...(item.selection ?? item.range ?? item) }),
  ) {
    const li = document.createElement("li"),
      node = button(item.name ?? item.message ?? "源码位置", action);
    node.className = "airi-reader-result";
    const detail = document.createElement("small");
    detail.textContent = [item.kind ?? item.severity, item.file, item.detail].filter(Boolean).join(" · ");
    node.append(detail);
    li.append(node);
    parent.append(li);
    return li;
  }
  function error(parent, value, retry) {
    message(parent, `读取失败：${value.message}`);
    parent.append(button("重试", retry));
  }
  function outline(parent, items) {
    for (const item of items) {
      const li = result(parent, item);
      if (item.children?.length) {
        const group = document.createElement("details"),
          summary = document.createElement("summary");
        summary.textContent = `${item.children.length} 个成员`;
        group.append(summary);
        let filled = false;
        on(group, "toggle", () => {
          if (disposed || pane.hidden || !group.isConnected) return;
          if (group.open && !filled) {
            filled = true;
            const list = document.createElement("ul");
            group.append(list);
            outline(list, item.children);
          }
        });
        li.append(group);
      }
    }
  }
  function hierarchyIdentity(response, family) {
    if (!available(response)) return null;
    if (!response.item || (response.item.family ?? "callHierarchy") !== family)
      throw Error("层级节点与当前功能不一致");
    return response.item;
  }
  async function hierarchy(parent, name, id, direction, ticket) {
    const response = await request("hierarchy", { id, feature: direction });
    if (disposed || ticket !== epoch || !invocationCurrent()) return;
    // A frozen, unqueried target is a boundary, not a transport failure or leaf.
    if (!response.item) {
      message(parent, explanation(response));
      return;
    }
    if ((response.item.family ?? "callHierarchy") !== name) throw Error("层级节点与当前功能不一致");
    const labels = readerHierarchyLabels(name);
    const heading = document.createElement("li");
    const title = button(response.item.name, () =>
      navigate({ file: response.item.file, ...response.item.selection }),
    );
    heading.append(title);
    parent.append(heading);
    const continuationExplanation = readerContinuationExplanation(response);
    if (continuationExplanation) message(parent, continuationExplanation);
    await page(
      parent,
      ticket,
      (after) => request("hierarchy", { id, feature: direction, after }),
      async (items) => {
        for (const edge of items) {
          const target = await request("hierarchyItem", { id: edge.item });
          if (disposed || ticket !== epoch || !invocationCurrent()) return;
          const identity = hierarchyIdentity(target, name);
          if (!identity) {
            message(parent, explanation(target));
            continue;
          }
          const li = result(parent, identity);
          li.append(
            button(direction === "incoming" ? labels.moreIncoming : labels.moreOutgoing, () =>
              show(name, edge.item, direction),
            ),
          );
          for (const site of name === "callHierarchy" ? (edge.from ?? []) : [])
            li.append(button(`调用位置 · ${site.file}:${bytePositionForSite(site)}`, () => navigate(site)));
        }
      },
      response,
    );
  }
  function bytePositionForSite(site) {
    return site.file === binding.file && !coordinates
      ? position(site.start).lineNumber
      : `字节 ${site.start}`;
  }
  async function page(parent, ticket, load, render, initial) {
    const response = initial ?? (await load(undefined));
    if (disposed || ticket !== epoch || !invocationCurrent()) return;
    if (!available(response)) {
      message(parent, explanation(response));
      return;
    }
    if (!response.items?.length) message(parent, explanation({ status: "queried-empty" }));
    await render(response.items ?? []);
    if (disposed || ticket !== epoch || !invocationCurrent()) return;
    const coverageExplanation = readerCoverageExplanation(response);
    if (coverageExplanation) message(parent, coverageExplanation);
    if (response.after !== null && response.after !== undefined) {
      const more = button("加载更多", async () => {
        const restoreFocus = retainPanelFocus(more, ticket);
        more.disabled = true;
        try {
          const next = await load(response.after);
          if (disposed || ticket !== epoch || !invocationCurrent()) return;
          more.remove();
          await page(parent, ticket, load, render, next);
        } catch (value) {
          if (!disposed && ticket === epoch) {
            more.disabled = false;
            more.title = value.message;
          }
        } finally {
          restoreFocus(parent);
        }
      });
      parent.append(more);
    }
  }
  async function show(name, id, direction = readerInitialHierarchyDirection(name)) {
    const ticket = ++epoch;
    beginPaneRead();
    clearTimeout(timer);
    onVisibility(true);
    mutateReaderPanelLayout(editor, () => {
      pane.hidden = false;
    });
    const restoreFocus = retainPanelFocus(pane, ticket);
    pane.replaceChildren();
    for (const [key, node] of controls) if (names[key]) node.pressed = key === name;
    const heading = document.createElement("h2");
    heading.textContent = names[name][0];
    heading.append(button("关闭语义面板", () => hide(), undefined, "close"));
    pane.append(heading);
    if (name === "symbolSearch") {
      message(pane, "按名称前缀查找此版本源码索引中的符号。查询范围限于已建立索引的源码。");
      const input = document.createElement("input");
      input.type = "search";
      input.setAttribute("aria-label", "符号名称前缀");
      input.maxLength = 256;
      const searchRow = document.createElement("div");
      searchRow.className = "airi-reader-feature-search";
      const clear = button("清空查询", () => {
        input.value = "";
        input.dispatchEvent(new Event("input"));
        input.focus({ preventScroll: true });
      });
      clear.disabled = true;
      searchRow.append(input, clear);
      const output = document.createElement("div");
      pane.append(searchRow, output);
      const search = async () => {
        const searchTicket = ++epoch;
        beginPaneRead();
        const prefix = input.value;
        const restoreSearchFocus = retainPanelFocus(output, searchTicket);
        output.replaceChildren();
        message(output, "正在查询符号…");
        const list = document.createElement("ul");
        list.className = "airi-reader-feature-items";
        try {
          const response = await request("symbolSearch", { prefix, limit: 32 });
          if (disposed || searchTicket !== epoch) return;
          output.replaceChildren(list);
          await page(
            list,
            searchTicket,
            (after) => request("symbolSearch", { prefix, limit: 32, after }),
            (items) => {
              for (const item of items) result(list, item);
            },
            response,
          );
        } catch (value) {
          if (!disposed && searchTicket === epoch) {
            output.replaceChildren();
            error(output, value, search);
          }
        } finally {
          restoreSearchFocus();
        }
      };
      on(input, "input", () => {
        clear.disabled = !input.value;
        epoch++;
        paneRead?.abort();
        clearTimeout(timer);
        timer = setTimeout(search, 120);
      });
      input.focus();
      await search();
      return;
    }
    const list = document.createElement("ul");
    list.className = "airi-reader-feature-items";
    pane.append(list);
    message(list, "正在读取源码符号信息…");
    try {
      const hierarchyFeature = name === "callHierarchy" || name === "typeHierarchy";
      const response = id
        ? null
        : hierarchyFeature
          ? await request("hierarchyPrepare", { feature: name, offset: originOffset })
          : await request("file", { feature: name });
      if (response?.context) readerContext = response.context;
      if (disposed || ticket !== epoch || !invocationCurrent()) return;
      list.replaceChildren();
      if (name === "callHierarchy" || name === "typeHierarchy") {
        const labels = readerHierarchyLabels(name);
        message(
          pane,
          "调用和类型层级仅包含已建立索引的符号。可以阅读外部依赖的源码，但无法继续查询未被索引的符号关系。",
        );
        pane.insertBefore(
          button(labels.incoming, () => show(name, id, "incoming")),
          list,
        );
        pane.insertBefore(
          button(labels.outgoing, () => show(name, id, "outgoing")),
          list,
        );
        if (id) await hierarchy(list, name, id, direction, ticket);
        else
          await page(
            list,
            ticket,
            () => request("hierarchyPrepare", { feature: name, offset: originOffset }),
            async (items) => {
              const ids = [...new Set(items)];
              if (!ids.length) message(list, `本页没有已采集的${names[name][0]}入口。`);
              for (const targetId of ids) {
                const target = await request("hierarchyItem", { id: targetId });
                if (disposed || ticket !== epoch || !invocationCurrent()) return;
                const identity = hierarchyIdentity(target, name);
                if (identity) result(list, identity, () => show(name, targetId, direction));
                else message(list, explanation(target));
              }
            },
            response,
          );
      } else
        await page(
          list,
          ticket,
          (after) => request("file", { feature: name, after }),
          (items) => {
            if (name === "outline") outline(list, items);
            else for (const item of items) result(list, item);
          },
          response,
        );
    } catch (value) {
      if (!disposed && ticket === epoch) error(list, value, () => show(name, id, direction));
    } finally {
      restoreFocus();
    }
  }
  async function all(name, signal) {
    let after,
      items = [];
    do {
      const response = await request("file", { feature: name, after }, signal);
      signal.throwIfAborted();
      if (disposed) return [];
      if (!available(response)) throw Error(explanation(response));
      items.push(...response.items);
      if (items.length > 20000) throw Error("此文件的显示资源超过大小限制，暂时无法显示。");
      after = response.after;
    } while (after !== null && after !== undefined);
    return items;
  }
  async function toggleHints() {
    const ticket = ++hintEpoch;
    hintRead?.abort();
    hintsEnabled = !hintsEnabled;
    const node = controls.get("inlayHints");
    node.title = "按需读取此版本已保存的源码查询结果";
    node.pressed = hintsEnabled;
    hintProvider?.dispose();
    hintProvider = null;
    editor.updateOptions({ inlayHints: { enabled: hintsEnabled ? "on" : "off" } });
    if (!hintsEnabled) {
      notice("inlayHints");
      return;
    }
    hintRead = new AbortController();
    const hintSignal = AbortSignal.any([lifetime.signal, hintRead.signal]);
    const load = async (range, cancellation) => {
      const read = new AbortController(),
        cancel = cancellation.onCancellationRequested(() => read.abort()),
        signal = AbortSignal.any([hintSignal, read.signal]);
      if (cancellation.isCancellationRequested) read.abort();
      try {
        signal.throwIfAborted();
        const sourceRanges = coordinates
          ? await coordinates.ranges(range)
          : [
              {
                start: position.byteOffset({ lineNumber: range.startLineNumber, column: range.startColumn }),
                end: position.byteOffset({ lineNumber: range.endLineNumber, column: range.endColumn }),
              },
            ];
        const items = [];
        for (const bounds of sourceRanges) {
          let after;
          do {
            const response = await request(
              "inlayHints",
              { rangeStart: bounds.start, rangeEnd: bounds.end, after },
              signal,
            );
            signal.throwIfAborted();
            if (disposed || !hintsEnabled || ticket !== hintEpoch || cancellation.isCancellationRequested)
              return [];
            if (!available(response)) throw Error(explanation(response));
            items.push(...response.items);
            if (items.length > 20000) throw Error("当前可见范围的内联提示数量过多，暂时无法显示。");
            after = response.after;
          } while (after !== null && after !== undefined);
        }
        const hints = [];
        for (const item of new Map(
          items.map((item) => [JSON.stringify([item.offset, item.label]), item]),
        ).values()) {
          const mapped = coordinates ? await coordinates.rangeAt(item.offset) : null;
          signal.throwIfAborted();
          if (coordinates && !mapped) continue;
          hints.push({
            position: coordinates
              ? { lineNumber: mapped.startLineNumber, column: mapped.startColumn }
              : position(item.offset),
            label: item.label,
            kind:
              item.kind === "Parameter"
                ? monaco.languages.InlayHintKind.Parameter
                : monaco.languages.InlayHintKind.Type,
            paddingLeft: item.paddingLeft,
            paddingRight: item.paddingRight,
          });
        }
        notice("inlayHints");
        return hints;
      } catch (value) {
        if (
          !signal.aborted &&
          !disposed &&
          hintsEnabled &&
          ticket === hintEpoch &&
          !cancellation.isCancellationRequested
        ) {
          hintsEnabled = false;
          node.pressed = false;
          node.title = value.message;
          editor.updateOptions({ inlayHints: { enabled: "off" } });
          notice("inlayHints", "内联提示读取失败：" + value.message, {
            label: "重试内联提示",
            action: () => void toggleHints(),
          });
          onState();
        }
        return [];
      } finally {
        cancel.dispose();
        read.abort();
      }
    };
    hintProvider = registerReaderHints(monaco, language, model, load);
    notice("inlayHints");
  }
  async function toggleDiagnostics() {
    const ticket = ++diagnosticEpoch;
    diagnosticRead?.abort();
    diagnosticsEnabled = !diagnosticsEnabled;
    const node = controls.get("diagnosticMarkers");
    node.title = "按需读取此版本已保存的源码查询结果";
    editor.updateOptions({ renderValidationDecorations: diagnosticsEnabled ? "on" : "off" });
    node.pressed = diagnosticsEnabled;
    monaco.editor.setModelMarkers(model, markerOwner, []);
    if (!diagnosticsEnabled) {
      notice("diagnosticMarkers");
      return;
    }
    diagnosticRead = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, diagnosticRead.signal]);
    notice("diagnosticMarkers", "正在读取诊断标记…");
    try {
      const items = await all("diagnostics", signal);
      if (disposed || !diagnosticsEnabled || ticket !== diagnosticEpoch) return;
      const markers = [];
      for (const item of items) {
        if (item.file && item.file !== binding.file) continue;
        let ranges;
        if (coordinates) ranges = await coordinates.rangesAt(item.start, item.end);
        else {
          const start = position(item.start),
            end = position(item.end);
          ranges = [
            {
              startLineNumber: start.lineNumber,
              startColumn: start.column,
              endLineNumber: end.lineNumber,
              endColumn: end.column,
            },
          ];
        }
        signal.throwIfAborted();
        for (const range of ranges)
          markers.push({
            ...range,
            message: item.message,
            ...(item.code === undefined ? {} : { code: String(item.code) }),
            source: item.source,
            severity:
              {
                error: monaco.MarkerSeverity.Error,
                warning: monaco.MarkerSeverity.Warning,
                suggestion: monaco.MarkerSeverity.Hint,
              }[item.severity] ?? monaco.MarkerSeverity.Info,
            tags: (item.tags ?? []).map((tag) =>
              tag === "deprecated" ? monaco.MarkerTag.Deprecated : monaco.MarkerTag.Unnecessary,
            ),
          });
      }
      if (disposed || !diagnosticsEnabled || ticket !== diagnosticEpoch) return;
      monaco.editor.setModelMarkers(model, markerOwner, markers);
      notice("diagnosticMarkers");
    } catch (value) {
      if (!signal.aborted && !disposed && ticket === diagnosticEpoch) {
        diagnosticsEnabled = false;
        editor.updateOptions({ renderValidationDecorations: "off" });
        node.pressed = false;
        node.title = `读取失败，可重试：${value.message}`;
        notice("diagnosticMarkers", `诊断标记读取失败：${value.message}`, {
          label: "重试诊断标记",
          action: () => void toggleDiagnostics(),
        });
      }
    }
  }
  for (const name of [...Object.keys(names), "inlayHints", "diagnosticMarkers"])
    controls.set(name, { disabled: true, pressed: false, title: "正在读取可用的源码查询功能…" });
  toolbar.append(feedback);
  if (detached) {
    document.head.append(style);
    toolbar.style.cssText =
      "position:fixed;bottom:16px;right:16px;max-width:min(520px,90vw);pointer-events:auto";
    pane.style.cssText =
      "position:fixed;right:16px;top:80px;bottom:32px;width:min(440px,calc(100vw - 32px));max-height:70vh;background:var(--bg-code,#1f1f1f);border:1px solid var(--border-light,#343c43);z-index:1";
    container.append(toolbar, pane);
  } else {
    container.insertBefore(style, before);
    container.insertBefore(toolbar, before);
    before.append(pane);
  }
  function loadCapabilities() {
    // Disabled controls already describe the pending lightweight query.
    // Adding then removing a feedback row shifts source tokens while the
    // reader/menu is live. Busy state must not change editor geometry.
    toolbar.setAttribute("aria-busy", "true");
    return request("capabilities", {}, lifetime.signal)
      .then((response) => {
        if (disposed) return;
        const features = response.features ?? {};
        notice("capabilities");
        for (const [name, node] of controls) {
          const capability = features[name === "diagnosticMarkers" ? "diagnostics" : name];
          node.disabled = !available(capability);
          node.title = node.disabled ? explanation(capability) : "按需读取此版本已保存的源码查询结果";
        }
      })
      .catch((value) => {
        if (disposed) return;
        notice("capabilities", `语言服务能力读取失败：${value.message}`, {
          label: "重试语言服务能力",
          action: () => void loadCapabilities(),
        });
      })
      .finally(() => {
        if (!disposed) {
          toolbar.setAttribute("aria-busy", "false");
          onState();
        }
      });
  }
  on(pane, "keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    hide();
    editor.focus();
  });
  const ready = loadCapabilities();
  editor.updateOptions({ inlayHints: { enabled: "off" }, renderValidationDecorations: "off" });
  return {
    ready,
    hide,
    state(name) {
      const state = controls.get(name);
      return state ? { ...state } : null;
    },
    async run(name, offset, current = () => true) {
      await ready;
      if (disposed || !current()) return;
      const invocation = ++invocationRevision;
      invocationCurrent = current;
      const state = controls.get(name);
      if (!state) return;
      if (state.disabled) {
        paneRead?.abort();
        epoch++;
        clearTimeout(timer);
        onVisibility(true);
        mutateReaderPanelLayout(editor, () => {
          pane.hidden = false;
        });
        pane.replaceChildren();
        const heading = document.createElement("h2");
        heading.textContent = names[name]?.[0] ?? "源码语义信息";
        heading.append(button("关闭语义面板", () => hide(), undefined, "close"));
        pane.append(heading);
        message(pane, state.title);
        invocationCurrent = () => true;
        return;
      }
      originOffset = offset;
      if (name === "inlayHints") await toggleHints();
      else if (name === "diagnosticMarkers") await toggleDiagnostics();
      else await show(name);
      if (invocation !== invocationRevision) return;
      if (!current()) hide(false);
      invocationCurrent = () => true;
      onState();
    },
    escape() {
      if (!pane.hidden) {
        hide();
        editor.focus();
        return true;
      }
      return false;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      lifetime.abort();
      invocationRevision++;
      diagnosticEpoch++;
      epoch++;
      clearTimeout(timer);
      hintProvider?.dispose();
      editor.updateOptions({ renderValidationDecorations: "off" });
      monaco.editor.setModelMarkers(model, markerOwner, []);
      toolbar.remove();
      feedback.replaceChildren();
      pane.replaceChildren();
      pane.remove();
      onVisibility(false);
      style.remove();
      notices.clear();
    },
  };
}
