import { yieldReaderTask } from "../../virtual/cooperative-yield";
/** Read only applicable hiding rules, never force layout of every code span. */
import { SEARCH_IGNORED_SELECTOR } from "../../../shared/search/search-projection.mjs";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
function hidingRules(article: HTMLElement): Map<string, string> | null {
  const parts = new Map<string, string>();
  let uncertain = false;
  const walk = (rules: CSSRuleList, conditional = false) => {
    for (const rule of rules) {
      if (rule instanceof CSSMediaRule && !matchMedia(rule.conditionText).matches) continue;
      if (rule instanceof CSSSupportsRule && !CSS.supports(rule.conditionText)) continue;
      if (
        rule instanceof CSSStyleRule &&
        (rule.style.display || rule.style.visibility || rule.style.contentVisibility)
      ) {
        if (conditional) {
          try {
            if (
              [...article.querySelectorAll(rule.selectorText)].some(
                (el) => !el.closest(SEARCH_IGNORED_SELECTOR),
              )
            )
              uncertain = true;
          } catch {
            uncertain = true;
          }
        }
        const values = [rule.style.display, rule.style.visibility, rule.style.contentVisibility].join(";");
        if (/var\(/.test(values)) uncertain = true;
        parts.set(rule.selectorText, (parts.get(rule.selectorText) ?? "") + ";" + values);
      }
      if ("cssRules" in rule)
        walk((rule as CSSGroupingRule).cssRules, conditional || rule.constructor.name === "CSSContainerRule");
    }
  };
  for (const sheet of document.styleSheets) {
    try {
      walk(sheet.cssRules);
    } catch {
      uncertain = true;
    }
  }
  return uncertain ? null : parts;
}
function selectorLists(): { hidden: string[]; visible: string[] } {
  const hidden = ['[style*="display"]', '[style*="visibility"]'];
  const visible = ['[style*="visibility"]'];
  const walk = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSMediaRule && !matchMedia(rule.conditionText).matches) continue;
      if (rule instanceof CSSSupportsRule && !CSS.supports(rule.conditionText)) continue;
      if (rule instanceof CSSStyleRule) {
        const { display, visibility, contentVisibility } = rule.style;
        if (
          [display, visibility, contentVisibility].some((value) => /none|hidden|collapse|var\(/.test(value))
        )
          hidden.push(rule.selectorText);
        if (visibility) visible.push(rule.selectorText);
      }
      if ("cssRules" in rule) walk((rule as CSSGroupingRule).cssRules);
    }
  };
  for (const sheet of document.styleSheets) {
    try {
      walk(sheet.cssRules);
    } catch {
      // file: pages can apply their own stylesheet while CSSOM refuses to
      // enumerate it. Resolve the reader's explicit fold boundaries from
      // computed style along the same candidate paths as readable rules.
      hidden.push("[data-symbol-role]", "[data-search-folded]");
    }
  }
  return { hidden: [...new Set(hidden)], visible: [...new Set(visible)] };
}
export interface VisibilityState {
  hidden: boolean;
  folded: boolean;
}
interface TextStyle {
  display: string;
  visibility: string;
  contentVisibility: string;
}
const pause = yieldReaderTask;
/** A hidden independently indexed child does not splice its ancestor's text.
 * Reject owned/ignored subtrees before reading their descendants. */
function ownsTextInside(element: Element, owner: Element): boolean {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node instanceof Element)
        return (node.hasAttribute("data-search-owner") && node !== owner) ||
          node.matches(SEARCH_IGNORED_SELECTOR)
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_SKIP;
      return node.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  return !!walker.nextNode();
}
export class SearchVisibility {
  /* 字段初始化在参数属性赋值之前执行，this.article 此时仍是 undefined；
     首个 signature 必须在构造器里取，否则会以空 article 走查询并因不确定
     规则直接返回 null，让第一次 resize() 退化成全量失效。 */
  private signature: Map<string, string> | null;
  resize() {
    const next = hidingRules(this.article),
      previous = this.signature;
    this.signature = next;
    if (next === null || previous === null) {
      this.invalidate(true);
      return true;
    }
    // Most responsive rules rearrange toolbar/panels, not searchable text.
    // Examine only selectors whose active declarations changed; do not rescan
    // every hidden-code rule (or discard all hit visibility) for a width change.
    const changed = new Set(
      [...previous.keys(), ...next.keys()].filter((key) => previous.get(key) !== next.get(key)),
    );
    for (const selector of changed) {
      let elements: Element[];
      try {
        elements = [
          ...(this.article.matches(selector) ? [this.article] : []),
          ...this.article.querySelectorAll(selector),
        ];
      } catch {
        continue;
      }
      for (const el of elements) {
        const style = getComputedStyle(el),
          old = this.styles.get(el);
        const hidden = (value: TextStyle | undefined) =>
          value?.display === "none" ||
          value?.contentVisibility === "hidden" ||
          value?.visibility === "hidden" ||
          value?.visibility === "collapse";
        if (hidden(old) !== hidden(style) || (old && old.visibility !== style.visibility)) {
          this.invalidate(true);
          return true;
        }
      }
    }
    return false;
  }
  selectors: string[] = [];
  private visibleSelectors: string[] = [];
  private classes: string[] = [];
  private rulesDirty = false;
  get classSelectors(): string[] | null {
    // Until the next query refreshes CSS, conservatively invalidate changed
    // classes. Plain reading must not repeatedly compile search-only CSS lists.
    return this.rulesDirty ? null : this.classes;
  }
  private refreshSelectors() {
    // Both lists describe the same CSSOM snapshot. DOM materialization may
    // invalidate visibility repeatedly; it must not walk every stylesheet twice.
    const lists = selectorLists();
    this.selectors = lists.hidden;
    this.visibleSelectors = lists.visible;
    this.classes = [...new Set([...lists.hidden, ...lists.visible])];
    this.rulesDirty = false;
  }
  private prepareRules() {
    if (this.rulesDirty) this.refreshSelectors();
  }
  private affected = new WeakSet<Element>();
  private styles = new WeakMap<Element, TextStyle>();
  private pending: Promise<void> | null = null;
  private revision = 0;
  private selectorMatches = new Map<string, Element[]>();
  private selectorScope = "";
  private matchingElements(selector: string): Element[] {
    // Ancestor preference classes can change outside the article's observer.
    // They still affect selector matching for newly queried owners.
    const scope: string[] = [];
    for (let parent = this.article.parentElement; parent; parent = parent.parentElement)
      scope.push(
        parent.className,
        parent.style.display,
        parent.style.visibility,
        parent.style.contentVisibility,
        String(parent.hidden),
      );
    const signature = JSON.stringify(scope);
    if (signature !== this.selectorScope) {
      this.selectorScope = signature;
      this.selectorMatches.clear();
    }
    let matches = this.selectorMatches.get(selector);
    if (!matches) {
      matches = [...this.article.querySelectorAll(selector)];
      this.selectorMatches.set(selector, matches);
    }
    return matches;
  }
  private cache = new WeakMap<Element, VisibilityState>();
  private flows = new WeakMap<Element, VisibilityState & { visibility: string }>();
  private paintGeometry = new WeakMap<Element, boolean>();
  private preparedOwners = new WeakSet<Element>();
  private projectionPending: Promise<HTMLElement[]> | null = null;
  private projectionReady = false;
  constructor(private article: HTMLElement) {
    this.refreshSelectors();
    this.signature = hidingRules(article);
  }
  prepare(): Promise<void> {
    this.prepareRules();
    const revision = this.revision;
    return (this.pending ??= this.scan([this.article], false)
      .then(() => {
        if (revision !== this.revision) return this.prepare();
      })
      .catch((error) => {
        if (revision === this.revision) this.pending = null;
        throw error;
      }));
  }
  /** Hidden inline text can create a new phrase, so candidate-only checks are
   * insufficient. Discover potentially spliced owners before querying the
   * immutable seed. Whole-owner hiding needs only candidate filtering. */
  prepareProjection(): Promise<HTMLElement[]> {
    this.prepareRules();
    const revision = this.revision;
    return (this.projectionPending ??= (async () => {
      const owners = new Set<HTMLElement>();
      const overrides = this.visibleSelectors
        .filter((selector) => {
          try {
            this.article.matches(selector);
            return true;
          } catch {
            return false;
          }
        })
        .join(",");
      let started = performance.now();
      // A selector union visits every potentially hidden element once. The
      // old per-rule traversal revisited shared owners and ran the complete
      // override list inside each visit on deeply nested code/DSL cards.
      const applicable = this.selectors
        .filter((selector) => {
          try {
            this.article.matches(selector);
            return true;
          } catch {
            return false;
          }
        })
        .join(",");
      if (applicable) {
        const elements = this.matchingElements(applicable);
        for (const el of elements) {
          if (performance.now() - started > PUBLIC_CONFIG.reader.search.domSliceMs) {
            await pause();
            started = performance.now();
          }
          if (revision !== this.revision) return this.prepareProjection();
          if (el.closest(`[hidden],${SEARCH_IGNORED_SELECTOR}`)) continue;
          // Omitted native list ancestors use inline display:contents. They
          // match the broad style selector without hiding any text. Repeated
          // override queries on all their nested subtrees become quadratic.
          // Check the actual cascade so an authored hiding rule still takes
          // the ordinary projection path, including visible descendants.
          if (el.hasAttribute("data-logical-list-projection")) {
            const style = getComputedStyle(el);
            if (
              style.display !== "none" &&
              style.contentVisibility !== "hidden" &&
              !["hidden", "collapse"].includes(style.visibility)
            )
              continue;
          }
          const owner = el.closest<HTMLElement>("[data-search-owner]");
          if (owner && owner !== el && !ownsTextInside(el, owner)) continue;
          if (!owner) {
            // A hiding ancestor outside an owner can still contain a visible
            // override inside that owner's text. Discover those sparse owners.
            if (overrides) {
              for (const child of el.querySelectorAll(overrides)) {
                const nested = child.closest<HTMLElement>("[data-search-owner]");
                if (nested && nested !== child) owners.add(nested);
              }
            }
          }
          // Explicit boundaries are independent projections even when hidden.
          // A wholly hidden owner cannot splice text either, unless a child
          // can override inherited visibility and contribute visible text.
          if (el.hasAttribute("data-search-boundary") || owner === el) {
            if (!overrides || !el.querySelector(overrides)) continue;
          }
          if (owner && (owner !== el || el.children.length)) owners.add(owner);
          if (performance.now() - started > PUBLIC_CONFIG.reader.search.domSliceMs) {
            await pause();
            started = performance.now();
          }
          if (revision !== this.revision) return this.prepareProjection();
        }
        if (performance.now() - started > PUBLIC_CONFIG.reader.search.domSliceMs) {
          await pause();
        }
        if (revision !== this.revision) return this.prepareProjection();
      }
      await this.prepareOwners([...owners]);
      if (revision !== this.revision) return this.prepareProjection();
      this.projectionReady = true;
      return [...owners].filter(
        (owner) =>
          this.hasHiddenDescendant(owner) || ["hidden", "collapse"].includes(this.flow(owner).visibility),
      );
    })().catch((error) => {
      if (revision === this.revision) this.projectionPending = null;
      throw error;
    }));
  }
  /** With an immutable text seed, CSS is needed only for actual candidates.
   * Ancestors supply inherited visibility; descendants detect partially hidden
   * segments. Do not awaken every deferred code card just to initialize search.
   */
  isPrepared(owner: Element): boolean {
    return this.preparedOwners.has(owner);
  }
  async prepareOwners(owners: Element[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.prepareRules();
    const needed = [...new Set(owners)].filter((owner) => !this.preparedOwners.has(owner));
    if (!needed.length) return;
    const revision = this.revision;
    await this.scan(needed, true, signal);
    signal?.throwIfAborted();
    if (revision !== this.revision) return this.prepareOwners(owners, signal);
    for (const owner of needed) this.preparedOwners.add(owner);
    this.cache = new WeakMap();
    this.flows = new WeakMap();
    this.paintGeometry = new WeakMap();
  }
  private async scan(roots: Element[], ancestors: boolean, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const revision = this.revision,
      began = performance.now();
    let started = began;
    let inspected = 0,
      styled = 0;
    const seen = new WeakSet<Element>();
    const visibilityRoots: Element[] = [];
    const lineage = new Set<Element>();
    if (ancestors)
      for (const root of roots)
        for (let el: Element | null = root; el; el = el.parentElement) {
          lineage.add(el);
          if (el === this.article) break;
        }
    // Sparse candidate roots are already bounded by the immutable index.
    // Scan each once with the active rule union instead of issuing R×S queries.
    // Keep the existing per-rule traversal for a whole-article fallback.
    const grouped = ancestors && roots.every((root) => root !== this.article);
    const activeSelectors = this.selectors.filter((selector) => {
      try {
        this.article.matches(selector);
        return true;
      } catch {
        return false;
      }
    });
    const scans = grouped ? [activeSelectors.join(",")] : activeSelectors;
    const rootSet = new Set(roots);
    const scanRoots = grouped
      ? roots.filter((root) => {
          for (let parent = root.parentElement; parent; parent = parent.parentElement)
            if (rootSet.has(parent)) return false;
          return true;
        })
      : roots;
    for (const selector of scans) {
      if (!selector) continue;
      const article = this.article,
        queryMatches = () => this.matchingElements(selector);
      function* candidates(): Generator<Element> {
        if (grouped && scanRoots.length > 16 && !selector.includes(":scope")) {
          // A broad query can have thousands of empty shard proxies. Parsing
          // the same large selector union for each root/ancestor costs seconds.
          // Match once against the article, then keep exactly the old scope.
          if (lineage.has(article) && article.matches(selector)) yield article;
          for (const el of queryMatches()) {
            if (lineage.has(el)) {
              yield el;
              continue;
            }
            for (let parent = el.parentElement; parent && parent !== article; parent = parent.parentElement)
              if (rootSet.has(parent)) {
                yield el;
                break;
              }
          }
          return;
        }
        for (const el of lineage) if (el.matches(selector)) yield el;
        for (const root of scanRoots) yield* root.querySelectorAll(selector);
      }
      const elements = candidates();
      for (const el of elements) {
        if (seen.has(el)) continue;
        seen.add(el);
        inspected++;
        // Independently indexed descendants do not contribute text to this
        // candidate. A wrapper containing only those owners (and ignored UI)
        // cannot hide or splice the candidate's text. Its actual owner query
        // will include this wrapper in lineage and read the required style.
        if (grouped && !lineage.has(el) && (el.hasAttribute("data-search-owner") || !ownsTextInside(el, el)))
          continue;
        // Native hidden/ignored trees are handled by the shared projection.
        // A fold marker itself is not a hiding mechanism: CSS can hide its
        // text through inherited visibility without adding a hidden attribute.
        if (
          !el.closest("[hidden],[data-search-ignore],[data-search-copy],script,style,template,button") &&
          el.textContent?.trim()
        ) {
          const style = getComputedStyle(el);
          styled++;
          const value = {
            display: style.display,
            visibility: style.visibility,
            contentVisibility: style.contentVisibility,
          };
          this.styles.set(el, value);
          if (value.visibility === "hidden" || value.visibility === "collapse") visibilityRoots.push(el);
          if (
            value.display === "none" ||
            value.visibility === "hidden" ||
            value.visibility === "collapse" ||
            value.contentVisibility === "hidden"
          ) {
            const owner = el.closest("[data-search-owner]");
            if (owner && owner !== el && ownsTextInside(el, owner))
              for (
                let parent = el.parentElement;
                parent && parent !== this.article;
                parent = parent.parentElement
              ) {
                this.affected.add(parent);
                if (parent === owner) break;
              }
          }
        }
        if (performance.now() - started > PUBLIC_CONFIG.reader.search.domSliceMs) {
          await pause();
          signal?.throwIfAborted();
          started = performance.now();
        }
        if (revision !== this.revision) return;
      }
      if (performance.now() - started > PUBLIC_CONFIG.reader.search.domSliceMs) {
        await pause();
        signal?.throwIfAborted();
        started = performance.now();
      }
      if (revision !== this.revision) return;
    }
    // Only a hidden visibility subtree can need a visible override. Scanning
    // all ordinary visibility:visible rules would wake every deferred card.
    if (visibilityRoots.length) {
      const overrides = this.visibleSelectors;
      for (const root of visibilityRoots)
        for (const selector of overrides) {
          let elements: NodeListOf<Element>;
          try {
            elements = root.querySelectorAll(selector);
          } catch {
            continue;
          }
          for (const el of elements) {
            if (seen.has(el)) continue;
            seen.add(el);
            const style = getComputedStyle(el);
            this.styles.set(el, {
              display: style.display,
              visibility: style.visibility,
              contentVisibility: style.contentVisibility,
            });
            if (performance.now() - started > PUBLIC_CONFIG.reader.search.domSliceMs) {
              await pause();
              signal?.throwIfAborted();
              started = performance.now();
            }
            if (revision !== this.revision) return;
          }
        }
    }
    performance.clearMeasures("airi-search:visibility");
    performance.measure("airi-search:visibility", {
      start: began,
      detail: {
        roots: roots.length,
        scans: scanRoots.length,
        lineage: lineage.size,
        selectors: activeSelectors.length,
        inspected,
        styled,
      },
    });
  }
  invalidate(rescan = false) {
    this.selectorMatches.clear();
    this.cache = new WeakMap();
    this.flows = new WeakMap();
    this.paintGeometry = new WeakMap();
    if (rescan) {
      this.revision++;
      this.rulesDirty = true;
      this.pending = null;
      this.styles = new WeakMap();
      this.affected = new WeakSet();
      this.preparedOwners = new WeakSet();
      this.projectionPending = null;
      this.projectionReady = false;
    }
  }
  /** Retain unrelated projections and CSS rules after a layout-only change. */
  invalidateScope(root: Element) {
    this.selectorMatches.clear();
    this.revision++;
    this.pending = null;
    if (!this.projectionReady) this.projectionPending = null;
    this.cache = new WeakMap();
    this.flows = new WeakMap();
    this.paintGeometry = new WeakMap();
    for (const element of [root, ...root.querySelectorAll("*")]) {
      this.styles.delete(element);
      this.affected.delete(element);
      this.preparedOwners.delete(element);
    }
  }
  /** Sparse CSS overrides; shared traversal supplies inherited visibility and
   * native hidden/details semantics without getComputedStyle per code span. */
  projectionStyle(el: Element) {
    return this.styles.get(el);
  }
  projectionRootStyle(el: Element): TextStyle {
    const state = this.flow(el);
    return { display: state.hidden ? "none" : "", visibility: state.visibility, contentVisibility: "" };
  }
  /** Visibility:hidden keeps a layout box and may contain visible overrides.
   * Exclude only branches that truly have no box, using already-read styles. */
  hasPaintGeometry(element: Element): boolean {
    const cached = this.paintGeometry.get(element);
    if (cached !== undefined) return cached;
    const parent = element.parentElement,
      style = this.styles.get(element);
    const present =
      (!parent || element === this.article || this.hasPaintGeometry(parent)) &&
      !element.hasAttribute("hidden") &&
      style?.display !== "none" &&
      style?.contentVisibility !== "hidden" &&
      !(parent instanceof HTMLDetailsElement && !parent.open && element.localName !== "summary");
    this.paintGeometry.set(element, present);
    return present;
  }
  hasHiddenDescendant(owner: Element) {
    return this.affected.has(owner);
  }
  get(owner: HTMLElement, _folded: boolean): VisibilityState {
    return this.cache.get(owner) ?? this.exact(owner);
  }
  exact(owner: HTMLElement): VisibilityState {
    const flow = this.flow(owner);
    const state = {
      hidden: flow.hidden || flow.visibility === "hidden" || flow.visibility === "collapse",
      folded: flow.folded || (owner instanceof HTMLDetailsElement && !owner.open),
    };
    this.cache.set(owner, state);
    return state;
  }
  private flow(el: Element): VisibilityState & { visibility: string } {
    const cached = this.flows.get(el);
    if (cached) return cached;
    const parent = el.parentElement;
    const inherited =
      parent && el !== this.article
        ? this.flow(parent)
        : { hidden: false, folded: false, visibility: "visible" };
    const style = this.styles.get(el),
      collapsible = el.hasAttribute("data-search-folded") || el.hasAttribute("data-symbol-role");
    const nativeHidden = el.hasAttribute("hidden");
    const visibilityFolded = collapsible && ["hidden", "collapse"].includes(style?.visibility ?? "");
    const state = {
      hidden:
        inherited.hidden ||
        (nativeHidden && !collapsible) ||
        (style?.display === "none" && !collapsible) ||
        style?.contentVisibility === "hidden" ||
        el.hasAttribute("data-search-ignore"),
      folded:
        inherited.folded ||
        ((nativeHidden || style?.display === "none") && collapsible) ||
        visibilityFolded ||
        (parent instanceof HTMLDetailsElement && !parent.open && el.localName !== "summary"),
      visibility: visibilityFolded ? inherited.visibility : style?.visibility || inherited.visibility,
    };
    this.flows.set(el, state);
    return state;
  }
}
