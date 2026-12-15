import type { SearchHit, SearchOptions, SearchResult } from "../engine/types";
import { buildGlobalResultUrl } from "./links";
import { hitKey } from "../engine/session";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import {
  resultNumber,
  resultTreeHeading,
  resultTreeRail,
  resultPreview,
  resultLocation,
} from "./result-presentation";
let resultId = 0;

function resultLink(hit: SearchHit, query: string, options: SearchOptions) {
  const link = document.createElement("a");
  link.className = "gs-result gs-ft";
  link.target = "_blank";
  link.rel = "noopener";
  link.dataset.hitKey = hitKey(hit);
  link.id = `gs-option-${++resultId}`;
  link.setAttribute("role", "treeitem");
  const doc = hit.doc!,
    segment = hit.segment!;
  link.dataset.contentKind = segment.kind ?? "prose";
  link.dataset.matchKind = hit.kind;
  link.href = buildGlobalResultUrl(new URL(hit.indexUrl!), doc.f, segment.slug, query, options, hit);
  const body = document.createElement("span");
  body.className = "search-result-body";
  const snippet = document.createElement("span");
  snippet.className = "gs-r-snip";
  const first = hit.ranges[0] ?? [0, 100],
    start = Math.max(0, first[0] - 80),
    end = Math.min(segment.txt.length, first[1] + 180);
  let cursor = start;
  if (start) snippet.append("…");
  for (const [lo, hi] of hit.ranges) {
    if (hi <= cursor || lo >= end) continue;
    snippet.append(segment.txt.slice(cursor, Math.max(cursor, lo)));
    const mark = document.createElement("mark");
    mark.textContent = segment.txt.slice(Math.max(cursor, lo), Math.min(hi, end));
    snippet.append(mark);
    cursor = Math.min(hi, end);
  }
  snippet.append(segment.txt.slice(cursor, end), end < segment.txt.length ? "…" : "");
  const facts = resultLocation(segment.kind, segment.source);
  if (hit.kind !== "exact") {
    const why = document.createElement("span");
    why.className = "gs-r-match";
    why.textContent =
      ({ synonym: "同义词", typo: "拼写近似", tokens: "词序／子词" } as Record<string, string>)[hit.kind] ??
      "近似";
    facts.append(why);
  }
  body.append(snippet, facts);
  link.append(resultNumber(0, "gs-r-ordinal"), body);
  resultPreview(link, {
    title: segment.title || doc.t,
    depth: segment.d,
    document: [doc.collection, doc.t].filter(Boolean).join(" · "),
    ancestors: segment.crumb,
    text: segment.txt,
    at: first[0],
    until: first[1],
    kind: segment.kind,
    source: segment.source,
    ordinal: () => Number(link.dataset.resultOrdinal),
    section: segment.slug,
    page: link.href,
  });
  return link;
}

/** Overlapping windows bound DOM size without a user-visible pagination mode.
 * Stable links retain focus/selection; geometry is read before reconciliation. */
export function createResultView(root: HTMLElement, request: (offset: number) => void) {
  const config = PUBLIC_CONFIG.reader.search;
  let result: SearchResult | null = null,
    pending = false,
    frame = 0,
    active = false;
  let nodes: HTMLAnchorElement[] = [];
  type Branch = {
    key: string;
    title: string;
    depth: number;
    ink: number;
    count: number;
    first?: number;
    last?: number;
    children: (Branch | HTMLAnchorElement)[];
    preview?: { section?: string; page?: string };
  };
  const collapsed = new Set<string>();
  let tree: Branch[] = [];
  const drawTree = (focusKey?: string) => {
    const rows: { element: HTMLElement; depth: number }[] = [];
    const append = (branch: Branch) => {
      const heading = resultTreeHeading(
        branch.title,
        branch.ink,
        collapsed.has(branch.key),
        branch.count,
        branch.first ? [branch.first, branch.last!] : undefined,
        branch.preview,
      );
      heading.dataset.resultBranch = branch.key;
      heading.setAttribute("role", "treeitem");
      heading.setAttribute("aria-level", String(branch.depth));
      heading.onclick = () => {
        if (collapsed.has(branch.key)) collapsed.delete(branch.key);
        else collapsed.add(branch.key);
        drawTree(branch.key);
        dispatchEvent(new Event("airi:right-results-layout"));
      };
      rows.push({ element: heading, depth: branch.depth });
      if (!collapsed.has(branch.key))
        for (const child of branch.children) {
          if (child instanceof HTMLAnchorElement) {
            child.setAttribute("aria-level", String(Math.min(6, branch.depth + 1)));
            rows.push({ element: child, depth: Math.min(6, branch.depth + 1) });
          } else append(child);
        }
    };
    tree.forEach(append);
    root.replaceChildren(...rows.map((row) => row.element), status, ...(failure ? [failure] : []));
    const measured = rows.map(({ element, depth }) => ({
      element,
      depth,
      height: element.getBoundingClientRect().height,
    }));
    measured.forEach((row, i) => {
      row.element.querySelector(":scope > .search-tree-rail")?.remove();
      resultTreeRail(row.element, row.depth, row.height, measured[i - 1], measured[i + 1]);
      if (focusKey !== undefined && row.element.dataset.resultBranch === focusKey)
        row.element.focus({ preventScroll: true });
    });
  };
  const status = document.createElement("div");
  let failure: HTMLElement | undefined;
  status.className = "gs-continuation";
  status.setAttribute("role", "status");
  const selected = () => {
    const s = getSelection();
    return s && !s.isCollapsed && (root.contains(s.anchorNode) || root.contains(s.focusNode));
  };
  const anchor = (key?: string) => {
    const top = root.getBoundingClientRect().top;
    const visibleNodes = [...root.querySelectorAll<HTMLAnchorElement>(".gs-result")];
    const node =
      visibleNodes.find((n) => key && n.dataset.hitKey === key) ??
      visibleNodes.find((n) => n === document.activeElement) ??
      visibleNodes.find((n) => n.getBoundingClientRect().bottom > top);
    return node
      ? {
          key: node.dataset.hitKey!,
          top: node.getBoundingClientRect().top,
          focused: node === document.activeElement,
        }
      : null;
  };
  const check = () => {
    frame = 0;
    if (!active || pending || !result || !root.clientHeight || selected()) return;
    if (collapsed.size && root.scrollHeight <= root.clientHeight + 1) return;
    const offset = result.offset ?? 0,
      end = offset + result.hits.length;
    let next = offset;
    if (root.scrollTop < config.prefetchDistancePx && offset > 0)
      next = Math.max(0, offset - config.resultStep);
    else if (
      root.scrollHeight - root.scrollTop - root.clientHeight < config.prefetchDistancePx &&
      end < result.total
    )
      next = offset + config.resultStep;
    if (next === offset) return;
    const focused = nodes.findIndex((n) => n === document.activeElement);
    if (focused >= 0 && (offset + focused < next || offset + focused >= next + config.resultWindow)) return;
    pending = true;
    request(next);
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(check);
  };
  root.addEventListener("scroll", schedule, { passive: true });
  root.addEventListener("focusin", schedule);
  document.addEventListener("selectionchange", schedule);
  const resize = new ResizeObserver(() => {
    if (active && tree.length) drawTree();
    schedule();
  });
  resize.observe(root);
  return {
    anchor,
    active(value: boolean) {
      active = value;
      if (value) schedule();
    },
    reset() {
      result = null;
      pending = false;
      nodes = [];
      tree = [];
      collapsed.clear();
      failure = undefined;
      root.replaceChildren();
      root.scrollTop = 0;
    },
    showFailure(notice?: HTMLElement) {
      failure?.remove();
      failure = notice;
      if (notice) root.append(notice);
    },
    render(next: SearchResult, query: string, options: SearchOptions, saved = anchor()) {
      const sameWindow =
        !!result &&
        result.offset === next.offset &&
        nodes.length === next.hits.length &&
        next.hits.every((hit, i) => hitKey(hit) === nodes[i].dataset.hitKey);
      if (!sameWindow) {
        const old = new Map(nodes.map((n) => [n.dataset.hitKey!, n]));
        nodes = next.hits.map((hit) => old.get(hitKey(hit)) ?? resultLink(hit, query, options));
        tree = [];
        const branches = new Map<string, Branch>();
        const ensure = (
          key: string,
          title: string,
          depth: number,
          ink: number,
          parent?: Branch,
          preview?: Branch["preview"],
        ): Branch => {
          let old = branches.get(key);
          // Descendants can introduce a branch before its own matches.
          // Keep the common branch, but separate same-title siblings with
          // distinct destinations instead of previewing the first sibling.
          if (old?.preview?.section && preview?.section && old.preview.section !== preview.section) {
            key += "\n#" + preview.section;
            old = branches.get(key);
          }
          if (old) {
            if (!old.preview?.section && preview?.section) old.preview = preview;
            return old;
          }
          const branch: Branch = {
            key,
            title,
            depth: Math.min(5, depth),
            ink,
            count: 0,
            children: [],
            preview,
          };
          branches.set(key, branch);
          if (parent) parent.children.push(branch);
          else tree.push(branch);
          return branch;
        };
        next.hits.forEach((hit, i) => {
          const doc = hit.doc!,
            segment = hit.segment!;
          const key = hit.indexUrl + ":" + doc.f;
          let parent = ensure(key, [doc.collection, doc.t].filter(Boolean).join(" · "), 1, 1, undefined, {
            section: "",
            page: nodes[i].href,
          });
          parent.count += hit.occurrences ?? hit.ranges.length;
          const crumb = Array.isArray(segment.crumb) ? segment.crumb : segment.crumb ? [segment.crumb] : [];
          const titles = [...crumb, segment.title ?? "文档开头"].filter(
            (title, at) => title && (at !== 0 || title !== doc.t),
          );
          let path = key;
          for (const [at, title] of titles.entries()) {
            path += "\n" + title;
            const section = at === titles.length - 1 ? segment.slug : "";
            parent = ensure(path, title, at + 2, Math.max(1, segment.d - titles.length + at + 1), parent, {
              section,
              page: nodes[i].href,
            });
            parent.count += hit.occurrences ?? hit.ranges.length;
          }
          parent.children.push(nodes[i]);
        });
      }
      const ordered: HTMLAnchorElement[] = [];
      const order = (branch: Branch) => {
        branch.first = (next.offset ?? 0) + ordered.length + 1;
        for (const child of branch.children) {
          if (child instanceof HTMLAnchorElement) ordered.push(child);
          else order(child);
        }
        branch.last = (next.offset ?? 0) + ordered.length;
      };
      tree.forEach(order);
      ordered.forEach((n, i) => {
        const ordinal = (next.offset ?? 0) + i;
        if (n.dataset.resultOrdinal !== String(ordinal + 1)) {
          n.dataset.resultOrdinal = String(ordinal + 1);
          const number = n.querySelector<HTMLElement>(".gs-r-ordinal")!;
          number.textContent = String(ordinal + 1).padStart(2, "0");
          number.setAttribute("aria-label", `第 ${ordinal + 1} 个搜索结果`);
          n.setAttribute("aria-posinset", String(ordinal + 1));
        }
        n.setAttribute("aria-setsize", String(next.total));
      });
      const continuation = next.error
        ? "部分结果未能读取。"
        : !next.complete
          ? "正在继续搜索…"
          : (next.offset ?? 0) + next.hits.length < next.total
            ? "继续向下滚动查看更多"
            : "已显示到最后一条";
      if (status.textContent !== continuation) status.textContent = continuation;
      if (!sameWindow) drawTree();
      if (!sameWindow && saved) {
        const node = nodes.find((n) => n.dataset.hitKey === saved.key);
        if (node && root.contains(node)) {
          root.scrollTop += node.getBoundingClientRect().top - saved.top;
          if (saved.focused) node.focus({ preventScroll: true });
        }
      }
      result = next;
      pending = false;
      schedule();
      return !sameWindow;
    },
    destroy() {
      resize.disconnect();
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", schedule);
    },
  };
}
