import { readInlineContent } from "../../reading/windows/inline-content";
import { hitRanges } from "../engine/ranges";
import { searchMetadata } from "../../../shared/search/search-metadata.mjs";
import { createViewportIndex } from "../../virtual/viewport-index";
import { readerLayoutChangesGeometry } from "../../reading/layout/reader-geometry";
import { activeReadingSurface } from "../../reader/reader-surface";
import { projectPageSearchSeed } from "../../../shared/search/page-search-delta.mjs";
import { yieldReaderTask } from "../../virtual/cooperative-yield";
import { rememberSearchRange, restoreSearchRange } from "../engine/stable-range";
import { observeSearchPresentation } from "./presentation-mutations.mjs";
import { gunzip, gunzipSync } from "fflate";
import {
  projectSearch,
  searchHeadingText,
  SEARCH_IGNORED_SELECTOR,
  searchFoldProofValid,
} from "../../../shared/search/search-projection.mjs";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import { normalizeSearchChunks } from "../../../shared/search/search-core.mjs";
import { loadPayload } from "../../resources/payloads";
import { windowOwnerHidden, windowSearchProjections } from "../../reading/windows/shard-search-visibility";
import { shardOwnerIds } from "../../reading/windows/shard-owners";
import type { SearchHit, SearchHitMetadata, Segment, SearchOptions, PageMatchRoot } from "../engine/types";
import { PageMatchReader } from "../results/page-result-store";
import { SearchVisibility } from "../engine/visibility";
import { decodeSeedFrameAsync, SEED_FRAME_ENCODING } from "../../../shared/search/seed-frame.mjs";
import { SEARCH_SEED_TREE_ENCODING, checkSeedTree } from "../../../shared/search/search-seed-tree.mjs";
import {
  isSeedCompositionEncoding,
  checkSeedComposition,
} from "../../../shared/search/search-seed-composition.mjs";
import {
  openLogicalReadingStates,
  type LogicalOwnerState,
  type LogicalOwnerFoldProof,
  type LogicalOwnerFlowSpan,
  type LogicalOwnerStateReader,
} from "../../logical/state/logical-reading-state";
import { materializeReadingTarget, type ReadingTargetOptions } from "../../reading/windows/section-folds";
import { logicalDocumentFromPage } from "../../logical/logical-document";
import { materializeDetailSearch } from "../../dsl/dsl-detail-content";
/** An owner can contain both a summary and a folded body. Keep each text
 * occurrence's proof; the owner API receives compatible variants in batches
 * through the same immutable reader, without inventing another identity. */
const hitStatesFor = async (
  hits: SearchHitMetadata[],
  readStates: LogicalOwnerStateReader | undefined,
  signal: AbortSignal,
) => {
  const result = new Map<string, LogicalOwnerState>();
  if (!readStates) return result;
  type Variant = {
    folded: boolean;
    proof?: LogicalOwnerFoldProof;
    flow?: LogicalOwnerFlowSpan;
    hits: string[];
  };
  const variants = new Map<string, Map<string, Variant>>();
  for (const hit of hits) {
    const owner = hit.segment?.o,
      proof = hit.segment?.folds,
      flow = hit.segment?.flow;
    if (!owner) continue;
    if (proof !== undefined && !searchFoldProofValid(proof)) throw Error("搜索折叠依赖无效");
    if (
      flow !== undefined &&
      (!/^[a-f0-9]{64}$/u.test(flow.key) ||
        !Number.isSafeInteger(flow.count) ||
        flow.count < 0 ||
        (flow.from !== undefined && (!Number.isSafeInteger(flow.from) || flow.from < 0)))
    )
      throw Error("搜索正文范围无效");
    const folded = Boolean(hit.segment?.folded),
      signature = JSON.stringify([folded, proof ?? null, flow ?? null]);
    let ownerVariants = variants.get(owner);
    if (!ownerVariants) variants.set(owner, (ownerVariants = new Map()));
    let variant = ownerVariants.get(signature);
    if (!variant) ownerVariants.set(signature, (variant = { folded, proof, flow, hits: [] }));
    variant.hits.push(hit.id);
  }
  const batches: Map<string, Variant>[] = [];
  for (const [owner, choices] of variants) {
    let at = 0;
    for (const variant of choices.values()) {
      (batches[at] ??= new Map()).set(owner, variant);
      at++;
    }
  }
  for (const batch of batches) {
    signal.throwIfAborted();
    const owners = new Map([...batch].map(([owner, variant]) => [owner, variant.folded])),
      proofs = new Map(
        [...batch].flatMap(([owner, variant]) => (variant.proof ? [[owner, variant.proof] as const] : [])),
      ),
      flows = new Map(
        [...batch].flatMap(([owner, variant]) => (variant.flow ? [[owner, variant.flow] as const] : [])),
      ),
      states = await readStates(owners, proofs, flows);
    signal.throwIfAborted();
    for (const [owner, variant] of batch) {
      const state = states.get(owner);
      if (state) for (const id of variant.hits) result.set(id, state);
    }
  }
  return result;
};
export interface DomSegment extends Segment {
  refs: Array<Text | null>;
  rawOffsets: ArrayLike<number>;
}
/** Only current native bindings need a retirement walk. The immutable corpus
 * can be much larger, so eviction must not scan every authored segment. */
class NativeSegmentMap extends Map<string, DomSegment> {
  readonly bound = new Set<string>();
  constructor(entries: Iterable<[string, DomSegment]> = []) {
    super();
    for (const [id, segment] of entries) this.set(id, segment);
  }
  set(id: string, segment: DomSegment): this {
    if (segment.refs.some(Boolean)) this.bound.add(id);
    else this.bound.delete(id);
    return super.set(id, segment);
  }
  delete(id: string): boolean {
    this.bound.delete(id);
    return super.delete(id);
  }
  clear(): void {
    this.bound.clear();
    super.clear();
  }
}
const visibilityDeclarations = (value: string): string =>
  (value.match(/(?:^|;)\s*(?:display|visibility|content-visibility)\s*:[^;]*/gi) ?? []).join(";");
function hidingClassChanged(beforeValue: string, afterValue: string, selectors: string[] | null): boolean {
  const before = new Set(beforeValue.split(/\s+/)),
    after = new Set(afterValue.split(/\s+/));
  return [...before, ...after].some(
    (name) =>
      name &&
      before.has(name) !== after.has(name) &&
      (selectors === null ||
        selectors.some((selector) =>
          new RegExp("\\." + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![\\w-])").test(selector),
        )),
  );
}
const pendingSearchWindow = (element: HTMLElement): boolean =>
  element.hasAttribute("data-search-window") &&
  (!element.hasAttribute("data-shard") || !element.childNodes.length);

export class DomCorpus {
  private logicalHitStates = new Map<string, LogicalOwnerState>();
  private logicalHitLifetime?: AbortController;
  segments: DomSegment[] = [];
  byId = new NativeSegmentMap();
  dirty = true;
  private revision = 0;
  private pending: Promise<boolean> | null = null;
  private normalized = new WeakMap<
    Text,
    {
      refs: Array<Text | null>;
      value: ReturnType<typeof normalizeSearchChunks>;
    }
  >();
  private owners = new WeakMap<Text, Text>();
  private observer: MutationObserver;
  private ancestorObserver: MutationObserver;
  private stopPresentation: () => void;
  private seed: HTMLScriptElement | null;
  private seedText: string | undefined;
  private seedFile: string | null = null;
  private seedDigest = "";
  private seedEncoding: string | undefined;
  private seedJob: Promise<void> | null = null;
  private seedLifetime = new AbortController();
  private states = new Map<string, { hidden: boolean; folded: boolean }>();
  private changedRoots = new Set<Element>();
  private textRoots = new Set<HTMLElement>();
  private retiredTextChanged = false;
  private replacements = new Map<string, Segment[]>();
  private windowProjections = new Map<string, { segments: Segment[] | undefined; mounted: boolean }>();
  private refreshWindowProjections(): boolean {
    const changed = new Set<string>();
    let textChanged = false;
    for (const root of this.article.querySelectorAll<HTMLElement>("[data-window-search-visibility]")) {
      for (const next of windowSearchProjections(root)) {
        const prior = this.windowProjections.get(next.owner);
        if (prior && prior.segments === next.segments && prior.mounted === next.mounted) continue;
        this.windowProjections.set(next.owner, next);
        // Mount/evict changes the live locator, not the immutable authored text.
        // Only a source-toggle projection change requires a Worker corpus update.
        textChanged ||= prior?.segments !== next.segments;
        if (next.segments) this.replacements.set(next.owner, next.segments);
        else this.replacements.delete(next.owner);
        changed.add(next.owner);
      }
    }
    if (!changed.size) return false;
    for (const [id, segment] of this.byId) if (segment.o && changed.has(segment.o)) this.byId.delete(id);
    for (const owner of changed)
      for (const segment of this.replacements.get(owner) ?? [])
        this.byId.set(segment.id, { ...segment, refs: [], rawOffsets: [] });
    return textChanged;
  }
  private visibilityRepairs = new Set<HTMLElement>();
  private ownerContexts = new Map<
    string,
    Pick<Segment, "slug" | "d" | "crumb" | "title" | "kind" | "source" | "role">
  >();
  private projectedVisibility = new WeakSet<HTMLElement>();
  private elements = new Map<string, HTMLElement>();
  private windowOwners = new Map<string, HTMLElement>();
  private unifiedHiddenOwners = new Set<string>();
  private elementsReady = false;
  private visibility: SearchVisibility;
  /** 启动期已结束。只从 false 翻到 true，永不翻回（见构造函数里的理由）。 */
  private booted = false;
  private bootWatch: MutationObserver | null = null;
  private projectionLifetime = new AbortController();
  constructor(
    private article: HTMLElement,
    onChange: () => void,
    useSeed = true,
  ) {
    this.visibility = new SearchVisibility(article);
    let readingReference: string | null | undefined;
    addEventListener(
      "airi:logical-state-committed",
      (event) => {
        const detail = (
          event as CustomEvent<{ generation?: string; reference?: unknown; searchChanged?: boolean }>
        ).detail;
        const root = logicalDocumentFromPage()?.manifest.root;
        if (!root || detail?.generation !== root) return;
        const next = detail.reference;
        if ((next !== null && typeof next !== "string") || next === readingReference) return;
        readingReference = next;
        // Camera, analytic and code-view scalar choices already changed their
        // native view. Their durable head advances no text or fold identity;
        // actual source projections still arrive through the text observer.
        if (detail.searchChanged === false) return;
        this.visibility.invalidate();
        this.dirty = true;
        this.revision++;
        onChange();
      },
      { signal: this.projectionLifetime.signal },
    );
    this.seed = useSeed ? document.querySelector<HTMLScriptElement>("#airi-page-search") : null;
    /* 巨页的种子被搬进了旁挂载荷（prepare-search-html.mjs 的 externalizeSearchSeed），
       标签只剩属性。取回在 prepareSource() 里做，不在这里 —— 构造发生在 boot 期，
       而这些页的种子本来就要到首次搜索才用得上。 */
    this.seedFile = this.seed?.dataset.seedFile ?? null;
    this.seedDigest = this.seed?.dataset.seedDigest ?? "";
    this.seedEncoding = this.seed?.dataset.seedEncoding;
    /* 「启动期已结束」只许翻一次，不能每次回调去读 is-booting：那个类在 failBoot
       （app.ts:403）里会被重新加上，读它等于让一次启动失败永久关掉丢弃判定，语料从此
       不再跟随正文变化。boot-ready 只在 finishBoot 里加、且此后不再摘。 */
    if (document.documentElement.classList.contains("boot-ready")) this.booted = true;
    else {
      const boot = new MutationObserver(() => {
        if (!document.documentElement.classList.contains("is-booting")) {
          this.booted = true;
          boot.disconnect();
        }
      });
      boot.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class"],
      });
      this.bootWatch = boot;
    }
    const onMutations = (changes: MutationRecord[]) => {
      for (const change of changes) {
        if (change.type === "characterData") {
          const owner = this.owners.get(change.target as Text);
          if (owner) this.normalized.delete(owner);
        }
      }
      const relevant = changes.filter((change) => {
        const el = change.target instanceof Element ? change.target : change.target.parentElement;
        // Monaco disposes child views before detaching its widget. Mutation
        // delivery then sees those targets without their ignored ancestors.
        // Detached targets cannot change this article; real removals still
        // arrive as childList records on their connected author-facing parent.
        if (!el || !this.article.contains(el)) return false;
        if (el.closest(`${SEARCH_IGNORED_SELECTOR},.search-fallback`)) return false;
        if (change.type === "childList" && el?.matches("[data-search-window]")) return false;
        // The compiler swaps exactly one decorative heading span for another;
        // both project to the same authored title. Arbitrary edits inside that
        // span still pass through the ordinary seed-invalidation path.
        if (
          change.type === "childList" &&
          el?.matches("[data-rich-heading]") &&
          change.addedNodes.length === 1 &&
          change.removedNodes.length === 1 &&
          [change.addedNodes[0], change.removedNodes[0]].every(
            (node) => node instanceof Element && node.matches("span.section-heading-main"),
          ) &&
          [change.addedNodes[0], change.removedNodes[0]].some(
            (node) => node instanceof Element && node.hasAttribute("data-rich-heading-placeholder"),
          )
        )
          return false;
        // Exact synchronous presentation records are filtered by the shared
        // observer; an async layout marker must never mask an author edit.
        if (change.type === "attributes" && change.oldValue === el?.getAttribute(change.attributeName!))
          return false;
        if (change.type === "characterData") return change.oldValue !== change.target.nodeValue;
        if (change.type === "childList") {
          const text = (nodes: NodeList) =>
            [...nodes]
              .filter((node) => !(node instanceof Element && node.matches(SEARCH_IGNORED_SELECTOR)))
              .map((node) => node.textContent ?? "")
              .join("")
              .trim();
          return text(change.addedNodes) !== text(change.removedNodes);
        }
        if (change.attributeName === "style") {
          return (
            visibilityDeclarations(change.oldValue ?? "") !==
            visibilityDeclarations(el?.getAttribute("style") ?? "")
          );
        }
        if (change.attributeName === "class") {
          return hidingClassChanged(
            change.oldValue ?? "",
            el?.getAttribute("class") ?? "",
            this.visibility.classSelectors,
          );
        }
        return ["hidden", "open", "data-search-ignore", "data-mode", "data-search-revealed"].includes(
          change.attributeName!,
        );
      });
      if (!relevant.length) return;
      if (relevant.some((r) => r.type === "childList")) this.elementsReady = false;
      const foldsOnly = relevant.every(
        (r) =>
          r.type === "attributes" &&
          (r.attributeName === "open" ||
            (r.attributeName === "hidden" && (r.target as Element).hasAttribute("data-search-folded"))),
      );
      this.visibility.invalidate(!foldsOnly);
      if (!foldsOnly) this.projectedVisibility = new WeakSet();
      // A CSS-only change may reveal text omitted by an earlier local repair.
      // Reproject those small owners, not the whole immutable document seed.
      if (!foldsOnly)
        for (const owner of this.visibilityRepairs) if (owner.isConnected) this.textRoots.add(owner);
      // Visibility and projection attributes do not replace the document text.
      // Reproject the affected logical owners and retain the immutable seed for
      // unloaded shards; a CSS toggle must not force a giant-page reload.
      for (const change of relevant) {
        if (foldsOnly && this.article.hasAttribute("data-logical-window")) break;
        if (change.type !== "attributes") continue;
        if (!["hidden", "style", "data-search-ignore"].includes(change.attributeName!)) continue;
        const element = change.target as Element;
        const owner = element.closest<HTMLElement>("[data-search-owner]");
        if (owner) this.textRoots.add(owner);
        else
          for (const child of element.querySelectorAll<HTMLElement>("[data-search-owner]"))
            this.textRoots.add(child);
      }
      const textChanges = relevant.filter((r) => r.type !== "attributes");
      // A moved/replaced owner can be reported on its unowned layout parent.
      // Reconcile those named owners too, including removals. Anonymous authored
      // text still invalidates the seed rather than silently keeping stale hits.
      const captureOwners = (node: Node): boolean => {
        if (node instanceof Element) {
          if (node.matches(SEARCH_IGNORED_SELECTOR)) return true;
          if (node.hasAttribute("data-search-owner")) {
            if (!node.id) return false;
            this.textRoots.add(node as HTMLElement);
            return true;
          }
          if (node.hasAttribute("data-search-window")) return true;
        }
        if (node.nodeType === Node.TEXT_NODE) return !node.textContent?.trim();
        return [...node.childNodes].every(captureOwners);
      };
      const localTextChanges =
        textChanges.length > 0 &&
        textChanges.every((r) => {
          const el = r.target instanceof Element ? r.target : r.target.parentElement;
          const owner = el?.closest<HTMLElement>("[data-search-owner]");
          if (owner && this.article.contains(owner)) {
            this.textRoots.add(owner);
            return true;
          }
          return r.type === "childList" && [...r.addedNodes, ...r.removedNodes].every(captureOwners);
        });
      /* 启动期不丢种子。
         boot 的各个初始化器会把服务端渲染的正文改写成阅读态：章节体裹进 details /
         .section-body、标题拆成 .section-heading-main、DSL 块把文本重排进 .tl-cell /
         .xt-row。实测 12 号文档启动期有 136 批这类变更、单批最多 722 条记录、一次就
         新增 2.7 万字符，而移除量恒为 0 —— 它们是「按已有正文生成表现层」，不是新增
         散文，种子（构建期从服务端 HTML 算出的语料）依旧准确描述可搜索的正文。
         这些变更全部落在启动期内：同一次实测里 boot-ready 之后的触发数为 0。所以判据
         就是启动本身，不是逐个块类名的名单 —— 名单式实现在这里必然漏项，漏掉的那一条
         会让整批变更（every 判据）判定为非局部，于是静默丢掉种子。
         代价从前是「退回现场投影」，看不出来；分片之后变成读者按下搜索时先补齐 557 个
         分片，实测首次搜索 5.0s 并显示「正在补齐正文…」。 */
      if (this.seed && this.booted && textChanges.length > 0 && !localTextChanges) this.seed = null;
      if (this.seed && !this.hasLogicalStates()) {
        for (const change of relevant) {
          const element = change.target as Element;
          // The Worker needs only changes to the snapshot's folded flag.
          // CSS visibility is checked against the live DOM when accepting hits.
          if (
            change.attributeName === "open" ||
            (change.attributeName === "hidden" && element.hasAttribute("data-search-folded"))
          )
            this.changedRoots.add(element);
        }
        // Fold/visibility state does not change text or invalidate DOM Ranges.
        // In particular, revealing one result must not erase every other hit.
      }
      this.dirty = true;
      this.revision++;
      onChange();
    };
    // Preferences on article ancestors are outside the text observer. Only
    // hiding selectors/declarations invalidate search; font/geometry variables
    // and decorative classes must not turn scrolling into corpus refreshes.
    this.ancestorObserver = new MutationObserver((records) => {
      const changed = records.some((record) => {
        const element = record.target as Element;
        if (record.attributeName === "class")
          return hidingClassChanged(
            record.oldValue ?? "",
            element.getAttribute("class") ?? "",
            this.visibility.classSelectors,
          );
        if (record.attributeName === "style")
          return (
            visibilityDeclarations(record.oldValue ?? "") !==
            visibilityDeclarations(element.getAttribute("style") ?? "")
          );
        return record.attributeName === "hidden" && record.oldValue !== element.getAttribute("hidden");
      });
      if (!changed) return;
      this.visibility.invalidate(true);
      this.projectedVisibility = new WeakSet();
      for (const owner of this.visibilityRepairs) if (owner.isConnected) this.textRoots.add(owner);
      this.dirty = true;
      this.revision++;
      onChange();
    });
    for (let ancestor = article.parentElement; ancestor; ancestor = ancestor.parentElement)
      this.ancestorObserver.observe(ancestor, {
        attributes: true,
        attributeOldValue: true,
        attributeFilter: ["class", "style", "hidden"],
      });
    this.observer = new MutationObserver(onMutations);
    this.stopPresentation = observeSearchPresentation(
      article,
      this.observer,
      onMutations,
      (geometryRoot?: Element) => {
        // A native editor viewport is a presentation copy; its internal
        // disposal cannot change authored visibility or searchable owners.
        if (geometryRoot?.closest(SEARCH_IGNORED_SELECTOR)) return;
        // The shared presentation proof preserves authored text and owners.
        // Real hiding attributes already pass through onMutations. Geometry
        // invalidates live locators, not the query or prepared semantic owners.
        if (geometryRoot) this.visibility.invalidate();
        this.elementsReady = false;
      },
      (roots: HTMLElement[]) => this.releaseBindings(roots),
    );
    this.observer.observe(article, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: [
        "hidden",
        "open",
        "class",
        "style",
        "data-search-ignore",
        "data-mode",
        "data-search-revealed",
      ],
    });
    // Search starts after deep-link/workspace restoration. Those folds may
    // already differ from the immutable seed before this observer existed.
    // Reconcile only expanded fold scopes; unloaded owners use their proxies.
    let expandedScope: HTMLElement | null = null;
    for (const root of this.hasLogicalStates()
      ? []
      : article.querySelectorAll<HTMLElement>("[data-search-folded]:not([hidden]),details[open]")) {
      // DOM order lets one outer scope account for nested folds once, rather
      // than repeatedly visiting the same owners at every expanded depth.
      if (expandedScope?.contains(root)) continue;
      this.changedRoots.add(root);
      expandedScope = root;
    }
    this.onResize = () => {
      if (!this.visibility.resize()) return;
      this.projectedVisibility = new WeakSet();
      for (const owner of this.visibilityRepairs) if (owner.isConnected) this.textRoots.add(owner);
      this.dirty = true;
      this.revision++;
      onChange();
    };
    addEventListener("resize", this.onResize, { passive: true });
    if (article.hasAttribute("data-logical-window"))
      article.parentElement?.addEventListener(
        "airi:content-evicted",
        (event) => {
          const scope = (event as CustomEvent).detail?.root as HTMLElement | undefined;
          if (!scope) return;
          this.releaseBindings([scope]);
        },
        { signal: this.projectionLifetime.signal },
      );
  }
  private hasLogicalStates(): boolean {
    return (
      this.article.hasAttribute("data-logical-window") ||
      logicalDocumentFromPage()?.manifest.nativeWindow === 1
    );
  }
  private projectOwnerSegments(root: HTMLElement, checkStyles = true): DomSegment[] {
    const bound = new Map<Text, DomSegment[]>();
    for (const id of this.byId.bound) {
      const segment = this.byId.get(id)!;
      if (segment.o !== root.id) continue;
      const first = segment.refs.find((node): node is Text => !!node);
      if (first) bound.set(first, [...(bound.get(first) ?? []), segment]);
    }
    return [...projectSearch(root, this.adapter(checkStyles, root))]
      .filter((segment: any) => {
        if (!segment) return false;
        // Replacing an owner must not duplicate independently indexed children.
        const owner = segment.refs.find(Boolean)?.parentElement?.closest("[data-search-owner]");
        return !owner || owner === root;
      })
      .map((s: any) => {
        const first = s.refs.find(Boolean);
        let node = first;
        const a: number[] = [];
        while (node && node !== root) {
          a.unshift([...node.parentNode.childNodes].indexOf(node));
          node = node.parentNode;
        }
        // Revealing the same native text changes visibility, not occurrence
        // identity. Keep its authored ID only for this exact text binding.
        const prior = bound.get(first)?.filter((segment) => segment.txt === s.txt);
        return {
          ...s,
          ...searchMetadata(first, (node: Node, name: string) =>
            node instanceof Element ? node.getAttribute(name) : null,
          ),
          ...this.ownerContexts.get(root.id),
          id: prior?.length === 1 ? prior[0].id : `${root.id}:${s.id}`,
          o: root.id,
          a,
        } as DomSegment;
      });
  }
  private releaseBindings(roots: HTMLElement[]): void {
    const retired = new Set<Node>(roots),
      belongs = (node: Node | null): boolean => {
        for (let parent = node; parent && parent !== this.article; parent = parent.parentNode)
          if (retired.has(parent)) return true;
        return false;
      };
    // A real edit pending before retirement must still reach the Worker. Keep
    // its semantic replacement while the native owner is available; then drop
    // its Text bindings along with the rest of this projection.
    if (this.seed)
      for (const root of this.textRoots)
        if (belongs(root) && root.isConnected && !root.hasAttribute("data-search-window")) {
          const segments = this.projectOwnerSegments(root);
          for (const [id, segment] of this.byId) if (segment.o === root.id) this.byId.delete(id);
          for (const segment of segments) this.byId.set(segment.id, segment);
          this.replacements.set(
            root.id,
            segments.map(({ refs, rawOffsets, ...segment }) => segment),
          );
          this.retiredTextChanged = true;
        }
    for (const root of roots)
      for (const owner of [root, ...root.querySelectorAll<HTMLElement>("[id]")]) {
        const id = owner.id;
        if (id && this.elements.get(id) === owner) this.elements.delete(id);
        if (id && this.windowOwners.get(id) === owner) this.windowOwners.delete(id);
        if (id) this.ownerContexts.delete(id);
      }
    for (const pending of [this.visibilityRepairs, this.textRoots, this.changedRoots])
      for (const root of pending) if (belongs(root)) pending.delete(root as HTMLElement);
    for (const id of this.byId.bound) {
      const segment = this.byId.get(id)!;
      if (segment.refs.some(belongs)) this.byId.set(id, { ...segment, refs: [], rawOffsets: [] });
    }
    this.visibility.invalidate();
    this.elementsReady = false;
  }
  /** 种子在页外且尚未取回：调用方应当先 await prepareSource() 再读 source()。 */
  pendingSource(): boolean {
    return (
      !!this.seed &&
      (!!this.seedFile || this.seedEncoding === "inline-gzip-base64") &&
      this.seedText === undefined
    );
  }
  /**
   * 取回外置的种子载荷。必须在读 source() 之前 await 一次。
   *
   * 中等投影可在空闲时预热，巨页由搜索操作触发读取。失败后保留种子标签和
   * seedFile，下一次搜索可用同一摘要重试。屏外正文仍可按视口回收。
   *
   * 幂等且可并发：idle 期的预取与首次搜索会同时调它，共用同一个 seedJob。载荷的
   * 取回由 payloads.ts 按协议分流，本地打开产物（`file:`）同样取得到。
   */
  async prepareSource(): Promise<void> {
    if (
      !this.seed ||
      (!this.seedFile && this.seedEncoding !== "inline-gzip-base64") ||
      this.seedText !== undefined
    )
      return;
    return (this.seedJob ??= (async () => {
      try {
        if (this.seedEncoding === "inline-gzip-base64") {
          this.seedText = await readInlineContent(this.seed!, this.seedLifetime.signal);
          return;
        }
        const url = new URL(this.seedFile!, location.href).href;
        const signal = this.seedLifetime.signal;
        const packed = await loadPayload(url, this.seedDigest, signal);
        const inflate = async (bytes: Uint8Array): Promise<Uint8Array> => {
          signal.throwIfAborted();
          if (typeof DecompressionStream !== "undefined") {
            const stream = new Blob([bytes as BlobPart])
              .stream()
              .pipeThrough(new DecompressionStream("gzip"));
            return new Uint8Array(await new Response(stream).arrayBuffer());
          }
          try {
            return await new Promise<Uint8Array>((resolve, reject) => {
              const abort = () => {
                terminate();
                reject(signal.reason);
              };
              const terminate = gunzip(bytes, (error, raw) => {
                signal.removeEventListener("abort", abort);
                if (error) reject(error);
                else resolve(raw);
              });
              signal.addEventListener("abort", abort, { once: true });
            });
          } catch {
            signal.throwIfAborted();
            // Preserve old browsers/CSP fallback. Framed seeds yield between
            // bounded chunks even without streams or blob workers.
            await yieldReaderTask();
            return gunzipSync(bytes);
          }
        };
        if (this.seedEncoding === SEARCH_SEED_TREE_ENCODING || isSeedCompositionEncoding(this.seedEncoding)) {
          const header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await inflate(packed)));
          if (isSeedCompositionEncoding(this.seedEncoding)) checkSeedComposition(header, this.seedEncoding);
          else checkSeedTree(header);
          // The Worker loads independent current blocks through the existing
          // HTTP/file resource provider. The main thread never parses the full
          // corpus or transports a giant JSON string for this format.
          const marker = this.seed!.ownerDocument.getElementById("airi-payload-directory"),
            payloads = marker ? JSON.parse(marker.textContent ?? "") : null;
          this.seedText = JSON.stringify({
            encoding: this.seedEncoding,
            url,
            digest: this.seedDigest,
            // The worker shares the page's existing physical directory, not
            // a second inventory of every logical search member.
            ...(payloads?.index
              ? {
                  payloadDirectory: { version: 1, index: payloads.index, direct: payloads.direct },
                  payloadBase: marker!.dataset.compilerBase ?? this.seed!.ownerDocument.baseURI,
                }
              : {}),
          });
          return;
        }
        let raw: Uint8Array;
        if (this.seedEncoding === SEED_FRAME_ENCODING)
          raw = await decodeSeedFrameAsync(packed, inflate, signal);
        else if (this.seedEncoding === undefined) raw = await inflate(packed);
        else throw Error(`incompatible search seed encoding: ${this.seedEncoding}`);
        signal.throwIfAborted();
        this.seedText = new TextDecoder().decode(raw);
      } catch (error) {
        /* 取不回来（超时/校验失败/网关抖动）不是「种子失效」：discardSource 会把
           source() 变成 undefined，调用方随后只能落进补齐整篇正文的分支，而巨页上
           那一步是不可逆的（见 contentShardsPinnable）。种子标签与 seedFile 都还在，
           把这一次任务放掉即可 —— pendingSource() 仍为真，下一次搜索会重试。 */
        this.seedJob = null;
        throw error;
      }
    })());
  }
  async refresh(): Promise<boolean> {
    return (this.pending ??= this.collect().finally(() => {
      this.pending = null;
    }));
  }
  get semanticVersion(): number {
    return this.revision;
  }
  private async collect(): Promise<boolean> {
    if (!this.elementsReady) {
      this.elements.clear();
      this.windowOwners.clear();
      this.unifiedHiddenOwners.clear();
      let started = performance.now();
      const logicalOwners = logicalDocumentFromPage()?.manifest.nativeWindow === 1;
      for (const owner of this.article.querySelectorAll<HTMLElement>("[id]")) {
        if (!this.elements.has(owner.id)) this.elements.set(owner.id, owner);
        if (!logicalOwners && owner.hasAttribute("data-search-window"))
          for (const id of shardOwnerIds(owner)) {
            this.elements.set(id, owner);
            this.windowOwners.set(id, owner);
          }
        if (owner.dataset.windowUnifiedHidden)
          for (const id of JSON.parse(owner.dataset.windowUnifiedHidden)) this.unifiedHiddenOwners.add(id);
        if (performance.now() - started > PUBLIC_CONFIG.reader.search.domSliceMs) {
          await yieldReaderTask();
          started = performance.now();
        }
      }
      this.elementsReady = true;
    }
    const windowChanged = this.seed ? this.refreshWindowProjections() : false;
    if (this.seed) {
      for (const owner of await this.visibility.prepareProjection()) {
        if (this.projectedVisibility.has(owner)) continue;
        this.projectedVisibility.add(owner);
        this.visibilityRepairs.add(owner);
        this.textRoots.add(owner);
      }
      await this.visibility.prepareOwners([...this.textRoots]);
    } else await this.visibility.prepare();
    if (this.seed) {
      let textChanged = windowChanged || this.retiredTextChanged;
      this.retiredTextChanged = false;
      for (const pendingRoot of this.textRoots) {
        const root = pendingRoot.isConnected ? pendingRoot : this.owner(pendingRoot.id);
        if (
          root?.hasAttribute("data-search-window") ||
          (root?.hasAttribute("data-dsl-detail-resource") && !root.firstChild)
        )
          continue;
        if (!root) {
          // Releasing a projection never removes its immutable authored text.
          if (this.hasLogicalStates()) continue;
          // One removed owner cannot invalidate the other, still-unloaded shards.
          this.replacements.set(pendingRoot.id, []);
          for (const [id, segment] of this.byId) if (segment.o === pendingRoot.id) this.byId.delete(id);
          textChanged = true;
          continue;
        }
        const segments = this.projectOwnerSegments(root);
        for (const [id, s] of this.byId) if (s.o === root.id) this.byId.delete(id);
        for (const s of segments) this.byId.set(s.id, s);
        this.replacements.set(
          root.id,
          segments.map(({ refs, rawOffsets, ...s }) => s),
        );
        textChanged = true;
      }
      this.textRoots.clear();
      let started = performance.now();
      for (const root of this.hasLogicalStates() ? [] : this.changedRoots) {
        for (const owner of [root, ...root.querySelectorAll<HTMLElement>("[id]")]) {
          const state = {
            hidden: false,
            folded: this.visibility.exact(owner as HTMLElement).folded,
          };
          // The placeholder tells us whether the outer section is visible.
          // Only mounted owners know about changes to their own disclosures.
          // Keep the seed's per-occurrence fold for unloaded text. accept()
          // checks the outer section against the live placeholder separately.
          if (owner.id && !owner.hasAttribute("data-search-window")) this.states.set(owner.id, state);
          if (performance.now() - started > PUBLIC_CONFIG.reader.search.domSliceMs) {
            await yieldReaderTask();
            started = performance.now();
          }
        }
      }
      this.changedRoots.clear();
      this.dirty = false;
      return textChanged;
    }
    if (!this.dirty) return false;
    const revision = this.revision;
    const adapter = this.adapter();
    const segments: DomSegment[] = [];
    let start = performance.now();
    for (const segment of projectSearch(this.article, adapter)) {
      if (segment) {
        const first = segment.refs.find(Boolean);
        segments.push({
          ...segment,
          ...searchMetadata(first?.parentElement, (node: Element, name: string) =>
            node instanceof Element ? node.getAttribute(name) : null,
          ),
        } as DomSegment);
      }
      if (performance.now() - start >= PUBLIC_CONFIG.reader.search.domSliceMs) {
        await yieldReaderTask();
        start = performance.now();
      }
      if (revision !== this.revision) return this.collect();
    }
    this.segments = segments;
    this.byId = new NativeSegmentMap(segments.map((s) => [s.id, s]));
    this.dirty = false;
    return true;
  }
  private adapter(checkStyles = true, root?: Element) {
    return {
      normalize: (chunks: Array<{ text: string; breakBefore?: boolean }>, refs: Array<Text | null>) => {
        const first = refs.find((ref): ref is Text => !!ref);
        const cached = first ? this.normalized.get(first) : null;
        if (cached && cached.refs.length === refs.length && cached.refs.every((ref, i) => ref === refs[i]))
          return cached.value;
        const value = normalizeSearchChunks(chunks);
        if (first) {
          this.normalized.set(first, { refs: [...refs], value });
          refs.forEach((ref) => {
            if (ref) this.owners.set(ref, first);
          });
        }
        return value;
      },
      text: (node: Node) => (node.nodeType === Node.TEXT_NODE ? node.nodeValue : null),
      tag: (node: Node) => (node instanceof Element ? node.localName : ""),
      attr: (node: Node, name: string) => (node instanceof Element ? node.getAttribute(name) : null),
      children: (node: Node) => node.childNodes,
      heading: (node: Element) =>
        searchHeadingText(node, {
          text: (n: Node) => (n.nodeType === Node.TEXT_NODE ? n.nodeValue : null),
          tag: (n: Node) => (n instanceof Element ? n.localName : ""),
          attr: (n: Node, name: string) => (n instanceof Element ? n.getAttribute(name) : null),
          children: (n: Node) => n.childNodes,
        }),
      visibility: (el: Element) => {
        if (!checkStyles) return undefined;
        return (el === root ? this.visibility.projectionRootStyle(el) : this.visibility.projectionStyle(el))
          ?.visibility;
      },
      excluded: (el: Element, collapsible: boolean) => {
        if (!checkStyles) return false;
        const style =
          el === root ? this.visibility.projectionRootStyle(el) : this.visibility.projectionStyle(el);
        return (!collapsible && style?.display === "none") || style?.contentVisibility === "hidden";
      },
    };
  }
  source(): string | undefined {
    if (!this.seed) return undefined;
    /* 外置的种子必须先 await prepareSource()。此处不能退回读 textContent —— 那个
       标签是空的，会得到空串（假值），调用方会当成「种子已丢弃」而去补齐整篇正文，
       白付一次全量物化。还没取回来（含上一次失败）时返回 undefined，调用方要问的是
       pendingSource()，它才区分「这次没到手」与「这份语料已经作废」。 */
    const text =
      this.seedFile || this.seedEncoding === "inline-gzip-base64"
        ? this.seedText
        : (this.seedText ??= this.seed.textContent ?? "");
    return text === undefined ? undefined : projectPageSearchSeed(this.seed, text);
  }
  updates() {
    return this.seed ? [...this.replacements].map(([owner, segments]) => ({ owner, segments })) : undefined;
  }
  hasPendingTextChanges() {
    return this.textRoots.size > 0;
  }
  discardSource() {
    this.seed = null;
    this.seedText = undefined;
    this.dirty = true;
    this.textRoots.clear();
    this.replacements.clear();
  }
  ownerStates() {
    if (this.hasLogicalStates()) return [];
    return [...this.states];
  }
  engineOptions(options: SearchOptions): SearchOptions {
    // Paged logical state filters candidates after lookup. A compiled fold
    // default cannot hide a logical owner that the reader opened offscreen.
    return this.article.hasAttribute("data-logical-window") ||
      logicalDocumentFromPage()?.manifest.nativeWindow === 1
      ? { ...options, includeFolded: true }
      : { ...options };
  }
  /** Missing DOM is not missing text: await only this immutable shard. Review
   * windows materialize synchronously; network/file shards register their job. */
  prepareOwner(
    id: string,
    signal?: AbortSignal,
    beforePlacement?: () => void,
    placement?: ReadingTargetOptions,
  ): Promise<void> | null {
    signal?.throwIfAborted();
    const owner = this.owner(id);
    const prepareActual = async (node: HTMLElement) => {
      await materializeDetailSearch(node, signal);
      await this.visibility.prepareOwners([node], signal);
    };
    if (owner?.hasAttribute("data-rich-heading") && owner.dataset.richHeadingReady !== "1") {
      const jobs: Promise<void>[] = [];
      owner.dispatchEvent(
        new CustomEvent("airi:materialize", {
          detail: {
            pin: true,
            signal,
            waitUntil: (job: Promise<void>) => jobs.push(job),
          },
        }),
      );
      return Promise.all(jobs).then(() => {
        signal?.throwIfAborted();
        if (owner.dataset.richHeadingReady !== "1") throw Error("目标标题尚不可用；请检查文档资源后重试");
      });
    }
    if (!owner || owner.id !== id) {
      return materializeReadingTarget(id, signal, beforePlacement, placement).then((actual) => {
        if (!actual) {
          if (!this.article.hasAttribute("data-logical-window")) return;
          throw Error("目标逻辑正文尚不可用；请检查文档资源后重试");
        }
        return prepareActual(actual);
      });
    }
    // Large code owners survive while their authored lines are split into
    // child shards. Their presence alone does not mean the locator is ready.
    const windows = pendingSearchWindow(owner)
      ? [owner]
      : [...owner.querySelectorAll<HTMLElement>("[data-search-window]")].filter(pendingSearchWindow);
    if (!windows.length)
      return (!owner.firstChild && owner.hasAttribute("data-dsl-detail-resource")) ||
        !this.visibility.isPrepared(owner)
        ? prepareActual(owner)
        : null;
    const jobs: Promise<void>[] = [];
    for (const window of windows)
      window.dispatchEvent(
        new CustomEvent("airi:materialize", {
          detail: {
            pin: true,
            signal,
            waitUntil: (job: Promise<void>) => jobs.push(job),
          },
        }),
      );
    return Promise.all(jobs).then(() => {
      signal?.throwIfAborted();
      const actual = this.owner(id);
      if (
        !actual ||
        pendingSearchWindow(actual) ||
        windows.some((window) => window.isConnected && pendingSearchWindow(window))
      )
        throw Error("目标正文分片尚不可用；请检查文档资源后重试");
      return prepareActual(actual);
    });
  }
  cancelHitPreparation(): void {
    this.logicalHitLifetime?.abort();
    this.logicalHitLifetime = undefined;
  }
  async prepareHits(
    hits: SearchHit[],
    options: SearchOptions,
    prepare?: Awaited<ReturnType<DomCorpus["openHitPreparation"]>>,
  ): Promise<void> {
    if (!this.seed) return;
    if (
      this.article.hasAttribute("data-logical-window") ||
      logicalDocumentFromPage()?.manifest.nativeWindow === 1
    ) {
      if (!prepare) {
        this.cancelHitPreparation();
        const lifetime = new AbortController();
        this.logicalHitLifetime = lifetime;
        prepare = await this.openHitPreparation(options, lifetime.signal);
      }
      const accepted = await prepare(hits);
      this.byId.clear();
      this.ownerContexts.clear();
      this.logicalHitStates = accepted.states;
      return;
    }
    await this.visibility.prepareOwners(
      hits.flatMap((hit) => {
        const owner = hit.segment?.o && this.owner(hit.segment.o);
        return owner ? [owner] : [];
      }),
    );
  }
  /** A result scan owns one immutable state snapshot. Each accepted page can
   * release its owner-state map before reading the next result payload. */
  async openHitPreparation(options: SearchOptions, signal: AbortSignal) {
    const captured = { ...options },
      native =
        this.article.hasAttribute("data-logical-window") ||
        logicalDocumentFromPage()?.manifest.nativeWindow === 1;
    const root = logicalDocumentFromPage()?.manifest.root;
    const readStates = native
      ? await openLogicalReadingStates(
          signal,
          root
            ? {
                root,
                owns: (id) => !this.replacements.has(id),
                projected: (id) => this.replacements.has(id),
                includeFolded: captured.includeFolded,
              }
            : undefined,
        )
      : undefined;
    return async (hits: SearchHitMetadata[]) => {
      signal.throwIfAborted();
      await this.visibility.prepareOwners(
        hits.flatMap((hit) => {
          const owner = hit.segment?.o && this.owner(hit.segment.o);
          return owner ? [owner] : [];
        }),
        signal,
      );
      signal.throwIfAborted();
      const states = new Map<string, LogicalOwnerState>(),
        unloaded: SearchHitMetadata[] = [],
        projections = new Map<HTMLElement, DomSegment[]>();
      const project = (segment: Segment, owner: HTMLElement) => {
        const checkStyles = this.visibility.hasHiddenDescendant(owner);
        let projection = projections.get(owner);
        if (!projection) projections.set(owner, (projection = this.projectOwnerSegments(owner, checkStyles)));
        return this.projectSegment({ ...segment, refs: [], rawOffsets: [] }, owner, checkStyles, projection);
      };
      for (const hit of hits) {
        const segment = hit.segment,
          owner = segment?.o && this.owner(segment.o),
          local = this.byId.get(hit.id);
        // The actual text occurrence already carries its full live ancestry.
        // A window proxy or an ancestor shell is not evidence that this hit
        // is mounted: require its connected text, not just the owner's ID.
        const mounted =
          owner &&
          owner.id === segment?.o &&
          !owner.hasAttribute("data-search-window") &&
          this.visibility.isPrepared(owner)
            ? !this.visibility.hasHiddenDescendant(owner) &&
              local?.refs.length &&
              local.refs.every((ref) => ref?.isConnected && owner.contains(ref)) &&
              (!(segment && "txt" in segment) || local.txt === segment.txt)
              ? local
              : segment && "txt" in segment && typeof segment.txt === "string"
                ? project(segment as Segment, owner)
                : null
            : null;
        const text = mounted?.refs.find((ref) => ref?.isConnected && owner && owner.contains(ref));
        if (text?.parentElement && text.parentElement.closest("[data-search-owner]") === owner)
          states.set(hit.id, this.visibility.get(text.parentElement, segment!.folded));
        else unloaded.push(hit);
      }
      for (const [id, state] of await hitStatesFor(unloaded, readStates, signal)) states.set(id, state);
      signal.throwIfAborted();
      return {
        states,
        unloaded: (hit: SearchHitMetadata) => this.acceptUnloaded(hit, captured, states),
        full: (hit: SearchHit) => this.accept(hit, captured, states),
      };
    };
  }
  pruneHitLocators() {
    if (
      !this.article.hasAttribute("data-logical-window") &&
      logicalDocumentFromPage()?.manifest.nativeWindow !== 1
    )
      return;
    this.logicalHitStates.clear();
    for (const [id, segment] of this.byId) if (segment.o && !this.owner(segment.o)) this.byId.delete(id);
    for (const id of this.ownerContexts.keys()) if (!this.owner(id)) this.ownerContexts.delete(id);
  }
  hasPaintGeometry(owner: HTMLElement): boolean {
    return this.visibility.hasPaintGeometry(owner);
  }
  liveSearchOwners(): NodeListOf<HTMLElement> {
    return this.article.querySelectorAll<HTMLElement>("[data-search-owner][id]");
  }
  async preparePaintOwners(owners: Iterable<string>): Promise<void> {
    await this.visibility.prepareOwners(
      Array.from(owners, (id) => this.owner(id)).filter((owner): owner is HTMLElement => !!owner),
    );
  }
  owner(id: string) {
    const cached = this.elements.get(id);
    if (cached?.isConnected && cached.id === id) return cached;
    const live = document.getElementById(id);
    if (live instanceof HTMLElement && this.article.contains(live)) {
      this.elements.set(id, live);
      return live;
    }
    return cached?.isConnected
      ? cached
      : this.windowOwners.get(id)?.isConnected
        ? this.windowOwners.get(id)
        : undefined;
  }
  private acceptUnloaded(
    hit: SearchHitMetadata,
    options: SearchOptions,
    states = this.logicalHitStates,
  ): boolean | undefined {
    const segment = hit.segment;
    if (!segment?.o) return true;
    const owner = this.owner(segment.o);
    const logical = states.get(hit.id);
    if (logical && (logical.hidden || (logical.folded && !options.includeFolded))) return false;
    if (logical && owner?.id !== segment.o) return true;
    if (owner && this.article.contains(owner)) return;
    const state = states.get(hit.id);
    return Boolean(state && !state.hidden && (!state.folded || options.includeFolded));
  }
  accept(hit: SearchHit, options: SearchOptions, states = this.logicalHitStates): boolean {
    const unloaded = this.acceptUnloaded(hit, options, states);
    if (unloaded !== undefined) return unloaded;
    const segment = hit.segment as Segment & { o: string },
      owner = this.owner(segment.o)!;
    if (owner.hasAttribute("data-search-window") && windowOwnerHidden(owner, segment.o)) return false;
    // A shard can materialize while an asynchronous visibility scan yields.
    // Retry the sparse candidate scan before publishing results for new nodes.
    if (!this.visibility.isPrepared(owner)) {
      this.dirty = true;
      return false;
    }
    this.ownerContexts.set(segment.o, {
      slug: segment.slug,
      d: segment.d,
      crumb: segment.crumb,
      title: segment.title,
      kind: segment.kind,
      source: segment.source,
      role: segment.role,
    });
    let local = this.byId.get(hit.id);
    if (local)
      Object.assign(local, {
        slug: segment.slug,
        d: segment.d,
        crumb: segment.crumb,
        title: segment.title,
        kind: segment.kind,
        source: segment.source,
        role: segment.role,
      });
    if (owner.closest('[data-review-diff][data-mode="unified"]:not([data-source-only])')) {
      if (owner.closest(".rd-equal .rd-before")) return false;
      if (this.unifiedHiddenOwners.has(segment.o)) return false;
    }
    // A hidden owner can contain a visible override. Resolve an alternate
    // projection's first live text before filtering on the owner's own style.
    if (
      !owner.hasAttribute("data-search-window") &&
      this.replacements.has(segment.o) &&
      (!local?.refs.length || local.refs.some((ref) => ref && !ref.isConnected))
    ) {
      local = this.materialize({ ...segment, refs: [], rawOffsets: [] }, true) ?? undefined;
      if (!local) {
        this.visibilityRepairs.add(owner);
        this.textRoots.add(owner);
        this.dirty = true;
        return false;
      }
    }
    const visibleRef = this.replacements.has(segment.o) && local?.refs.find(Boolean)?.parentElement;
    const state = this.visibility.get(
      visibleRef && visibleRef.isConnected ? visibleRef : owner,
      segment.folded,
    );
    if (state.hidden || (state.folded && !options.includeFolded)) return false;
    // A proxy may retain sparse-style history from its evicted children. That
    // is not evidence about an unloaded owner's text; its compiled projection
    // is authoritative until only that owner's shard is materialized.
    if (
      !owner.hasAttribute("data-search-window") &&
      this.visibility.hasHiddenDescendant(owner) &&
      !this.byId.get(hit.id)?.refs.length
    ) {
      const actual = this.materialize({ ...segment, refs: [], rawOffsets: [] }, true);
      if (!actual) {
        // A partially hidden inline label changes this owner's projection, not
        // every document block. Keep the seed and send a local replacement on
        // the next query. Genuine non-local edits still use the strict fallback.
        this.visibilityRepairs.add(owner);
        this.textRoots.add(owner);
        this.dirty = true;
        return false;
      }
    }
    if (!this.byId.has(hit.id)) this.byId.set(hit.id, { ...segment, refs: [], rawOffsets: [] });
    return true;
  }
  private materialize(segment: DomSegment, checkStyles = false): DomSegment | null {
    let owner = this.owner(segment.o!);
    if (!owner || !this.article.contains(owner)) return null;
    if (owner.hasAttribute("data-rich-heading") && owner.dataset.richHeadingReady !== "1") {
      owner.dispatchEvent(new CustomEvent("airi:materialize", { detail: { pin: true } }));
      if (owner.dataset.richHeadingReady !== "1") return null;
    }
    if (owner.hasAttribute("data-search-window")) {
      owner.dispatchEvent(new CustomEvent("airi:materialize", { detail: { pin: true } }));
      owner = this.owner(segment.o!);
      if (!owner || owner.hasAttribute("data-search-window")) return null;
    }
    if (checkStyles && !this.visibility.isPrepared(owner)) return null;
    const result = this.projectSegment(segment, owner, checkStyles);
    if (result) this.byId.set(segment.id, result);
    return result;
  }
  private projectSegment(
    segment: DomSegment,
    owner: HTMLElement,
    checkStyles: boolean,
    projection?: DomSegment[],
  ): DomSegment | null {
    let first: Node | undefined = owner;
    for (const index of segment.a ?? []) first = first?.childNodes[index];
    const candidates = (projection ?? [...projectSearch(owner, this.adapter(checkStyles, owner))]).filter(
      (candidate): candidate is NonNullable<typeof candidate> => candidate?.txt === segment.txt,
    );
    const found =
      candidates.find((candidate) => candidate.refs.find(Boolean) === first) ??
      (candidates.length === 1 ? candidates[0] : null);
    if (!found) return null;
    return {
      ...segment,
      refs: found.refs,
      rawOffsets: found.rawOffsets,
    };
  }
  payload(): Segment[] {
    return this.segments.map(({ id, txt, folded, kind, source, role, slug, d, crumb, title }) => ({
      id,
      txt,
      folded,
      kind,
      source,
      role,
      slug,
      d,
      crumb,
      title,
    }));
  }
  /** A frozen hit can be resolved in the reader's private destination without
   * publishing native bindings into this live corpus before commit. */
  rangeInOwner(hit: SearchHit, offsets: [number, number], owner: Element): Range | null {
    const segment = hit.segment;
    if (!segment || !(owner instanceof HTMLElement) || owner.id !== segment.o) return null;
    const projected = this.projectSegment({ ...segment, refs: [], rawOffsets: [] }, owner, false);
    return projected ? this.segmentRange(projected, offsets) : null;
  }
  range(id: string, offsets: [number, number]): Range | null {
    let segment = this.byId.get(id);
    // A pending corpus update can follow successful owner preparation. Verify
    // this hit against its current text without discarding the corpus update.
    if (
      segment?.o &&
      ([...this.textRoots].some((root) => root.id === segment!.o) ||
        !segment.refs.length ||
        segment.refs.some((node) => node && !node.isConnected))
    )
      segment = this.materialize(segment, this.replacements.has(segment.o)) ?? undefined;
    return segment ? this.segmentRange(segment, offsets) : null;
  }
  private segmentRange(segment: DomSegment, [start, end]: [number, number]): Range | null {
    if (start < 0 || end > segment.txt.length || start >= end) return null;
    const lo = segment.rawOffsets[start],
      hi = segment.rawOffsets[end - 1] + 1;
    let at = 0,
      first: Text | null = null,
      firstOffset = 0;
    for (const node of segment.refs) {
      if (!node) continue;
      if (!node.isConnected) return null;
      const length = node.length;
      if (!first && lo < at + length) {
        first = node;
        firstOffset = lo - at;
      }
      if (first && hi <= at + length) {
        const range = document.createRange();
        range.setStart(first, firstOffset);
        range.setEnd(node, hi - at);
        if (range.toString().replace(/\s+/gu, " ").trim() !== segment.txt.slice(start, end).trim()) {
          // Range.toString includes CSS-hidden text between two visible nodes.
          // Verify the projected characters AND every omitted live text node;
          // never accept an unobserved visible insertion as a hidden gap.
          const selected = new Set<Text>();
          const chunks: Array<{ text: string; breakBefore?: boolean }> = [];
          let offset = 0;
          for (const ref of segment.refs) {
            if (offset >= hi) break;
            if (!ref) {
              if (selected.size) chunks.push({ text: "", breakBefore: true });
              continue;
            }
            if (offset + ref.length > lo) {
              selected.add(ref);
              chunks.push({
                text: ref.data.slice(Math.max(0, lo - offset), Math.min(ref.length, hi - offset)),
              });
            }
            offset += ref.length;
          }
          if (normalizeSearchChunks(chunks).text !== segment.txt.slice(start, end).trim()) return null;
          const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
          walker.currentNode = first;
          let current: Node | null = first;
          while (current && current !== node) {
            if (!selected.has(current as Text) && current.textContent) {
              const parent = current.parentElement;
              if (
                !parent ||
                (!parent.closest(SEARCH_IGNORED_SELECTOR) && !this.visibility.get(parent, false).hidden)
              )
                return null;
            }
            current = walker.nextNode();
          }
          if (current !== node) return null;
        }
        return range;
      }
      at += length;
    }
    return null;
  }
  private onResize: () => void;
  dispose() {
    this.projectionLifetime.abort();
    this.cancelHitPreparation();
    this.logicalHitStates.clear();
    this.seedLifetime.abort();
    this.stopPresentation();
    this.observer.disconnect();
    this.ancestorObserver.disconnect();
    this.bootWatch?.disconnect();
    this.bootWatch = null;
    removeEventListener("resize", this.onResize);
  }
}

/** Only visible matches plus the active range are materialized. Neither path
 * splits reader text nodes or changes line wrapping / text selection. */
export class SearchHighlights {
  private hits: SearchHit[] = [];
  private paged: { reader: PageMatchReader; options: SearchOptions; kinds: string[] } | null = null;
  private pagedOwnersDirty = false;
  private paintLifetime?: AbortController;
  private visible = new Set<string>();
  private observer: IntersectionObserver | null = null;
  private observed = new Map<Element, { ids: string[]; visible: boolean; known: boolean }>();
  private active: Range | null = null;
  private viewport: ReturnType<typeof createViewportIndex> | null = null;
  private viewportGroups = new Map<HTMLElement, Element[]>();
  private viewportHeads: HTMLElement[] = [];
  private floatingGroups = new Map<HTMLElement, Element[]>();
  private viewportDirty = false;
  private unindexed = new Set<Element>();
  private subscribed = new Set<Element>();
  private frame = 0;
  private paintRevision = 0;
  private query: { revision: number; text: string } | null = null;
  private pendingIntersections = new Set<Element>();
  private disposed = false;
  private fallback = document.createElement("div");
  private native: { all: any; current: any } | null = null;
  constructor(private corpus: DomCorpus) {
    if (!performance.getEntriesByName("airi-search:paint-protocol").length)
      performance.mark("airi-search:paint-protocol");
    this.fallback.className = "search-fallback";
    this.fallback.setAttribute("aria-hidden", "true");
    document.body.append(this.fallback);
    const registry = (CSS as any).highlights,
      Highlight = (window as any).Highlight;
    if (registry && Highlight) {
      this.native = { all: new Highlight(), current: new Highlight() };
      registry.set("airi-search", this.native.all);
      registry.set("airi-search-current", this.native.current);
    }
    addEventListener("scroll", this.schedule, { passive: true, capture: true });
    addEventListener("resize", this.layoutChanged, { passive: true });
    addEventListener("airi:reader-layout", this.layoutChanged);
    for (const type of [
      "airi:section-visibility",
      "airi:context-visibility",
      "airi:dsl-source-visibility-changed",
      "airi:content-materialized",
      "airi:rich-heading-mounted",
      "airi:content-evicting",
      "airi:content-evicted",
      "airi:reader-navigation",
      "airi:reader-surface",
    ])
      addEventListener(type, this.layoutChanged, true);
  }
  set(
    hits: SearchHit[],
    query?: { revision: number; text: string },
    paged?: { root: PageMatchRoot; options: SearchOptions; kinds: string[] },
  ) {
    this.query = query ?? null;
    this.pendingIntersections.clear();
    this.paged = paged
      ? { reader: new PageMatchReader(paged.root), options: { ...paged.options }, kinds: [...paged.kinds] }
      : null;
    this.hits = paged ? [] : hits;
    this.pagedOwnersDirty = false;
    this.active = null;
    this.visible.clear();
    const owners = new Map<Element, string[]>();
    if (this.paged) this.collectPagedOwners(owners);
    else
      for (const hit of hits) {
        const segment = this.corpus.byId.get(hit.id);
        const owner = segment?.o ? this.corpus.owner(segment.o) : segment?.refs.find(Boolean)?.parentElement;
        // Observing every descendant of content-visibility:auto would force the
        // browser to lay out skipped code blocks just to answer the observer.
        const node = owner?.closest(".source-context,.custom-block") ?? owner;
        if (node) {
          if (!owners.has(node)) owners.set(node, []);
          owners.get(node)!.push(hit.id);
        }
      }
    this.observeOwners(owners);
  }
  private collectPagedOwners(owners: Map<Element, string[]>) {
    for (const owner of this.corpus.liveSearchOwners()) {
      const node = owner.closest(".source-context,.custom-block") ?? owner;
      const ids = owners.get(node);
      if (ids) ids.push(owner.id);
      else owners.set(node, [owner.id]);
    }
  }
  private observeOwners(owners: Map<Element, string[]>) {
    this.observer ??= new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          this.pendingIntersections.delete(entry.target);
          if (!this.subscribed.has(entry.target)) continue;
          const record = this.observed.get(entry.target);
          if (!record) continue;
          record.known = true;
          record.visible = entry.isIntersecting;
          for (const id of record.ids) {
            if (record.visible) this.visible.add(id);
            else this.visible.delete(id);
          }
        }
        this.schedule();
      },
      { rootMargin: "200px" },
    );
    // Retain owner metadata across queries; actual native subscriptions are
    // bounded by the reading window below.
    for (const [node, record] of this.observed) {
      record.ids = [];
      if (!node.isConnected) {
        this.observer.unobserve(node);
        this.subscribed.delete(node);
        this.observed.delete(node);
      }
    }
    for (const [node, ids] of owners) {
      const previous = this.observed.get(node);
      const record = previous ?? { ids, visible: false, known: false };
      record.ids = ids;
      this.observed.delete(node);
      this.observed.set(node, record);
      if (record.visible) for (const id of ids) this.visible.add(id);
      // Only the reading window is subscribed below. Offscreen matches keep
      // their complete offsets/locators without becoming native IO targets.
    }
    // Bound inactive metadata as query owner sets change.
    let inactive = this.observed.size - owners.size;
    for (const [node, record] of this.observed) {
      if (inactive <= 1024) break;
      if (record.ids.length) continue;
      this.observer.unobserve(node);
      this.subscribed.delete(node);
      this.pendingIntersections.delete(node);
      this.observed.delete(node);
      inactive--;
    }
    const targets = new Set(owners.keys());
    this.viewportGroups.clear();
    this.floatingGroups.clear();
    this.unindexed.clear();
    for (const node of targets) {
      // Related evidence is positioned in a fixed disclosure layer. Its DOM
      // order cannot participate in the monotonic document geometry index.
      const evidence = node.closest(".section-evidence");
      const floatingRoot = evidence?.parentElement;
      if (floatingRoot?.matches(".section-metadata[data-section-related]")) {
        const group = this.floatingGroups.get(floatingRoot);
        if (group) group.push(node);
        else this.floatingGroups.set(floatingRoot, [node]);
        continue;
      }
      let head = node;
      for (let parent = node.parentElement; parent; parent = parent.parentElement)
        if (targets.has(parent)) head = parent;
      if (!(head instanceof HTMLElement)) {
        this.unindexed.add(node);
        continue;
      }
      const group = this.viewportGroups.get(head);
      if (group) group.push(node);
      else this.viewportGroups.set(head, [node]);
    }
    // Outermost flow groups have disjoint DOM subtrees. Their document order
    // gives the same lazy geometry index as the reader itself.
    const heads = [...this.viewportGroups.keys()].sort((a, b) =>
      a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
    );
    this.viewportHeads = heads;
    this.viewportDirty = false;
    this.viewport = createViewportIndex(heads.filter((head) => this.corpus.hasPaintGeometry(head)));
    this.refreshObservationWindow();
    this.schedule();
  }
  private refreshObservationWindow() {
    if (!this.observer) return;
    if (this.viewportDirty) {
      this.viewportHeads = this.viewportHeads.filter((head) => head.isConnected);
      this.viewport = createViewportIndex(
        this.viewportHeads.filter((head) => this.corpus.hasPaintGeometry(head)),
      );
      this.viewportDirty = false;
    }
    const documentActive = activeReadingSurface() === "document",
      wanted = new Set(documentActive ? this.unindexed : []);
    if (documentActive) {
      for (const box of this.viewport?.range(-200, innerHeight + 200) ?? [])
        for (const node of this.viewportGroups.get(box.element) ?? []) wanted.add(node);
      // Only opened disclosures can paint. Attribute checks avoid forcing the
      // layout of every closed panel to recover its unrelated fixed geometry.
      for (const [root, nodes] of this.floatingGroups)
        if (root.isConnected && root.hasAttribute("data-section-related-open"))
          for (const node of nodes) wanted.add(node);
    }
    for (const node of this.subscribed) {
      if (wanted.has(node) && node.isConnected) continue;
      this.observer.unobserve(node);
      this.subscribed.delete(node);
      this.pendingIntersections.delete(node);
      const record = this.observed.get(node);
      if (!record) continue;
      record.known = false;
      record.visible = false;
      for (const id of record.ids) this.visible.delete(id);
    }
    for (const node of wanted) {
      if (!node.isConnected || this.subscribed.has(node)) continue;
      const record = this.observed.get(node);
      if (!record) continue;
      record.known = false;
      record.visible = false;
      this.subscribed.add(node);
      this.pendingIntersections.add(node);
      this.observer.observe(node);
    }
  }
  private layoutChanged = (event: Event) => {
    if (!this.hits.length && !this.paged && !this.active) return;
    if (event.type === "airi:reader-layout" && !readerLayoutChangesGeometry(event)) return;
    if (
      this.paged &&
      [
        "airi:content-materialized",
        "airi:rich-heading-mounted",
        "airi:content-evicting",
        "airi:content-evicted",
      ].includes(event.type)
    )
      this.pagedOwnersDirty = true;
    this.viewportDirty = true;
    this.schedule();
  };
  select(range: Range | null) {
    if (range) rememberSearchRange(range);
    this.active = range;
    // Current-result feedback must not wait behind materializing all other
    // visible matches. CSS Highlight does not mutate the selected text nodes.
    if (this.native) {
      this.native.current.clear();
      if (range) this.native.current.add(range);
    }
    document.dispatchEvent(new CustomEvent("airi:code-search-current", { detail: { range } }));
    this.schedule();
  }
  private schedule = () => {
    if (this.disposed || (!this.query && !this.hits.length && !this.paged && !this.active)) return;
    this.paintRevision++;
    this.paintLifetime?.abort();
    if (!this.frame)
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        const revision = this.paintRevision;
        void this.paint().catch((error) => {
          if (revision !== this.paintRevision) return;
          document.dispatchEvent(new CustomEvent("airi:search-paint-error", { detail: { error } }));
        });
      });
  };
  private async paint() {
    const revision = this.paintRevision;
    const lifetime = (this.paintLifetime = new AbortController());
    if (this.paged && this.pagedOwnersDirty) {
      this.pagedOwnersDirty = false;
      const owners = new Map<Element, string[]>();
      this.collectPagedOwners(owners);
      this.visible.clear();
      this.observeOwners(owners);
    }
    this.refreshObservationWindow();
    if (this.active && !restoreSearchRange(this.active)) this.active = null;
    let started = performance.now();
    const ranges: Range[] = [];
    const paged = this.paged;
    if (paged) await this.corpus.preparePaintOwners(this.visible);
    if (lifetime.signal.aborted || revision !== this.paintRevision) return;
    const candidates = paged ? paged.reader.forOwners(this.visible, lifetime.signal) : this.hits;
    for await (const hit of candidates) {
      if (paged) {
        if (paged.kinds.length && !paged.kinds.includes(hit.segment?.kind ?? "prose")) continue;
        if (!this.corpus.accept(hit, paged.options)) continue;
      } else if (!this.visible.has(hit.id)) continue;
      for (const offsets of hitRanges(hit)) {
        const range = this.corpus.range(hit.id, offsets);
        if (range) ranges.push(range);
        if (performance.now() - started > PUBLIC_CONFIG.reader.search.domSliceMs) {
          await yieldReaderTask();
          if (revision !== this.paintRevision) return;
          started = performance.now();
        }
        if (ranges.length >= PUBLIC_CONFIG.reader.search.rangeCap) break;
      }
      if (ranges.length >= PUBLIC_CONFIG.reader.search.rangeCap) break;
    }
    if (lifetime.signal.aborted || revision !== this.paintRevision) return;
    document.dispatchEvent(
      new CustomEvent("airi:code-search-ranges", {
        detail: { ranges, active: this.active },
      }),
    );
    if (this.native) {
      this.native.all.clear();
      this.native.current.clear();
      ranges.forEach((range) => this.native!.all.add(range));
      if (this.active) this.native.current.add(this.active);
      this.committed(ranges.length);
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const range of [...ranges, ...(this.active ? [this.active] : [])]) {
      for (const rect of range.getClientRects()) {
        if (rect.bottom < 0 || rect.top > innerHeight) continue;
        const mark = document.createElement("i");
        mark.className = range === this.active ? "current" : "";
        Object.assign(mark.style, {
          left: `${rect.left}px`,
          top: `${rect.top}px`,
          width: `${rect.width}px`,
          height: `${rect.height}px`,
        });
        fragment.append(mark);
      }
      if (performance.now() - started > PUBLIC_CONFIG.reader.search.domSliceMs) {
        await yieldReaderTask();
        if (revision !== this.paintRevision) return;
        started = performance.now();
      }
    }
    this.fallback.replaceChildren(fragment);
    this.committed(ranges.length);
  }
  private committed(ranges: number) {
    if (!this.query || this.pendingIntersections.size) return;
    // This is the DOM/highlight commit, not proof that the display presented
    // it. Audits follow it through the browser's rendering trace.
    performance.clearMarks("airi-search:paint-commit");
    performance.mark("airi-search:paint-commit", { detail: { ...this.query, ranges } });
  }
  clear() {
    this.paintRevision++;
    this.paintLifetime?.abort();
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.query = null;
    this.pendingIntersections.clear();
    // Clear both visual results and native subscriptions immediately. Keep
    // only a bounded owner-metadata history for the next accepted query.
    this.hits = [];
    this.paged = null;
    this.pagedOwnersDirty = false;
    this.observer?.disconnect();
    this.subscribed.clear();
    this.viewport = null;
    this.viewportHeads = [];
    this.viewportDirty = false;
    this.viewportGroups.clear();
    this.floatingGroups.clear();
    this.unindexed.clear();
    for (const record of this.observed.values()) {
      record.ids = [];
      record.known = false;
      record.visible = false;
    }
    while (this.observed.size > 1024) this.observed.delete(this.observed.keys().next().value!);
    this.active = null;
    this.visible.clear();
    this.native?.all.clear();
    this.native?.current.clear();
    this.fallback.replaceChildren();
    document.dispatchEvent(
      new CustomEvent("airi:code-search-ranges", { detail: { ranges: [], active: null } }),
    );
  }
  dispose() {
    this.disposed = true;
    this.paintRevision++;
    this.paintLifetime?.abort();
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    removeEventListener("scroll", this.schedule, true);
    removeEventListener("resize", this.layoutChanged);
    removeEventListener("airi:reader-layout", this.layoutChanged);
    for (const type of [
      "airi:section-visibility",
      "airi:context-visibility",
      "airi:dsl-source-visibility-changed",
      "airi:content-materialized",
      "airi:rich-heading-mounted",
      "airi:content-evicting",
      "airi:content-evicted",
      "airi:reader-navigation",
      "airi:reader-surface",
    ])
      removeEventListener(type, this.layoutChanged, true);
    this.observer?.disconnect();
    this.subscribed.clear();
    this.viewport = null;
    this.viewportHeads = [];
    this.viewportDirty = false;
    this.viewportGroups.clear();
    this.floatingGroups.clear();
    this.unindexed.clear();
    this.observed.clear();
    this.pendingIntersections.clear();
    this.visible.clear();
    this.hits = [];
    this.active = null;
    this.query = null;
    this.fallback.remove();
    const registry = (CSS as any).highlights;
    if (this.native) {
      if (registry?.get("airi-search") === this.native.all) registry.delete("airi-search");
      if (registry?.get("airi-search-current") === this.native.current)
        registry.delete("airi-search-current");
      this.native.all.clear();
      this.native.current.clear();
    }
  }
}
