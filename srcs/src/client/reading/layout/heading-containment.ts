import { mutateSearchViewportStyle } from "../../search/ui/presentation-mutations.mjs";

const marker = "data-reader-head-contained";
const sizeProperty = "--reader-head-block-size";
const sizes = new WeakMap<HTMLElement, { size: string; inline: string }>();
const boundaryStyle = (element: HTMLElement) =>
  [
    "display",
    "overflow",
    "overflow-x",
    "overflow-y",
    "contain",
    "content-visibility",
    "height",
    "contain-intrinsic-size",
    "contain-intrinsic-block-size",
    sizeProperty,
  ]
    .map((name) => element.style.getPropertyValue(name) + "!" + element.style.getPropertyPriority(name))
    .join("|");
const escapedFixed = (element: HTMLElement) =>
  [...element.querySelectorAll<HTMLElement>('[style*="position" i]')].some(
    (node) => node.style.position === "fixed" && !node.matches(".section-evidence"),
  );

function containHeading(element: HTMLElement, size: string): void {
  element.style.setProperty(sizeProperty, size);
  element.setAttribute(marker, "");
  sizes.set(element, { size, inline: boundaryStyle(element) });
}

/** Generated Context headers clip their own grid. Measure a spread of actual
 * synopses in this article's font and width before restoring the reading point.
 * Opening headings keep their full metadata and native layout. Sample only
 * the compact headings that have yet to mount their decorative content.
 * Native auto sizing remembers each actual box as it approaches the viewport. */
export function primeHeadingContainment(article: HTMLElement): void {
  if (
    !CSS.supports("content-visibility", "auto") ||
    !CSS.supports("contain-intrinsic-block-size", "auto 1px") ||
    document.getElementById("reading-layout-seed")
  )
    return;
  const heads = [
    ...article.querySelectorAll<HTMLElement>("header.section-head[data-section-context-head]:not([style])"),
  ].filter((head) => head.firstElementChild?.hasAttribute("data-rich-heading"));
  const stride = Math.ceil(heads.length / 16);
  if (stride < 3) return;
  const samples: HTMLElement[] = [],
    deferred: HTMLElement[] = [];
  heads.forEach((head, index) => {
    if (head.hasAttribute(marker) || escapedFixed(head)) return;
    if (index % stride === Math.floor(stride / 2)) samples.push(head);
    else {
      head.setAttribute(marker, "");
      deferred.push(head);
    }
  });
  let total = 0,
    count = 0;
  for (const head of samples) {
    const height = head.clientHeight;
    if (!height) continue;
    const css = getComputedStyle(head);
    total += height - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom);
    count++;
  }
  for (const head of deferred) {
    if (total > 0) containHeading(head, total / count + "px");
    else head.removeAttribute(marker);
  }
}

/** Keep native layout's own content-box measurement as an intrinsic fallback.
 * Unlike a prepared flow slot this never constrains the heading's block size;
 * the browser lays out its complete contents whenever it approaches the view. */
export function initHeadingContainment(content: HTMLElement): void {
  if (!CSS.supports("content-visibility", "auto")) return;
  const pending = new Set<HTMLElement>();
  const observer = new ResizeObserver((entries) => {
    const updates: { element: HTMLElement; size: string }[] = [];
    for (const entry of entries) {
      const element = entry.target as HTMLElement;
      if (!element.isConnected) {
        observer.unobserve(element);
        pending.delete(element);
        continue;
      }
      const height = entry.contentBoxSize[0]?.blockSize ?? entry.contentRect.height;
      if (!(height > 0)) continue;
      const css = getComputedStyle(element);
      // These grid shells already clip their contents. Authored dimensions,
      // containment and open disclosures keep their original rendering rules.
      const eligible =
        css.display === "grid" &&
        css.contentVisibility === "visible" &&
        css.contain === "none" &&
        css.containIntrinsicBlockSize === "none" &&
        (element.hasAttribute("data-reader-beacon-overflow") ||
          [css.overflowX, css.overflowY].every((value) => ["clip", "hidden"].includes(value))) &&
        !element.style.blockSize &&
        !element.style.height &&
        !element.style.contentVisibility &&
        !element.style.containIntrinsicSize &&
        !element.style.containIntrinsicBlockSize &&
        !element.style.getPropertyValue(sizeProperty) &&
        !element.hasAttribute(marker) &&
        !escapedFixed(element);
      observer.unobserve(element);
      pending.delete(element);
      if (eligible) updates.push({ element, size: height + "px" });
    }
    // RO already supplied all sizes; avoid interleaving box reads with writes.
    for (const { element, size } of updates)
      mutateSearchViewportStyle(element, () => containHeading(element, size));
  });
  const headsWithin = (scope: HTMLElement) =>
    new Set([
      ...(scope.closest<HTMLElement>(".section-head") ? [scope.closest<HTMLElement>(".section-head")!] : []),
      ...scope.querySelectorAll<HTMLElement>(".section-head"),
    ]);
  const prune = () => {
    for (const element of pending)
      if (!element.isConnected) {
        observer.unobserve(element);
        pending.delete(element);
      }
  };
  const validate = (heads: Iterable<HTMLElement>) => {
    const release: HTMLElement[] = [];
    for (const element of heads) {
      const saved = sizes.get(element);
      if (!saved) continue;
      const css = getComputedStyle(element),
        // A visible halo temporarily escapes the same paint boundary as an
        // open evidence panel. Keep the measured height for when it closes.
        exposed =
          element.hasAttribute("data-reader-beacon-overflow") ||
          !!element.querySelector(".section-metadata[data-section-related-open]"),
        owned =
          element.getAttribute(marker) === "" &&
          element.style.getPropertyValue(sizeProperty) === saved.size &&
          !element.style.getPropertyPriority(sizeProperty),
        clipped = [css.overflowX, css.overflowY].every((value) => ["clip", "hidden"].includes(value));
      if (
        !owned ||
        !!element.style.height ||
        !!element.style.containIntrinsicSize ||
        !!element.style.containIntrinsicBlockSize ||
        css.display !== "grid" ||
        css.contain !== "none" ||
        !(clipped || (exposed && css.contentVisibility === "visible")) ||
        (css.contentVisibility !== "auto" && !exposed) ||
        escapedFixed(element)
      )
        release.push(element);
      else saved.inline = boundaryStyle(element);
    }
    for (const element of release)
      mutateSearchViewportStyle(element, () => {
        const saved = sizes.get(element)!;
        if (element.getAttribute(marker) === "") element.removeAttribute(marker);
        if (
          element.style.getPropertyValue(sizeProperty) === saved.size &&
          !element.style.getPropertyPriority(sizeProperty)
        )
          element.style.removeProperty(sizeProperty);
        sizes.delete(element);
      });
  };
  const mount = (scope: HTMLElement) => {
    prune();
    for (const element of headsWithin(scope)) {
      if (sizes.has(element) || pending.has(element)) continue;
      pending.add(element);
      observer.observe(element);
    }
  };
  const lifetime = new AbortController();
  const mounted = (event: Event) => {
    const scope = (event as CustomEvent).detail?.root ?? event.target;
    if (scope instanceof HTMLElement) mount(scope);
  };
  for (const type of ["airi:content-materialized", "airi:review-window-materialized"])
    content.addEventListener(type, mounted, { signal: lifetime.signal });
  const refresh = (scope: HTMLElement) => {
    validate(headsWithin(scope));
    mount(scope);
  };
  for (const type of ["airi:typography-commit", "airi:reading-theme", "resize"])
    addEventListener(
      type,
      () => {
        // The theme producer queues its palette commit after dispatching the
        // event. Audit after that commit, so this pass does not force the old
        // mirror/source inheritance into a separate style calculation.
        queueMicrotask(() => queueMicrotask(() => !lifetime.signal.aborted && refresh(content)));
      },
      { signal: lifetime.signal },
    );
  document.fonts?.addEventListener("loadingdone", () => refresh(content), { signal: lifetime.signal });
  for (const type of ["airi:content-evicted", "airi:review-window-evicted"])
    content.addEventListener(type, prune, { signal: lifetime.signal });
  const mutations = new MutationObserver((records) => {
    const changed = new Set<HTMLElement>();
    for (const record of records) {
      const element = record.target as HTMLElement,
        saved = sizes.get(element);
      if (saved && (record.attributeName === "class" || saved.inline !== boundaryStyle(element)))
        changed.add(element);
    }
    validate(changed);
  });
  mutations.observe(content, { subtree: true, attributes: true, attributeFilter: ["style", "class"] });
  addEventListener(
    "compiler:patch-committed",
    (event) => {
      const roots = (event as CustomEvent).detail?.roots;
      if (Array.isArray(roots)) {
        for (const root of roots) if (root instanceof HTMLElement) refresh(root);
      } else refresh(content);
    },
    { signal: lifetime.signal },
  );
  // Reuse the normal ownership check for headers primed before first layout.
  validate(content.querySelectorAll<HTMLElement>(`[${marker}]`));
  mount(content);
  addEventListener("pagehide", (event) => {
    if (event.persisted) return;
    observer.disconnect();
    mutations.disconnect();
    pending.clear();
    lifetime.abort();
  });
}

/** Mirror geometry must come from its own fonts and native contents. */
export function restoreHeadingContainment(source: HTMLElement, clone: HTMLElement): void {
  if (!sizes.has(source) || source.getAttribute(marker) !== "") return;
  clone.removeAttribute(marker);
  if (
    sizes.get(source)?.size === source.style.getPropertyValue(sizeProperty) &&
    !source.style.getPropertyPriority(sizeProperty)
  )
    clone.style.removeProperty(sizeProperty);
}
