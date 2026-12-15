import { readerTouchMedia } from "../reader-layout-media";
import { presentation } from "../../../shared/reader/reader-presentation";
import { presentResultHeading, resultPreview } from "../../search/results/result-presentation";
import { bindEdgeImpact } from "./edge-impact";
import { notifySidebarLayout } from "../reader-surface";
import { appendSemanticText } from "../preferences/reader-text-presentation";
import { searchControlIcon } from "../../search/ui/control-icon";
import { readerNavigation } from "../reader-sidebar";
import { logicalOutlineDirectoryFromPage } from "../../logical/body/logical-outline";
import { exposedReadingHeading, headingAtReadingNode } from "../../reading/reading-location";
import { documentScrollPosition, scrollDocumentTo } from "../../reading/document-scroll";
import {
  captureReaderLocation,
  readerWorkspacePage,
  restoreReaderLocation,
  type ReaderLocation,
} from "../reader-workspace";
import { ownPointer } from "../../overlay/pointer-ownership";
import { readCssIdentifier } from "../../../shared/css-identifier.mjs";
import { tokenizeSemanticCode } from "../../../shared/dsl/semantic-code.mjs";
import type { SourceBookmark, SourcePosition } from "../../source/source-tabs";
/**
 * 书签缓存：把 CV 中键锁定产生的瞬时 Element 转成可跨页面持久化的阅读位置。
 *
 * - localStorage 保存有容量上限的 MRU 栈；新记录置顶，满栈淘汰底部。
 * - sessionStorage 保存书签跳转历史栈，允许连续、跨文档逐级返回。
 * - 原生正文 owner 准备目的窗口，选择器和文本指纹只在该 owner 内定位。
 */

import { DEFAULTS } from "../preferences/defaults";
import { waitForLayoutFonts } from "../../reading/layout/layout-font-readiness";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import { navigateToReadingTarget } from "../../reading/windows/section-folds";
import { SHORTCUTS, matches } from "../shortcuts";
import {
  $,
  LS,
  SS,
  lsGet,
  lsSet,
  ssGet,
  ssSet,
  ssRemove,
  consumePageShortcut,
  isShortcutEditingTarget,
} from "../../util";

interface BookmarkRecord {
  id: string;
  path: string;
  documentTitle?: string;
  selector: string;
  /** Empty for a source surface; absent in records saved before native owners. */
  ownerId?: string;
  source?: SourceBookmark;
  headingId: string;
  headingDepth: number;
  section: string;
  sectionNumber: string;
  title: string;
  excerpt: string;
  fingerprint: string;
  kind: string;
}

interface ReturnPoint {
  path: string;
  x: number;
  y: number;
  label: string;
  location?: ReaderLocation;
  source?: SourcePosition;
}

type PendingJump = { type: "bookmark"; id: string } | { type: "return" };

const CAPACITY_MIN = DEFAULTS.bookmarks.capacityMin;
const CAPACITY_MAX = DEFAULTS.bookmarks.capacityMax;
const MAX_TITLE = DEFAULTS.bookmarks.titleMax;
const MAX_EXCERPT = DEFAULTS.bookmarks.excerptMax;
const RETURN_HISTORY_MAX = DEFAULTS.bookmarks.returnHistoryMax;

const normalize = (value: string | null | undefined): string => (value ?? "").replace(/\s+/gu, " ").trim();
// Preview generations belong to resource delivery, not the saved document.
const documentPath = (pathname = location.pathname) => new URL(readerWorkspacePage(pathname)).pathname;

const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, Math.max(1, max - 1)).trimEnd()}…`;

const captureTextBoundary = (value: string, max: number): number => {
  if (value.length <= max) return value.length;
  const tokens = tokenizeSemanticCode(value);
  let position = 0,
    boundary = 0,
    natural = 0;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    position += token.value.length;
    // Member access, calls and paths span adjacent semantic tokens.
    if (token.kind !== "plain")
      while (index + 1 < tokens.length && tokens[index + 1].kind !== "plain")
        position += tokens[++index].value.length;
    if (position > max) return natural || boundary || position;
    // The tokenizer emits plain UTF-16 units; keep a surrogate pair together.
    if (value.codePointAt(position - 1) !== value.charCodeAt(position - 1)) continue;
    boundary = position;
    if (token.kind === "plain" && /^[\s，。！？；、：]+$/u.test(token.value)) natural = position;
  }
  return value.length;
};

const captureExcerpt = (value: string, max: number): string => {
  if (value.length <= max) return value;
  const consumed = captureTextBoundary(value, max - 1);
  return `${value.slice(0, consumed).trimEnd()}${consumed < value.length ? "…" : ""}`;
};

const safeJson = <T>(raw: string | null, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

const visibleText = (element: Element | null): string => {
  if (!element) return "";
  return normalize(element instanceof HTMLElement ? element.innerText : element.textContent);
};

const visibleLines = (element: Element): string[] => {
  const raw = element instanceof HTMLElement ? element.innerText : (element.textContent ?? "");
  return raw
    .split(/\n+/u)
    .map((line) => normalize(line))
    .filter(Boolean);
};

const sectionNumberFor = (value: string): string => {
  const text = normalize(value).replace(/^§\s*/u, "");
  const decimal = text.match(/^(\d+(?:\.\d+)*)(?=\s|[、：:．.])/u);
  if (decimal) return decimal[1];
  const named = text.match(/^第\s*([0-9一二三四五六七八九十百]+)\s*([章节篇部])/u);
  return named ? `第${named[1]}${named[2]}` : "";
};

const semanticKind = (target: Element, hint: string): string => {
  if (target.matches("[data-dg-edge-label]")) return "连线";
  if (target.matches("[data-dg-node],[data-gg-key]")) return "图节点";
  const tag = target.tagName.toLowerCase();
  if (/^h[1-6]$/u.test(tag)) return "标题";
  if (tag === "p") return "段落";
  if (tag === "li") return "列表";
  if (tag === "pre" || tag === "code") return "代码";
  if (tag === "td" || tag === "th" || tag === "table") return "表格";
  if (tag === "blockquote") return "引用";
  if (tag === "details" || tag === "summary") return "说明";
  const normalizedHint = normalize(hint).toUpperCase();
  if (/^H[1-6]$/u.test(normalizedHint)) return "标题";
  if (normalizedHint === "P") return "段落";
  if (normalizedHint === "LI") return "列表";
  if (normalizedHint === "PRE" || normalizedHint === "CODE") return "代码";
  return "内容";
};

const landmarkBefore = (target: Element): { id: string; heading: HTMLElement | null } => {
  const sectionId = target.closest<HTMLElement>("[data-reader-section]")?.dataset.readerSection;
  // Native windows retain the section owner even when its heading is outside
  // the mounted interval. The directory resolves that authored identity below.
  if (sectionId) return { id: sectionId, heading: document.getElementById(sectionId) };
  const headings = (readerNavigation().sections ?? [])
      .map((row) => document.getElementById(row.id))
      .filter((heading): heading is HTMLElement => !!heading && exposedReadingHeading(heading)),
    heading = headingAtReadingNode(headings, target);
  return { id: heading?.id ?? "", heading };
};

const stableAttributeSelector = (element: Element): string | null => {
  for (const name of [
    "data-dg-node",
    "data-dg-edge-label",
    "data-dg-group",
    "data-gg-key",
    "data-explanation-key",
    "data-context-collapse",
    "data-context-body",
    "data-pane-input",
  ]) {
    const value = element.getAttribute(name);
    if (!value) continue;
    const selector = `[${name}="${CSS.escape(value)}"]`;
    if (document.querySelectorAll(selector).length === 1) return selector;
  }
  return null;
};

const selectorFor = (target: Element): string => {
  if (target.id && document.querySelectorAll(`#${CSS.escape(target.id)}`).length === 1)
    return `#${CSS.escape(target.id)}`;
  const stable = stableAttributeSelector(target);
  if (stable) return stable;
  const root = target.closest(".content") ?? document.body;
  const parts: string[] = [];
  for (let current: Element | null = target; current && current !== root; current = current.parentElement) {
    if (current.id)
      return `#${CSS.escape(current.id)}${parts.length ? ` > ${parts.reverse().join(" > ")}` : ""}`;
    const direct = stableAttributeSelector(current);
    if (direct) return `${direct}${parts.length ? ` > ${parts.reverse().join(" > ")}` : ""}`;
    const tag = current.tagName.toLowerCase();
    const parent = current.parentElement;
    if (!parent) break;
    const same = [...parent.children].filter((child) => child.tagName === current!.tagName);
    const nth = same.length > 1 ? `:nth-of-type(${same.indexOf(current) + 1})` : "";
    parts.push(`${tag}${nth}`);
  }
  const prefix = root === document.body ? "body" : ".content";
  return `${prefix}${parts.length ? ` > ${parts.reverse().join(" > ")}` : ""}`;
};

const contextAfterHeading = (target: Element): string => {
  if (!target.matches("h1,h2,h3,h4,h5,h6")) return "";
  const overview = target.closest(".section-head")?.querySelector(".section-context-overview");
  if (overview) return visibleText(overview);
  for (let next = target.nextElementSibling; next; next = next.nextElementSibling) {
    if (next.matches("h1,h2,h3,h4,h5,h6")) break;
    const text = visibleText(next);
    if (text) return text;
  }
  return "";
};

const summaryFor = (target: Element, kindHint = ""): Omit<BookmarkRecord, "id"> => {
  const { id: headingId, heading: landmark } = landmarkBefore(target);
  const owner = target.closest("[id]");
  const authored = logicalOutlineDirectoryFromPage()
    ? undefined
    : readerNavigation().sections?.find((row) => row.id === headingId);
  const section =
    authored?.title ??
    (normalize(landmark?.querySelector(".section-topic")?.textContent ?? landmark?.textContent) ||
      "文档开头");
  const lines = visibleLines(target);
  const raw = lines.join(" ") || visibleText(target);
  const visibleLabel = visibleText(target.querySelector(":scope > .dg-node-label"));
  const fallback = normalize(
    target.getAttribute("data-dg-node") || target.id || kindHint || target.tagName.toLowerCase(),
  );
  const firstSentence = raw.match(/^.{8,96}?[。！？；](?=\s|$)/u)?.[0] ?? "";
  const titleSource =
    target.id && target.id === headingId
      ? section
      : visibleLabel || lines[0] || firstSentence || raw || fallback || section;
  const heading = target.matches("h1,h2,h3,h4,h5,h6");
  const continuation = !heading && raw.startsWith(titleSource);
  const consumed = continuation ? captureTextBoundary(titleSource, MAX_TITLE) : 0;
  const title = continuation ? raw.slice(0, consumed).trimEnd() : clip(titleSource, MAX_TITLE);
  let excerptSource = "";
  if (heading) {
    excerptSource = contextAfterHeading(target);
  } else if (continuation) {
    excerptSource = raw.slice(consumed).trim();
  } else if (lines.length > 1) {
    excerptSource = lines.slice(1).join(" ");
  } else if (raw.length > title.length || title.endsWith("…")) {
    const consumed = Math.min(raw.length, Math.max(0, MAX_TITLE - 1));
    excerptSource = raw.slice(consumed).trim();
  }
  return {
    path: documentPath(),
    documentTitle: clip(normalize(document.title), 180),
    selector: selectorFor(target),
    ownerId: owner?.closest(".content") ? owner.id : "",
    headingId,
    headingDepth: authored?.depth ?? Number(landmark?.tagName.slice(1) || 1),
    section,
    sectionNumber: sectionNumberFor(section),
    title,
    excerpt: continuation ? captureExcerpt(excerptSource, MAX_EXCERPT) : clip(excerptSource, MAX_EXCERPT),
    fingerprint: clip(raw || section, 160),
    kind: semanticKind(target, kindHint),
  };
};

const bookmarkIdentity = (record: Omit<BookmarkRecord, "id">): string =>
  `${record.path}|${
    record.source ? JSON.stringify(record.source.binding) : `${record.selector}|${record.fingerprint}`
  }`;

const bookmarkCapacity = (text: string | null) => {
  const value = Number.parseInt(text ?? "", 10);
  return Number.isFinite(value)
    ? Math.min(CAPACITY_MAX, Math.max(CAPACITY_MIN, value))
    : DEFAULTS.bookmarkCacheCapacity;
};

type BookmarkChange =
  { add: BookmarkRecord } | { remove: string[] } | { order: string[] } | { capacity: number };

// Replay the user's operation against the latest stack, including changes
// made by another document while an outline lookup or a retry was pending.
function updateBookmarks(changes: BookmarkChange[]) {
  const raw = localStorage.getItem(LS.bookmarkCache);
  const value: unknown = raw === null ? [] : JSON.parse(raw);
  if (!Array.isArray(value)) throw Error("无法读取原有书签");
  let items = validRecords(value);
  let limit = bookmarkCapacity(localStorage.getItem(LS.bookmarkCacheCapacity));
  for (const change of changes) {
    if ("add" in change) {
      const identity = bookmarkIdentity(change.add);
      items = [change.add, ...items.filter((item) => bookmarkIdentity(item) !== identity)];
    } else if ("remove" in change) {
      items = items.filter((item) => !change.remove.includes(item.id));
    } else if ("order" in change) {
      // A drag owns only the visible slots. Concurrent additions stay put.
      const ranks = new Map(change.order.map((id, index) => [id, index]));
      const ordered = items
        .filter((item) => ranks.has(item.id))
        .sort((a, b) => ranks.get(a.id)! - ranks.get(b.id)!);
      let next = 0;
      items = items.map((item) => (ranks.has(item.id) ? ordered[next++] : item));
    } else limit = change.capacity;
    items = items.slice(0, limit);
  }
  localStorage.setItem(LS.bookmarkCache, JSON.stringify(items));
  if (changes.some((change) => "capacity" in change))
    localStorage.setItem(LS.bookmarkCacheCapacity, String(limit));
  return { items, limit };
}

const validRecords = (value: unknown): BookmarkRecord[] => {
  if (!Array.isArray(value)) return [];
  return value
    .flatMap((item): BookmarkRecord[] => {
      if (!item || typeof item !== "object") return [];
      const record = item as Partial<BookmarkRecord>;
      if (
        typeof record.id !== "string" ||
        typeof record.path !== "string" ||
        typeof record.selector !== "string" ||
        typeof record.title !== "string"
      )
        return [];
      const section = typeof record.section === "string" ? record.section : "文档开头";
      let ownerId = record.ownerId;
      // Older records already saved a complete stable ID for paragraph/code
      // owners. Recover that identity before its DOM window is mounted.
      if (ownerId === undefined && record.selector.startsWith("#")) {
        const identifier = readCssIdentifier(record.selector.slice(1));
        if (identifier?.source === record.selector.slice(1)) ownerId = identifier.value;
      }
      return [
        {
          id: record.id,
          path: documentPath(record.path),
          documentTitle:
            typeof record.documentTitle === "string" ? clip(normalize(record.documentTitle), 180) : undefined,
          selector: record.selector,
          ...(typeof ownerId === "string" ? { ownerId } : {}),
          ...(record.source ? { source: record.source } : {}),
          headingDepth:
            typeof record.headingDepth === "number"
              ? Math.max(1, Math.min(6, record.headingDepth))
              : Math.max(1, (record.sectionNumber ?? sectionNumberFor(section)).split(".").length),
          headingId: typeof record.headingId === "string" ? record.headingId : "",
          section,
          sectionNumber:
            typeof record.sectionNumber === "string" ? record.sectionNumber : sectionNumberFor(section),
          title: record.title,
          excerpt: typeof record.excerpt === "string" ? record.excerpt : "",
          fingerprint: typeof record.fingerprint === "string" ? record.fingerprint : record.title,
          kind: typeof record.kind === "string" ? record.kind : "内容",
        },
      ];
    })
    .slice(0, CAPACITY_MAX);
};

const validReturnStack = (value: unknown): ReturnPoint[] => {
  const source = Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
  return source
    .flatMap((item): ReturnPoint[] => {
      if (!item || typeof item !== "object") return [];
      const point = item as Partial<ReturnPoint>;
      if (
        typeof point.path !== "string" ||
        !Number.isFinite(point.x) ||
        !Number.isFinite(point.y) ||
        typeof point.label !== "string"
      )
        return [];
      const location = point.location;
      return [
        {
          path: documentPath(point.path),
          x: point.x!,
          y: point.y!,
          label: point.label,
          ...(point.source ? { source: point.source } : {}),
          ...(location &&
          typeof location.anchor === "string" &&
          Number.isFinite(location.offset) &&
          Number.isFinite(location.scroll)
            ? {
                location: {
                  ...location,
                  ancestors: Array.isArray(location.ancestors)
                    ? location.ancestors.filter((id) => typeof id === "string")
                    : undefined,
                },
              }
            : {}),
        },
      ];
    })
    .slice(-RETURN_HISTORY_MAX);
};

const resolveRecord = (record: BookmarkRecord, root: Element): Element | null => {
  try {
    const exact = root.matches(record.selector) ? root : root.querySelector(record.selector);
    if (exact) return exact;
  } catch {
    /* selector from an older build may no longer parse */
  }
  const heading =
    root.id === record.headingId ? root : root.querySelector(`[id="${CSS.escape(record.headingId)}"]`);
  const fingerprint = normalize(record.fingerprint).toLowerCase();
  if (!fingerprint) return heading;
  let best: Element | null = null;
  let score = 0;
  for (const element of root.querySelectorAll(
    "h1,h2,h3,h4,h5,h6,p,li,pre,code,td,th,.custom-block,[data-dg-node]",
  )) {
    const text = normalize(element.textContent).toLowerCase();
    if (!text) continue;
    const next =
      text === fingerprint
        ? 3
        : text.includes(fingerprint)
          ? 2
          : fingerprint.includes(text) && text.length > 12
            ? 1
            : 0;
    if (next > score) {
      best = element;
      score = next;
    }
    if (score === 3) break;
  }
  return best ?? heading;
};

export async function initBookmarks(
  reopenOutline: () => boolean,
  closeOutlineDrawer: () => void,
): Promise<void> {
  const shell = $("bookmark-cache-shell");
  const toggle = $<HTMLButtonElement>("btn-bookmarks");
  const returnButton = $<HTMLButtonElement>("btn-bookmark-return");
  const panel = $("bookmark-cache");
  const list = $<HTMLOListElement>("bookmark-list");
  const empty = $("bookmark-empty");
  const count = $("bookmark-count");
  const returnCount = $<HTMLOutputElement>("bookmark-return-count");
  const capacityValue = $<HTMLOutputElement>("bookmark-capacity-value");
  const capacityDown = $<HTMLButtonElement>("bookmark-capacity-down");
  const capacityUp = $<HTMLButtonElement>("bookmark-capacity-up");
  const clearButton = $<HTMLButtonElement>("bookmark-clear");
  if (
    !returnButton ||
    !panel ||
    !list ||
    !empty ||
    !count ||
    !returnCount ||
    !capacityValue ||
    !capacityDown ||
    !capacityUp ||
    !clearButton
  )
    return;

  if (shell) shell.hidden = true;
  if (toggle) toggle.hidden = true;
  panel.dataset.readerSurface = "bookmarks";
  panel.classList.add("sidebar-bookmarks");
  const head = panel.querySelector<HTMLElement>(".bookmark-cache-head")!;
  const slots = document.createElement("div");
  slots.className = "bookmark-slots";
  slots.setAttribute("role", "meter");
  slots.setAttribute("aria-label", "书签栈占用");
  slots.setAttribute("aria-valuemin", "0");
  const controls = document.createElement("div");
  controls.className = "bookmark-controls";
  returnButton.replaceChildren(searchControlIcon("return"), returnCount);
  capacityDown.replaceChildren(searchControlIcon("minus"));
  capacityUp.replaceChildren(searchControlIcon("plus"));
  clearButton.replaceChildren(searchControlIcon("trash"));
  controls.append(returnButton, capacityDown, capacityUp, clearButton);
  count.hidden = capacityValue.hidden = true;
  head.replaceChildren(controls, count, capacityValue);
  head.before(slots);
  panel.querySelector(".bookmark-cache-actions")?.remove();
  const openLayer = (layer: HTMLElement) => {
    try {
      if (typeof layer.showPopover === "function") {
        layer.showPopover();
        return;
      }
    } catch {
      /* A fixed host still works while the reader is closing. */
    }
    layer.removeAttribute("popover");
  };
  const closeLayer = (layer: HTMLElement) => {
    try {
      if (typeof layer.hidePopover === "function" && layer.matches(":popover-open")) layer.hidePopover();
    } catch {
      /* already closed */
    }
    layer.remove();
  };
  const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const touch = readerTouchMedia();
  const activeMotions = new WeakMap<HTMLElement, Animation>();
  const motion = (node: HTMLElement, frames: Keyframe[], duration = 220) => {
    activeMotions.get(node)?.cancel();
    if (reducedMotion()) return;
    const animation = node.animate(frames, { duration, easing: "cubic-bezier(.2,.8,.2,1)" });
    activeMotions.set(node, animation);
    void animation.finished.catch(() => {});
    return animation;
  };
  const slotColors = ["#80bba0", "#9fbe98", "#c0bc90", "#d4ae85", "#d1948f", "#cc819a"];
  const slotInk = (index: number) =>
    slotColors[Math.round((index / Math.max(1, capacity - 1)) * (slotColors.length - 1))];
  const pulseSlot = (index: number, action: string) => {
    const slot = slots.children[index] as HTMLElement | undefined;
    if (!slot) return;
    motion(
      slot,
      [
        { opacity: 1 },
        {
          opacity: action === "remove" || action === "clear" ? 0.3 : 0.6,
          offset: 0.4,
        },
        { opacity: 1 },
      ],
      360,
    )?.finished.catch(() => {});
  };
  let activeBookmarkId = "";
  const syncSlots = () => {
    while (slots.children.length > capacity) slots.lastElementChild?.remove();
    for (let i = 0; i < capacity; i++) {
      let slot = slots.children[i] as HTMLElement | undefined;
      if (!slot) {
        slot = document.createElement("i");
        slot.setAttribute("aria-hidden", "true");
        slots.append(slot);
      }
      slot.style.setProperty("--bookmark-slot-at", String(i / Math.max(1, capacity - 1)));
      slot.classList.toggle("is-filled", i < records.length);
      slot.classList.toggle("is-active", records[i]?.id === activeBookmarkId);
    }
    slots.setAttribute("aria-valuenow", String(records.length));
    slots.setAttribute("aria-valuemax", String(capacity));
    slots.setAttribute("aria-valuetext", `${records.length} 个书签，容量 ${capacity}`);
    slots.title = `${records.length} / ${capacity} · ${touch.matches ? "拖动把手排序" : "中键保存书签，拖动排序，拖出移除"}`;
  };
  const highlightSlot = (id: string, active: boolean) => {
    if (active) activeBookmarkId = id;
    else if (activeBookmarkId === id) activeBookmarkId = "";
    syncSlots();
  };
  empty.replaceChildren(searchControlIcon("bookmark"));
  const syncCaptureHelp = () => {
    const captureHelp =
      touch.matches && presentation.holdToBookmark
        ? "长按正文保存书签"
        : touch.matches
          ? "点按正文，再点「保存书签」"
          : "在正文元素上点击鼠标中键保存书签";
    empty.title = captureHelp;
    empty.setAttribute("aria-label", `书签栈为空。${captureHelp}`);
  };
  syncCaptureHelp();
  const edge = document.createElement("button");
  edge.id = "left-bookmark-edge";
  edge.className = "left-bookmark-edge";
  edge.type = "button";
  edge.setAttribute("aria-label", "切换左栏书签缓存");
  edge.setAttribute("aria-controls", "bookmark-cache");
  let records = validRecords(safeJson<unknown>(lsGet(LS.bookmarkCache), []));
  const lifetime = new AbortController();
  if (window.parent === window) {
    document.getElementById("app")?.append(edge);
    bindEdgeImpact(edge, "left", () => togglePanel(), { signal: lifetime.signal });
  }
  addEventListener(
    "pagehide",
    (event) => {
      if (!event.persisted) lifetime.abort();
    },
    { signal: lifetime.signal },
  );
  const directory = logicalOutlineDirectoryFromPage();
  const sections = directory
    ? await directory.getMany(
        records
          .filter((record) => record.path === documentPath())
          .map((record) => record.headingId)
          .filter(Boolean),
        lifetime.signal,
      )
    : new Map((readerNavigation().sections ?? []).map((row) => [row.id, row]));
  // Another page may have committed during getMany. Presentation refreshes
  // are local and must never write a pre-lookup snapshot back to storage.
  records = validRecords(safeJson<unknown>(lsGet(LS.bookmarkCache), records)).map((record) => {
    if (record.path !== documentPath()) return record;
    record = { ...record, documentTitle: clip(normalize(document.title), 180) };
    // Offscreen headings may have no rendered innerText during boot. Refresh
    // their authored identity without replacing a saved excerpt with an id.
    const section = sections.get(record.headingId);
    if (!section) return record;
    const overview = document
      .getElementById(record.headingId)
      ?.closest(".section-head")
      ?.querySelector(".section-context-overview");
    return {
      ...record,
      section: section.title,
      headingDepth: section.depth,
      ...(record.kind === "标题"
        ? {
            title: section.title,
            excerpt: clip(normalize(overview?.textContent) || record.excerpt, MAX_EXCERPT),
          }
        : {}),
    };
  });
  let capacity = bookmarkCapacity(lsGet(LS.bookmarkCacheCapacity));
  const temporaryPanel = () => touch.matches && presentation.holdToBookmark;
  let openedFromReading = false;
  let pinnedOpen =
    !temporaryPanel() &&
    (lsGet(LS.bookmarkCacheOpen) === "1" ||
      (lsGet(LS.bookmarkCacheOpen) === null && DEFAULTS.bookmarkCacheOpen));
  let returnStack = validReturnStack(safeJson<unknown>(ssGet(SS.bookmarkReturn), []));
  let newId = "";
  let flashTimer = 0;
  let locationRestore: AbortController | undefined;

  let suppressCardClick: { id: string; pointerId: number } | null = null;

  const pending: BookmarkChange[] = [];
  let committedIds = records.map((item) => item.id);
  // A browser can deny storage for the entire visit. Keep only the edits
  // needed to recover the visible stack, never a log of every click or drag.
  const retainPending = () => {
    const order = records.map((item) => item.id);
    const touched = new Set(pending.flatMap((change) => ("add" in change ? [change.add.id] : [])));
    const resized = pending.some((change) => "capacity" in change);
    pending.length = 0;
    pending.push({ remove: committedIds.filter((id) => !order.includes(id)) });
    if (resized) pending.push({ capacity });
    for (const item of [...records].reverse()) if (touched.has(item.id)) pending.push({ add: item });
    pending.push({ order });
  };
  let saving: Promise<boolean> | undefined;
  let storageNotice: HTMLDivElement | undefined;
  const persist = (change?: BookmarkChange): Promise<boolean> => {
    if (change) pending.push(change);
    if (saving) return saving;
    const commit = () => {
      const { items, limit } = updateBookmarks(pending);
      pending.length = 0;
      committedIds = items.map((item) => item.id);
      storageNotice?.remove();
      storageNotice = undefined;
      if (capacity !== limit || JSON.stringify(records) !== JSON.stringify(items)) {
        cancelDrag();
        records = items;
        capacity = limit;
        syncCapacity();
        render();
      }
      return true;
    };
    saving = Promise.resolve()
      .then(() => (navigator.locks ? navigator.locks.request(LS.bookmarkCache, commit) : commit()))
      .catch(() => {
        retainPending();
        if (!storageNotice) {
          storageNotice = document.createElement("div");
          storageNotice.className = "reader-notice reader-notice--toast";
          const status = document.createElement("span");
          status.setAttribute("role", "status");
          status.textContent = "书签更改仅保留在本页。请检查浏览器存储空间和权限，离开前重试保存。";
          const retry = document.createElement("button");
          retry.type = "button";
          retry.className = "reader-notice-action";
          retry.textContent = "重试保存";
          retry.addEventListener("click", () => void persist());
          storageNotice.append(status, retry);
          document.body.append(storageNotice);
        }
        return false;
      })
      .finally(() => {
        saving = undefined;
      });
    return saving;
  };
  const persistReturnStack = () => {
    if (returnStack.length) ssSet(SS.bookmarkReturn, JSON.stringify(returnStack));
    else ssRemove(SS.bookmarkReturn);
  };
  const syncToggle = () => {
    const visible = pinnedOpen && !panel.closest(".pane.collapsed");
    toggle?.classList.toggle("on", visible);
    toggle?.setAttribute("aria-expanded", String(visible));
  };
  const syncOpen = (reveal = false) => {
    panel.classList.toggle("is-open", pinnedOpen);
    edge.setAttribute("aria-expanded", String(pinnedOpen));
    edge.dataset.readerSurface = pinnedOpen ? "bookmarks" : "outline";
    if (pinnedOpen && reveal) reopenOutline();
    syncToggle();
    dispatchEvent(new CustomEvent("airi:bookmarks-visibility", { detail: { open: pinnedOpen, panel } }));
    dispatchEvent(
      new CustomEvent("airi:reader-focus", { detail: { surface: pinnedOpen ? "bookmarks" : "outline" } }),
    );
  };
  const syncReturn = () => {
    const next = returnStack.at(-1);
    returnButton.disabled = !next;
    returnButton.classList.toggle("has-return", Boolean(next));
    returnCount.value = String(returnStack.length);
    returnCount.hidden = !next;
    returnButton.setAttribute(
      "aria-label",
      next
        ? `返回上一个书签跳转位置：${next.label}，剩余 ${returnStack.length} 层`
        : "没有可返回的书签跳转位置",
    );
    returnButton.title = next ? `返回：${next.label}（历史 ${returnStack.length} 层）` : "尚无书签跳转历史";
  };
  const syncCapacity = () => {
    capacityValue.value = String(capacity);
    capacityDown.disabled = capacity <= CAPACITY_MIN;
    capacityUp.disabled = capacity >= CAPACITY_MAX;
    panel.style.setProperty("--bookmark-capacity", String(capacity));
    syncSlots();
    [...list.querySelectorAll<HTMLElement>(".bookmark-item")].forEach((item, index) =>
      item.style.setProperty("--bookmark-slot-ink", slotInk(index)),
    );
    notifySidebarLayout("bookmarks");
  };

  const saveReturnPoint = () => {
    const section = normalize($("crumb-trail")?.textContent) || "当前位置";
    const sectionNumber = sectionNumberFor(section);
    const source = (
      window as Window & {
        __airiSourceWorkspace?: { capturePosition(): SourcePosition | null };
      }
    ).__airiSourceWorkspace?.capturePosition();
    returnStack.push({
      path: documentPath(),
      x: scrollX,
      y: documentScrollPosition(),
      label: clip(source ? source.file : sectionNumber ? `§ ${sectionNumber}` : section, 64),
      location: captureReaderLocation(),
      source: source ?? undefined,
    });
    returnStack = returnStack.slice(-RETURN_HISTORY_MAX);
    persistReturnStack();
    syncReturn();
  };

  const beginLocationRestore = () => {
    locationRestore?.abort();
    const lifetime = new AbortController();
    locationRestore = lifetime;
    for (const type of [
      "pointerdown",
      "keydown",
      "touchstart",
      "wheel",
      "pagehide",
      "compiler:patch-committed",
    ])
      addEventListener(type, () => lifetime.abort(), {
        capture: true,
        passive: true,
        signal: lifetime.signal,
      });
    return lifetime;
  };
  const finishLocationRestore = (lifetime: AbortController) => {
    lifetime.abort();
    if (locationRestore === lifetime) locationRestore = undefined;
  };
  const restoreReturnPoint = async (point: ReturnPoint, behavior: ScrollBehavior) => {
    const lifetime = beginLocationRestore();
    try {
      if (point.location?.anchor) await restoreReaderLocation(point.location, lifetime.signal);
      else scrollDocumentTo(point.y, behavior, point.x);
      if (point.source && !lifetime.signal.aborted)
        window.dispatchEvent(
          new CustomEvent("airi:open-source", {
            detail: { binding: point.source.binding, workspaceViewState: point.source.viewState },
          }),
        );
    } finally {
      finishLocationRestore(lifetime);
    }
  };

  const markArrival = (target: Element) => {
    if (!(target instanceof HTMLElement)) return;
    target.classList.remove("bookmark-arrival");
    void target.offsetWidth;
    target.classList.add("bookmark-arrival");
    window.setTimeout(
      () => target.classList.remove("bookmark-arrival"),
      PUBLIC_CONFIG.reader.bookmarks.arrivalMs,
    );
  };

  const scrollToRecord = async (record: BookmarkRecord) => {
    const lifetime = beginLocationRestore();
    window.dispatchEvent(new CustomEvent("airi:bookmark-jump"));
    try {
      if (record.source) {
        window.dispatchEvent(
          new CustomEvent("airi:open-source", {
            detail: { binding: record.source.binding, workspaceViewState: record.source.viewState },
          }),
        );
        return;
      }
      const ownerId = record.ownerId ?? record.headingId;
      let target: Element | null = null;
      // A still-open source surface has no authored document owner. Its live
      // selector stays local to that surface, never the bookmark panel.
      try {
        const exact = document.querySelector(record.selector);
        if (
          exact?.closest(".airi-source-reader") ||
          (record.ownerId === undefined &&
            exact?.closest("#content-wrap .content") &&
            (!record.headingId || landmarkBefore(exact).id === record.headingId))
        )
          target = exact;
      } catch {
        /* selectors from an older build are resolved in their authored owner */
      }
      if (target) {
        await navigateToReadingTarget(target, { block: "center", signal: lifetime.signal });
      } else if (ownerId) {
        await navigateToReadingTarget(ownerId, {
          block: "center",
          signal: lifetime.signal,
          range:
            record.selector === `#${CSS.escape(ownerId)}`
              ? undefined
              : (owner) => {
                  const local = resolveRecord(record, owner);
                  if (!local) return null;
                  const range = document.createRange();
                  if (local === owner) range.selectNodeContents(local);
                  else range.selectNode(local);
                  return range;
                },
        });
        const owner = document.getElementById(ownerId);
        target = owner && resolveRecord(record, owner);
      } else if (record.ownerId === undefined) {
        const article = document.querySelector("#content-wrap .content");
        target = article && resolveRecord(record, article);
        if (target) await navigateToReadingTarget(target, { block: "center", signal: lifetime.signal });
      }
      if (!target?.isConnected || lifetime.signal.aborted) return;
      window.dispatchEvent(new CustomEvent("airi:bookmark-jump", { detail: { target } }));
      markArrival(target);
    } finally {
      finishLocationRestore(lifetime);
    }
  };

  const jump = (record: BookmarkRecord) => {
    cancelDrag();
    pulseSlot(
      records.findIndex((item) => item.id === record.id),
      "jump",
    );
    const card = [...list.children].find((item) => (item as HTMLElement).dataset.bookmarkId === record.id) as
      HTMLElement | undefined;
    if (card)
      motion(card, [{ backgroundColor: "var(--accent-soft)" }, { backgroundColor: "var(--pane-bg)" }], 360);
    saveReturnPoint();
    leaveBookmarkPanel();
    if (record.path === documentPath()) {
      void scrollToRecord(record);
      return;
    }
    // 跨页会重建 CV；先清理当前页状态，避免浏览器保留旧合成层到卸载帧。
    window.dispatchEvent(new CustomEvent("airi:bookmark-jump"));
    ssSet(SS.bookmarkPending, JSON.stringify({ type: "bookmark", id: record.id } satisfies PendingJump));
    location.assign(`${record.path}${record.headingId ? `#${encodeURIComponent(record.headingId)}` : ""}`);
  };

  const bookmarkPositions = () =>
    new Map(
      [...list.querySelectorAll<HTMLLIElement>("[data-bookmark-id]")].map((item) => [
        item.dataset.bookmarkId!,
        { item, rect: item.getBoundingClientRect() },
      ]),
    );
  const render = (previous = bookmarkPositions()) => {
    const order = new Set(records.map((record) => record.id));
    previous.forEach(({ item }, id) => {
      if (order.has(id)) activeMotions.get(item)?.cancel();
    });
    for (const [id, { item }] of previous) if (!order.has(id) && item.parentElement === list) item.remove();
    records.forEach((record, index) => {
      const kept = previous.get(record.id)?.item;
      const signature = JSON.stringify(record);
      if (kept && kept.dataset.bookmarkPresentation === signature) {
        kept.style.setProperty("--bookmark-slot-ink", slotInk(index));
        kept.classList.remove("is-new");
        if (list.children[index] !== kept) list.insertBefore(kept, list.children[index] ?? null);
        return;
      }
      const item = kept ?? document.createElement("li");
      item.dataset.bookmarkPresentation = signature;
      item.replaceChildren();
      item.className = `bookmark-item${record.id === newId ? " is-new" : ""}`;
      item.dataset.bookmarkId = record.id;
      item.style.setProperty("--bookmark-slot-ink", slotInk(index));
      if (!kept) {
        item.addEventListener("pointerenter", () => highlightSlot(record.id, true));
        item.addEventListener("pointerleave", () => highlightSlot(record.id, false));
        item.addEventListener("focusin", () => highlightSlot(record.id, true));
        item.addEventListener("focusout", () => highlightSlot(record.id, false));
      }

      const card = document.createElement("button");
      card.type = "button";
      card.className = "bookmark-card";
      const heading = document.createElement("b");
      heading.className = "bookmark-section";
      presentResultHeading(heading, record.section, record.headingDepth);
      const sample = document.createElement("span");
      sample.className = "bookmark-excerpt";
      appendSemanticText(
        sample,
        [record.kind === "标题" ? "" : record.title, record.excerpt]
          .filter((text) => text && text !== record.section)
          .join(" "),
      );
      const where = document.createElement("small");
      where.className = "bookmark-location";
      const page = record.documentTitle || (record.path === documentPath() ? document.title : "");
      where.textContent = [record.kind, page].filter(Boolean).join(" · ");
      const grip = document.createElement("span");
      grip.className = "bookmark-grip";
      grip.setAttribute("aria-hidden", "true");
      grip.title = "拖动排序 · 拖出栈外移除";
      card.setAttribute("aria-description", "单击跳转；拖动调整顺序，拖出栈外移除");
      card.append(heading, sample, where);
      resultPreview(card, {
        title: record.section,
        depth: record.headingDepth,
        document: page,
        text: [record.title, record.excerpt].join(" "),
      });
      card.addEventListener("click", (event) => {
        const pointer = (event as PointerEvent).pointerId;
        if (
          suppressCardClick?.id === record.id &&
          event.detail !== 0 &&
          (pointer === undefined || pointer === suppressCardClick.pointerId)
        ) {
          suppressCardClick = null;
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        jump(records.find((item) => item.id === record.id) ?? record);
      });

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "bookmark-remove";
      remove.title = "移除此书签";
      remove.setAttribute("aria-label", `移除书签：${record.title}`);
      remove.replaceChildren(searchControlIcon("close"));
      remove.addEventListener("click", () => {
        removeRecord(record.id);
      });

      item.append(grip, card, remove);
      if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
      if (record.id === newId)
        motion(
          item,
          [
            { opacity: 0, transform: "translateY(-6px)" },
            { opacity: 1, transform: "none" },
          ],
          300,
        );
    });
    for (const [id, before] of previous) {
      const item = before.item;
      if (!order.has(id)) continue;
      const rect = item.getBoundingClientRect();
      if (rect.top !== before.rect.top)
        motion(item, [{ transform: `translateY(${before.rect.top - rect.top}px)` }, { transform: "none" }]);
    }
    syncSlots();
    empty.hidden = records.length > 0;
    list.hidden = records.length === 0;
    count.textContent = String(records.length);
    toggle?.setAttribute("aria-label", `切换书签缓存，当前 ${records.length} 条`);
    edge.setAttribute("aria-label", `切换左栏书签缓存，当前 ${records.length} 条`);
    clearButton.disabled = records.length === 0;
    newId = "";
    notifySidebarLayout("bookmarks");
  };

  const retireCard = (item: HTMLLIElement, exitRect?: DOMRect) => {
    if (!reducedMotion()) {
      const rect = exitRect ?? item.getBoundingClientRect();
      activeMotions.get(item)?.cancel();
      const layer = document.createElement("ol");
      layer.className = "sidebar-bookmarks bookmark-drag-layer";
      layer.popover = "manual";
      layer.inert = true;
      document.body.append(layer);
      openLayer(layer);
      layer.append(item);
      item.classList.remove("is-new", "is-dragging");
      item.classList.add("is-exiting");
      Object.assign(item.style, {
        position: "fixed",
        left: rect.left + "px",
        top: rect.top + "px",
        width: rect.width + "px",
        margin: "0",
        transform: "none",
      });
      const animation = motion(
        item,
        [
          { opacity: 1, transform: "none" },
          { opacity: 0, transform: "translateX(-10px)" },
        ],
        150,
      );
      const cleanup = () => closeLayer(layer);
      if (animation) animation.finished.then(cleanup, cleanup);
      else cleanup();
    }
  };
  const removeRecord = (id: string, exitRect?: DOMRect) => {
    cancelDrag();
    const index = records.findIndex((record) => record.id === id);
    if (index < 0) return;
    const previous = bookmarkPositions();
    const item = previous.get(id)?.item;
    const ownedFocus = !!item?.contains(document.activeElement);
    // Ownership commits now; a departing card's animation only removes its own layer.
    if (item) retireCard(item, exitRect);
    records = records.filter((record) => record.id !== id);
    void persist({ remove: [id] });
    render(previous);
    if (ownedFocus) {
      const next =
        list.children[Math.min(index, records.length - 1)]?.querySelector<HTMLElement>(".bookmark-remove");
      (next ?? capacityUp).focus({ preventScroll: true });
    }
    pulseSlot(Math.min(index, capacity - 1), "remove");
  };

  const setCapacity = (next: number) => {
    cancelDrag();
    const normalized = Math.min(CAPACITY_MAX, Math.max(CAPACITY_MIN, Math.round(next)));
    if (normalized === capacity) return;
    capacity = normalized;
    if (records.length > capacity) {
      const previous = bookmarkPositions();
      records.slice(capacity).forEach((record) => {
        const item = previous.get(record.id)?.item;
        if (item) retireCard(item);
      });
      records = records.slice(0, capacity);
      panel.classList.add("did-evict");
      clearTimeout(flashTimer);
      flashTimer = window.setTimeout(
        () => panel.classList.remove("did-evict"),
        PUBLIC_CONFIG.reader.bookmarks.evictMs,
      );
      render(previous);
    }
    void persist({ capacity });
    syncCapacity();
    motion(slots, [{ opacity: 0.6 }, { opacity: 1 }], 180);
  };

  const insertAtTop = (record: BookmarkRecord): boolean => {
    // records 的索引就是面板从上到下的视觉顺序：0 是顶部，最后一项是底部。
    // 因而截取前 capacity 项可保证手动排序后依旧淘汰当前最底部的一项。
    const ordered = [record, ...records.filter((item) => item.id !== record.id)];
    const evictedBottom = ordered.length > capacity;
    records = ordered.slice(0, capacity);
    return evictedBottom;
  };

  let captures: Promise<unknown> = Promise.resolve();
  const addRecord = async (target: Element, kind = "target") => {
    // Mirrors and controls are presentation, not durable reading locations.
    if (!target.closest("#content-wrap .content,.airi-source-reader")) return false;
    const sourceSurface = target.closest(".airi-source-reader");
    const source = sourceSurface
      ? (
          window as Window & {
            __airiSourceWorkspace?: { captureBookmark?: (target: Element) => SourceBookmark | null };
          }
        ).__airiSourceWorkspace?.captureBookmark?.(target)
      : null;
    // A source bookmark needs a real file position, rather than the editor's
    // loading message, toolbar, or a temporary Monaco line number.
    if (sourceSurface && !source) return false;
    cancelDrag();
    const summary = summaryFor(target, kind);
    if (source) {
      summary.source = source;
      summary.headingId = "";
      summary.section = `${source.file}:L${source.line}`;
      summary.sectionNumber = "";
      summary.headingDepth = 1;
      summary.kind = "源码";
    }
    const heading = Boolean(target.id && target.id === summary.headingId);
    // Preserve capture order and the bounded DOM excerpt before address IO;
    // queued work owns data, not a node that the reader may evict.
    const capture = async () => {
      const authored =
        directory && summary.headingId ? await directory.get(summary.headingId, lifetime.signal) : null;
      lifetime.signal.throwIfAborted();
      if (authored) {
        summary.section = authored.title;
        summary.sectionNumber = sectionNumberFor(authored.title);
        summary.headingDepth = authored.depth;
        if (heading) summary.title = clip(authored.title, MAX_TITLE);
      }
      const identity = bookmarkIdentity(summary);
      const existing = records.find((record) => bookmarkIdentity(record) === identity);
      const record: BookmarkRecord = {
        ...summary,
        id: existing?.id ?? `bm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      };
      const evicted = insertAtTop(record);
      newId = record.id;
      if (evicted) {
        panel.classList.add("did-evict");
        clearTimeout(flashTimer);
        flashTimer = window.setTimeout(
          () => panel.classList.remove("did-evict"),
          PUBLIC_CONFIG.reader.bookmarks.evictMs,
        );
      }
      const saved = persist({ add: record });
      list.scrollTop = 0;
      const previous = bookmarkPositions();
      const liveIds = new Set(records.map((record) => record.id));
      previous.forEach(({ item }, id) => {
        if (!liveIds.has(id)) retireCard(item);
      });
      render(previous);
      pulseSlot(0, evicted ? "evict" : "add");
      if (evicted) pulseSlot(capacity - 1, "evict");
      edge.classList.add("has-new-bookmark");
      window.setTimeout(
        () => edge.classList.remove("has-new-bookmark"),
        PUBLIC_CONFIG.reader.bookmarks.addedMs,
      );
      panel.classList.add("has-new-bookmark");
      window.setTimeout(
        () => panel.classList.remove("has-new-bookmark"),
        PUBLIC_CONFIG.reader.bookmarks.addedMs,
      );
      return saved;
    };
    const completed = captures.then(capture);
    captures = completed.catch((error) => {
      if (!lifetime.signal.aborted) console.error("书签保存未完成", error);
    });
    return completed;
  };

  window.addEventListener("airi:bookmark-capture", ((
    event: CustomEvent<{ target?: Element; kind?: string; onComplete?: (saved: boolean) => void }>,
  ) => {
    const { target, kind, onComplete } = event.detail ?? {};
    if (target instanceof Element) void addRecord(target, kind).then(onComplete, () => onComplete?.(false));
  }) as EventListener);

  // The hold belongs to the touched passage, even when the CV overlay is off.
  if (presentation.holdToBookmark) {
    const content = $("content-wrap")!;
    let press: PointerEvent | undefined;
    let timer = 0;
    let saved: Element | null = null;
    const cancel = () => {
      clearTimeout(timer);
      press = undefined;
    };
    const options = { signal: lifetime.signal, passive: true };
    document.addEventListener(
      "pointerdown",
      (event) => {
        cancel();
        saved = null;
        if (!event.isPrimary || event.pointerType !== "touch" || !(event.target instanceof Element)) return;
        if (
          !content.contains(event.target) ||
          event.target.closest(
            "a,button,input,select,textarea,summary:not(.docs-blog-post-summary),[contenteditable=true]",
          )
        )
          return;
        const target = event.target.closest("p,li,pre,td,th,blockquote,figcaption,h1,h2,h3,h4,h5,h6");
        if (!target?.closest(".content")) return;
        press = event;
        timer = window.setTimeout(() => {
          if (!target.isConnected) return;
          saved = target;
          void addRecord(target).catch(() => {});
        }, 480);
      },
      options,
    );
    document.addEventListener(
      "pointermove",
      (event) => {
        if (
          press?.pointerId === event.pointerId &&
          Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) > 8
        )
          cancel();
      },
      options,
    );
    for (const type of ["pointerup", "pointercancel", "scroll"]) {
      document.addEventListener(type, cancel, { ...options, capture: true });
    }
    window.addEventListener("blur", cancel, options);
    lifetime.signal.addEventListener("abort", cancel, { once: true });
    content.addEventListener(
      "contextmenu",
      (event) => {
        if (press || (event.target instanceof Node && saved?.contains(event.target))) event.preventDefault();
      },
      { signal: lifetime.signal },
    );
    content.addEventListener(
      "click",
      (event) => {
        if (event.detail && event.target instanceof Node && saved?.contains(event.target)) {
          event.preventDefault();
          event.stopPropagation();
          saved = null;
        }
      },
      { capture: true, signal: lifetime.signal },
    );
  }

  function leaveBookmarkPanel() {
    if (temporaryPanel() && pinnedOpen) {
      pinnedOpen = false;
      syncOpen();
    }
    closeOutlineDrawer();
  }

  function togglePanel() {
    if (temporaryPanel()) {
      if (!pinnedOpen) {
        openedFromReading = reopenOutline();
        pinnedOpen = true;
      } else {
        pinnedOpen = false;
        if (openedFromReading) closeOutlineDrawer();
      }
      syncOpen();
      return;
    }
    if (pinnedOpen && reopenOutline()) {
      syncToggle();
      return;
    }
    pinnedOpen = !pinnedOpen;
    lsSet(LS.bookmarkCacheOpen, pinnedOpen ? "1" : "0");
    syncOpen(true);
  }
  if (presentation.holdToBookmark) {
    $("btn-left")?.addEventListener(
      "click",
      (event) => {
        if (!temporaryPanel() || !pinnedOpen) return;
        event.stopImmediatePropagation();
        pinnedOpen = false;
        syncOpen();
        reopenOutline();
      },
      { capture: true, signal: lifetime.signal },
    );
  }
  touch.addEventListener(
    "change",
    () => {
      syncCaptureHelp();
      syncSlots();
    },
    { signal: lifetime.signal },
  );
  toggle?.addEventListener("click", togglePanel);
  capacityDown.addEventListener("click", () => setCapacity(capacity - 1));
  capacityUp.addEventListener("click", () => setCapacity(capacity + 1));
  clearButton.addEventListener("click", () => {
    cancelDrag();
    if (!records.length) return;
    const previous = bookmarkPositions();
    previous.forEach(({ item }) => retireCard(item));
    const remove = records.map((record) => record.id);
    records = [];
    newId = "";
    void persist({ remove });
    render(previous);
    [...slots.children].forEach((_, index) => pulseSlot(index, "clear"));
    panel.classList.add("did-clear");
    window.setTimeout(() => panel.classList.remove("did-clear"), PUBLIC_CONFIG.reader.bookmarks.clearMs);
  });

  returnButton.addEventListener("click", () => {
    cancelDrag();
    const returnPoint = returnStack.at(-1);
    if (!returnPoint) return;
    leaveBookmarkPanel();
    window.dispatchEvent(new CustomEvent("airi:bookmark-jump"));
    if (returnPoint.path === documentPath()) {
      void restoreReturnPoint(returnPoint, "smooth");
      returnStack.pop();
      persistReturnStack();
      syncReturn();
      return;
    }
    ssSet(SS.bookmarkPending, JSON.stringify({ type: "return" } satisfies PendingJump));
    location.assign(returnPoint.path);
  });

  // Lift the real control, keeping the exact grab point. Only its landing slot
  // stays in the stack; a top-layer host avoids clipping at the pane boundary.
  let dragState: {
    pointerId: number;
    item: HTMLLIElement;
    startY: number;
    startX: number;
    grabX: number;
    grabY: number;
    width: number;
    style: string;
    dragging: boolean;
    outside: boolean;
    x: number;
    y: number;
    time: number;
    scrollTop: number;
    placeholder?: HTMLLIElement;
    layer?: HTMLOListElement;
  } | null = null;
  let dragFrame = 0;
  let releaseDragPointer: (() => void) | undefined;
  const stackAvailable = () =>
    pinnedOpen && !panel.hidden && !document.getElementById("pane-left")?.classList.contains("collapsed");
  const restoreLifted = (state: NonNullable<typeof dragState>) => {
    cancelAnimationFrame(dragFrame);
    dragFrame = 0;
    const { item, placeholder, layer, style } = state;
    // Restore DOM ownership before releasing pointer capture.
    if (placeholder?.isConnected) placeholder.replaceWith(item);
    item.style.cssText = style;
    item.classList.remove("is-dragging", "will-remove");
    if (item.hasPointerCapture(state.pointerId)) item.releasePointerCapture(state.pointerId);
    if (layer) closeLayer(layer);
    list.classList.remove("is-reordering");
    panel.classList.remove("is-lifting", "will-remove");
    [...slots.children].forEach((slot) => slot.classList.remove("is-lifted", "is-removing"));
    dispatchEvent(new CustomEvent("airi:bookmark-drag", { detail: { active: false } }));
  };
  // A compatibility click still belongs to the previous drag, including a
  // cancelled drag. Only a new primary press starts a new click intent.
  window.addEventListener(
    "pointerdown",
    (event) => {
      if (event.isPrimary && event.button === 0 && !dragState?.dragging) suppressCardClick = null;
    },
    { capture: true },
  );
  list.addEventListener("pointerdown", (event: PointerEvent) => {
    const origin = event.target as Element;
    const item = origin.closest<HTMLLIElement>("[data-bookmark-id]");
    if (!item || origin.closest(".bookmark-remove") || event.button !== 0 || !event.isPrimary || dragState)
      return;
    if (event.pointerType === "touch" && !origin.closest(".bookmark-grip")) return;
    const release = ownPointer(event, item, {
      kind: "control",
      move: (next) => moveDrag(next),
      end: (next) => {
        releaseDragPointer = undefined;
        if (next) finishDrag(next);
        else discardDrag();
      },
    });
    if (!release) return;
    releaseDragPointer = release;
    const rect = item.getBoundingClientRect();
    dragState = {
      pointerId: event.pointerId,
      item,
      startX: event.clientX,
      startY: event.clientY,
      grabX: event.clientX - rect.left,
      grabY: event.clientY - rect.top,
      width: rect.width,
      style: item.style.cssText,
      dragging: false,
      outside: false,
      x: event.clientX,
      y: event.clientY,
      time: performance.now(),
      scrollTop: list.scrollTop,
    };
  });

  const moveLanding = (state: NonNullable<typeof dragState>, now: number, scroll = true) => {
    if (!stackAvailable()) {
      cancelDrag();
      return;
    }
    const stack = panel.getBoundingClientRect();
    state.outside =
      state.x < stack.left || state.x > stack.right || state.y < stack.top || state.y > stack.bottom;
    state.item.classList.toggle("will-remove", state.outside);
    panel.classList.toggle("will-remove", state.outside);
    const slot = slots.children[records.findIndex((record) => record.id === state.item.dataset.bookmarkId)];
    slot?.classList.add("is-lifted");
    slot?.classList.toggle("is-removing", state.outside);
    if (state.outside) return;
    const listRect = list.getBoundingClientRect();
    const origin = listRect.top - list.scrollTop;
    const candidates = [...list.querySelectorAll<HTMLLIElement>(".bookmark-item")];
    // Sorting consumes flow geometry. FLIP transforms belong only to paint.
    const before =
      candidates.find((item) => state.y < origin + item.offsetTop + item.offsetHeight / 2) ?? null;
    const placeholder = state.placeholder!;
    if (placeholder.nextElementSibling !== before && (before || placeholder !== list.lastElementChild)) {
      const visual = candidates.map((item) => ({ item, top: item.getBoundingClientRect().top }));
      candidates.forEach((item) => activeMotions.get(item)?.cancel());
      list.insertBefore(placeholder, before);
      for (const { item, top } of visual) {
        const shift = top - (origin + item.offsetTop);
        if (shift) motion(item, [{ transform: `translateY(${shift}px)` }, { transform: "none" }], 160);
      }
    }
    if (!scroll) return;
    const edgeSize = Math.min(36, listRect.height / 4);
    const direction =
      state.y < listRect.top + edgeSize
        ? -Math.min(1, (listRect.top + edgeSize - state.y) / edgeSize)
        : state.y > listRect.bottom - edgeSize
          ? Math.min(1, (state.y - listRect.bottom + edgeSize) / edgeSize)
          : 0;
    const previous = list.scrollTop;
    list.scrollTop += (direction * 620 * Math.min(32, Math.max(1, now - state.time))) / 1000;
    state.time = now;
    if (list.scrollTop !== previous) scheduleDragFrame();
  };
  const scheduleDragFrame = () => {
    if (dragFrame || !dragState?.dragging) return;
    dragFrame = requestAnimationFrame((now) => {
      dragFrame = 0;
      if (dragState?.dragging) moveLanding(dragState, now);
    });
  };
  list.addEventListener("scroll", scheduleDragFrame, { passive: true });

  const moveDrag = (event: PointerEvent) => {
    const state = dragState;
    if (!state || event.pointerId !== state.pointerId) return;
    const { item } = state;
    if (!state.dragging && Math.hypot(event.clientX - state.startX, event.clientY - state.startY) < 5) return;
    if (!state.dragging) {
      state.dragging = true;
      suppressCardClick = { id: item.dataset.bookmarkId ?? "", pointerId: event.pointerId };
      dispatchEvent(new CustomEvent("airi:bookmark-drag", { detail: { active: true } }));
      activeMotions.get(item)?.cancel();
      const rect = item.getBoundingClientRect();
      const placeholder = document.createElement("li");
      placeholder.className = "bookmark-placeholder";
      placeholder.dataset.bookmarkId = item.dataset.bookmarkId;
      placeholder.setAttribute("aria-hidden", "true");
      placeholder.style.height = rect.height + "px";
      placeholder.style.setProperty(
        "--bookmark-slot-ink",
        item.style.getPropertyValue("--bookmark-slot-ink"),
      );
      item.before(placeholder);
      const layer = document.createElement("ol");
      layer.className = "sidebar-bookmarks bookmark-drag-layer";
      layer.popover = "manual";
      layer.dataset.readerSurface = "bookmarks";
      document.body.append(layer);
      openLayer(layer);
      layer.append(item);
      item.classList.remove("is-new");
      item.classList.add("is-dragging");
      Object.assign(item.style, {
        position: "fixed",
        left: "0",
        top: "0",
        width: state.width + "px",
        margin: "0",
      });
      item.setPointerCapture(event.pointerId);
      state.layer = layer;
      state.placeholder = placeholder;
      list.classList.add("is-reordering");
      panel.classList.add("is-lifting");
    }
    event.preventDefault();
    state.x = event.clientX;
    state.y = event.clientY;
    item.style.transform = `translate3d(${state.x - state.grabX}px,${state.y - state.grabY}px,0)`;
    scheduleDragFrame();
  };

  const discardDrag = () => {
    if (!dragState) return;
    const state = dragState;
    dragState = null;
    suppressCardClick = { id: state.item.dataset.bookmarkId ?? "", pointerId: state.pointerId };
    restoreLifted(state);
    if (state.dragging) {
      list.scrollTop = state.scrollTop;
      render();
    }
  };
  const cancelDrag = () => {
    if (releaseDragPointer) releaseDragPointer();
    else discardDrag();
  };
  const finishDrag = (event: PointerEvent) => {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    if (!stackAvailable()) {
      cancelDrag();
      return;
    }
    const state = dragState;
    if (state.dragging) {
      state.x = event.clientX;
      state.y = event.clientY;
      state.item.style.transform = `translate3d(${state.x - state.grabX}px,${state.y - state.grabY}px,0)`;
      moveLanding(state, performance.now(), false);
    }
    dragState = null;
    if (!state.dragging) {
      state.item.querySelector<HTMLElement>(".bookmark-card")?.focus({ preventScroll: true });
      return;
    }
    const { item } = state;
    const from = item.getBoundingClientRect();
    const stack = panel.getBoundingClientRect();
    const outside =
      event.clientX < stack.left ||
      event.clientX > stack.right ||
      event.clientY < stack.top ||
      event.clientY > stack.bottom;
    suppressCardClick = { id: item.dataset.bookmarkId ?? "", pointerId: event.pointerId };
    restoreLifted(state);
    if (outside) {
      removeRecord(item.dataset.bookmarkId!, from);
      return;
    }
    const order = [...list.querySelectorAll<HTMLElement>("[data-bookmark-id]")].map(
      (element) => element.dataset.bookmarkId,
    );
    const byId = new Map(records.map((record) => [record.id, record]));
    records = order.flatMap((id) => (id && byId.has(id) ? [byId.get(id)!] : []));
    void persist({ order: records.map((record) => record.id) });
    const previous = bookmarkPositions();
    // A quick drop near the scroll edge must leave its landing card visible.
    const top = item.offsetTop,
      bottom = top + item.offsetHeight;
    if (item.offsetHeight > list.clientHeight || top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
    render(previous);
    const to = item.getBoundingClientRect();
    motion(
      item,
      [
        {
          transform: `translate(${from.left - to.left}px,${from.top - to.top}px)`,
        },
        { transform: "none" },
      ],
      180,
    );
    pulseSlot(
      records.findIndex((record) => record.id === item.dataset.bookmarkId),
      "settle",
    );
  };
  addEventListener("resize", cancelDrag);
  addEventListener("airi:reader-layout", () => {
    if (temporaryPanel() && pinnedOpen && panel.closest(".pane.collapsed")) {
      pinnedOpen = false;
      syncOpen();
    } else syncToggle();
    if (dragState?.dragging && !stackAvailable()) cancelDrag();
  });
  addEventListener("airi:bookmarks-visibility", (event) => {
    if (!(event as CustomEvent).detail.open) cancelDrag();
  });

  addEventListener(
    "keydown",
    (event: KeyboardEvent) => {
      if (event.key === "Escape" && dragState?.dragging) {
        cancelDrag();
        consumePageShortcut(event);
        return;
      }
      if (isShortcutEditingTarget(event.target)) return;
      if (matches(SHORTCUTS.toggleBookmarks, event)) togglePanel();
      else if (matches(SHORTCUTS.returnBookmark, event) && !returnButton.disabled) returnButton.click();
      else return;
      consumePageShortcut(event);
    },
    { capture: true },
  );

  const restorePending = async () => {
    const pending = safeJson<PendingJump | null>(ssGet(SS.bookmarkPending), null);
    if (!pending) return;
    ssRemove(SS.bookmarkPending);
    await waitForLayoutFonts();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (pending.type === "return") {
      const returnPoint = returnStack.at(-1);
      if (!returnPoint || returnPoint.path !== documentPath()) return;
      await restoreReturnPoint(returnPoint, "auto");
      returnStack.pop();
      persistReturnStack();
      syncReturn();
      return;
    }
    const record = records.find((item) => item.id === pending.id);
    /* 跨页首次定位发生在全页几何门禁内，不播放平滑滚动。否则遮罩退场时
       动画可能仍未结束，读者会看到正文继续移动。 */
    if (record) await scrollToRecord(record);
  };

  const resume = () => {
    cancelDrag();
    // A frozen page keeps its old closures while another document updates the
    // shared cache. Read each owner independently; unavailable storage must not
    // erase the records that remain usable in this page's memory.
    const read = (storage: "localStorage" | "sessionStorage", key: string) => {
      try {
        return { value: window[storage].getItem(key) };
      } catch {
        return undefined;
      }
    };
    const bookmarks = read("localStorage", LS.bookmarkCache);
    let changed = false;
    if (bookmarks && !pending.length) {
      const value = bookmarks.value === null ? [] : safeJson<unknown>(bookmarks.value, null);
      if (Array.isArray(value)) {
        const next = validRecords(value);
        changed = JSON.stringify(next) !== JSON.stringify(records);
        records = next;
        committedIds = next.map((item) => item.id);
      }
    }
    const limit = read("localStorage", LS.bookmarkCacheCapacity);
    if (limit && !pending.length) capacity = bookmarkCapacity(limit.value);
    const open = read("localStorage", LS.bookmarkCacheOpen);
    if (open && !temporaryPanel())
      pinnedOpen = open.value === "1" || (open.value === null && DEFAULTS.bookmarkCacheOpen);
    const history = read("sessionStorage", SS.bookmarkReturn);
    if (history) {
      const value = history.value === null ? [] : safeJson<unknown>(history.value, null);
      if (value && typeof value === "object") returnStack = validReturnStack(value);
    }
    // Reconciliation is read-only: a resumed page must not publish its stale
    // capacity or cache before the shared snapshot has been installed.
    syncOpen();
    syncReturn();
    syncCapacity();
    if (changed) render();
  };
  addEventListener("airi:reader-resume", resume);
  addEventListener("storage", (event) => {
    if (
      event.key === null ||
      (
        [LS.bookmarkCache, LS.bookmarkCacheCapacity, LS.bookmarkCacheOpen, SS.bookmarkReturn] as string[]
      ).includes(event.key)
    )
      resume();
  });

  records = records.slice(0, capacity);
  if (toggle) toggle.hidden = false;
  syncOpen();
  syncReturn();
  syncCapacity();
  render();
  /* 跨页书签恢复也是首屏定位的一部分。必须在加载层退场前完成，避免读者
     先看到文档顶部，再在正文已经可读后突然跳到目标位置。 */
  await restorePending();
}
