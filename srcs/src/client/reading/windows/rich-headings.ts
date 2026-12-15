import { reserveVirtualHeading, releaseVirtualHeading } from "../../virtual/virtual-box";
import { activeReadingSurface } from "../../reader/reader-surface";
import { createViewportIndex } from "../../virtual/viewport-index";
import { notifyReaderLayout, readerGeometry, readerLayoutChangesGeometry } from "../layout/reader-geometry";
import { captureReadingAnchor, restoreReadingAnchor } from "../reading-anchor";
import { readRichHeadingEntry } from "./rich-heading-content";
import { protectsVirtualWindow } from "../../virtual/virtual-eviction";
import { isMountedFoldToggle } from "./shard-fold-state";

export interface RichHeadings {
  warmViewport(target?: Element | null): Promise<void>;
}
type Instance = RichHeadings & { dispose(): void };
const EMPTY: Instance = { warmViewport: async () => {}, dispose: () => {} };

/** The heading element, id, aria label and fold button remain resident. Only
 * the large decorative span is swapped in near the viewport. A development
 * patch that changes the heading set replaces the instance; callers keep the
 * returned facade. */
export async function initRichHeadings(contentWrap: HTMLElement): Promise<RichHeadings> {
  let current = bindRichHeadings(contentWrap);
  addEventListener("compiler:patch-committed", (event) => {
    if (!(event as CustomEvent<{ outline?: boolean }>).detail?.outline) return;
    current.dispose();
    try {
      current = bindRichHeadings(contentWrap);
    } catch (error) {
      current = EMPTY;
      console.error("[rich headings]", error);
    }
  });
  return { warmViewport: (target) => current.warmViewport(target) };
}
function bindRichHeadings(contentWrap: HTMLElement): Instance {
  const marker = document.getElementById("airi-rich-headings") as HTMLScriptElement | null;
  if (!marker) return EMPTY;
  const file = marker.dataset.shardFile;
  const digest = marker.dataset.shardDigest;
  if (
    (!file && marker.dataset.shardInline !== "1") ||
    !digest ||
    (file && !/^content-shards\/[a-f0-9]{64}\.bin$/u.test(file))
  )
    throw Error("标题载荷清单无效");
  const lifetime = new AbortController();
  // Opening headings are resident. Fetch only when an actual mount needs the
  // decorative payload, and cancel the subscriber with this heading instance.
  const fallbacks = new WeakMap<HTMLElement, string>();
  let notice: HTMLElement | null = null;
  const headings = [...contentWrap.querySelectorAll<HTMLElement>("[data-rich-heading]")];
  const members = new Set(headings);
  const mounts = new WeakMap<HTMLElement, Promise<void>>();
  const jobs = new WeakMap<HTMLElement, AbortController>();
  const failed = new Set<HTMLElement>();
  const hideNotice = () => {
    const returnFocus = notice?.contains(document.activeElement);
    if (notice) notice.hidden = true;
    if (returnFocus && activeReadingSurface() === "document") {
      contentWrap.tabIndex = -1;
      contentWrap.focus({ preventScroll: true });
    }
  };
  const forgetFailure = (heading: HTMLElement) => {
    if (!failed.delete(heading) || failed.size) return;
    delete marker.dataset.headingUnavailable;
    hideNotice();
    notice?.remove();
    notice = null;
  };
  const pinned = new WeakMap<HTMLElement, number>();
  let printing = false;
  let trackMounted = (_heading: HTMLElement) => {};
  const index = createViewportIndex(headings);
  const mount = (heading: HTMLElement, pin = false): Promise<void> => {
    if (lifetime.signal.aborted || !heading.isConnected || !members.has(heading)) return Promise.resolve();
    if (pin) pinned.set(heading, performance.now() + 5000);
    if (heading.dataset.richHeadingReady === "1") return Promise.resolve();
    const pending = mounts.get(heading);
    if (pending) return pending;
    const controller = new AbortController(),
      abort = () => controller.abort();
    jobs.set(heading, controller);
    lifetime.signal.addEventListener("abort", abort, { once: true });
    const job = readRichHeadingEntry(
      marker,
      Number(heading.dataset.richHeading),
      heading.id,
      controller.signal,
    )
      .then((entry) => {
        // A replaced heading set owns its own entries.
        if (controller.signal.aborted || !heading.isConnected || !members.has(heading)) return;
        if (heading.dataset.richHeadingReady === "1") return;
        const placeholder = heading.querySelector<HTMLElement>(
          ":scope > .section-heading-main[data-rich-heading-placeholder]",
        );
        if (!placeholder) throw Error(`标题骨架缺失: ${heading.id}`);
        // A recovered multi-line label can push the reader's paragraph
        // down. Capture at replacement time so scrolling during the fetch
        // still wins, and leave ordinary initial navigation alone.
        const box = failed.has(heading) && activeReadingSurface() === "document" && readerGeometry().content;
        const anchor =
          box && captureReadingAnchor(contentWrap, (box.left + box.right) / 2, (box.top + box.bottom) / 2);
        placeholder.outerHTML = entry[1];
        fallbacks.set(heading, entry[2]);
        releaseVirtualHeading(heading);
        heading.dataset.richHeadingReady = "1";
        forgetFailure(heading);
        trackMounted(heading);
        heading.dispatchEvent(new CustomEvent("airi:rich-heading-mounted", { bubbles: true }));
        notifyReaderLayout("heading-mount");
        if (anchor) restoreReadingAnchor(anchor);
      })
      .catch((error) => {
        if (controller.signal.aborted || !members.has(heading)) throw error;
        failed.add(heading);
        marker.dataset.headingUnavailable = "1";
        if (!notice) {
          notice = document.createElement("p");
          notice.className = "reader-notice reader-notice--toast";
          notice.dataset.searchIgnore = "";
          const message = document.createElement("span");
          message.setAttribute("role", "status");
          message.textContent = "部分标题暂时只显示纯文本。";
          const retry = document.createElement("button");
          retry.type = "button";
          retry.className = "reader-notice-action";
          retry.textContent = "重试标题";
          retry.onclick = () => {
            if (retry.hasAttribute("aria-disabled")) return;
            retry.setAttribute("aria-disabled", "true");
            void retryHeadings().finally(() => {
              retry.removeAttribute("aria-disabled");
              if (failed.size) message.textContent = "仍有标题未载入，正文可继续阅读。";
            });
          };
          const dismiss = document.createElement("button");
          dismiss.type = "button";
          dismiss.className = "reader-notice-action";
          dismiss.textContent = "关闭";
          dismiss.onclick = hideNotice;
          notice.append(message, retry, dismiss);
          contentWrap.prepend(notice);
        }
        throw error;
      })
      .finally(() => {
        lifetime.signal.removeEventListener("abort", abort);
        if (jobs.get(heading) === controller) {
          jobs.delete(heading);
          mounts.delete(heading);
        }
      });
    mounts.set(heading, job);
    return job;
  };
  const unmount = (heading: HTMLElement) => {
    if (
      printing ||
      (pinned.get(heading) ?? 0) > performance.now() ||
      protectsVirtualWindow(heading) ||
      heading.dataset.richHeadingReady !== "1"
    )
      return;
    const main = heading.querySelector<HTMLElement>(":scope > .section-heading-main");
    if (!main) return;
    const fallback = fallbacks.get(heading);
    if (fallback === undefined) return;
    // Unloading metadata must not collapse the resident heading and move every
    // subsequent source address. Reserve its actual border box until remount.
    reserveVirtualHeading(heading, heading.getBoundingClientRect().height);
    main.outerHTML = `<span class="section-heading-main" data-rich-heading-placeholder="">${fallback}</span>`;
    delete heading.dataset.richHeadingReady;
    fallbacks.delete(heading);
    far.unobserve(heading);
    notifyReaderLayout("heading-unmount");
  };
  const observed = new Set<HTMLElement>();
  // A heading that stays inside the observer margin never crosses another
  // intersection threshold on reconnect. Retry that same band once.
  const retryHeadings = async () => {
    if (!failed.size || activeReadingSurface() !== "document") return;
    await Promise.allSettled([...failed].map((heading) => mount(heading)));
  };
  addEventListener("online", retryHeadings, { signal: lifetime.signal });
  const near = new IntersectionObserver(
    (events) => {
      if (lifetime.signal.aborted) return;
      events.forEach((event) => {
        if (
          activeReadingSurface() === "document" &&
          observed.has(event.target as HTMLElement) &&
          event.isIntersecting &&
          (event.boundingClientRect.width || event.boundingClientRect.height)
        )
          void mount(event.target as HTMLElement).catch(
            (error) => !lifetime.signal.aborted && console.error("[rich headings]", error),
          );
      });
    },
    { rootMargin: `${innerHeight * 3}px 0px` },
  );
  const far = new IntersectionObserver(
    (events) => {
      if (!lifetime.signal.aborted)
        events.forEach((event) => !event.isIntersecting && unmount(event.target as HTMLElement));
    },
    { rootMargin: `${innerHeight * 9}px 0px` },
  );
  trackMounted = (heading) => far.observe(heading);
  let frame = 0;
  const refresh = () => {
    frame = 0;
    if (activeReadingSurface() !== "document") return;
    const next = new Set(index.range(-innerHeight * 3, innerHeight * 4).map((box) => box.element));
    for (const heading of observed)
      if (!next.has(heading)) {
        near.unobserve(heading);
        observed.delete(heading);
      }
    for (const heading of failed) if (!next.has(heading)) forgetFailure(heading);
    for (const heading of next)
      if (!observed.has(heading)) {
        observed.add(heading);
        near.observe(heading);
      }
  };
  const queue = () => {
    if (!frame) frame = requestAnimationFrame(refresh);
  };
  const geometryChanged = () => {
    index.invalidate();
    queue();
  };
  const foldsChanged = () => {
    index.invalidate(true);
    queue();
  };
  addEventListener("scroll", queue, { passive: true, signal: lifetime.signal });
  addEventListener("resize", geometryChanged, { passive: true, signal: lifetime.signal });
  addEventListener(
    "airi:reader-layout",
    (event) => {
      if (readerLayoutChangesGeometry(event)) geometryChanged();
    },
    { signal: lifetime.signal },
  );
  for (const type of ["airi:section-visibility", "airi:dsl-source-visibility-changed"])
    addEventListener(type, foldsChanged, { signal: lifetime.signal });
  contentWrap.addEventListener(
    "toggle",
    (event) => {
      if (!isMountedFoldToggle(event)) foldsChanged();
    },
    { capture: true, signal: lifetime.signal },
  );
  contentWrap.addEventListener("beforematch", foldsChanged, { capture: true, signal: lifetime.signal });
  const size = new ResizeObserver(geometryChanged);
  size.observe(contentWrap);
  queue();
  contentWrap.addEventListener(
    "airi:materialize",
    (event) => {
      const heading =
        event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-rich-heading]") : null;
      if (!heading || !members.has(heading)) return;
      const detail = (event as CustomEvent<{ pin?: boolean; waitUntil?: (job: Promise<void>) => void }>)
        .detail;
      const job = mount(heading, Boolean(detail?.pin));
      if (detail?.waitUntil) detail.waitUntil(job);
      else
        void job.catch(
          (error) =>
            !lifetime.signal.aborted && members.has(heading) && console.error("[rich headings]", error),
        );
    },
    { capture: true, signal: lifetime.signal },
  );
  for (const heading of headings) if (heading.dataset.richHeadingReady === "1") trackMounted(heading);
  contentWrap.addEventListener(
    "airi:content-materialized",
    (event) => {
      const scope = (event as CustomEvent<{ root?: HTMLElement }>).detail?.root;
      if (!scope) return;
      let changed = false;
      for (const heading of [
        ...(scope.matches("[data-rich-heading]") ? [scope] : []),
        ...scope.querySelectorAll<HTMLElement>("[data-rich-heading]"),
      ]) {
        if (members.has(heading)) continue;
        changed = true;
        members.add(heading);
        headings.push(heading);
        if (heading.dataset.richHeadingReady === "1") trackMounted(heading);
      }
      if (!changed) return;
      headings.sort((left, right) =>
        left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : left === right ? 0 : 1,
      );
      foldsChanged();
    },
    { signal: lifetime.signal },
  );
  contentWrap.addEventListener(
    "airi:content-evicting",
    (event) => {
      const scope = (event as CustomEvent<{ root?: HTMLElement }>).detail?.root;
      if (!scope) return;
      const removed = new Set(
        [
          ...(scope.matches("[data-rich-heading]") ? [scope] : []),
          ...scope.querySelectorAll<HTMLElement>("[data-rich-heading]"),
        ].filter((heading) => members.has(heading)),
      );
      if (!removed.size) return;
      for (const heading of removed) {
        jobs.get(heading)?.abort();
        jobs.delete(heading);
        mounts.delete(heading);
        members.delete(heading);
        forgetFailure(heading);
        observed.delete(heading);
        near.unobserve(heading);
        far.unobserve(heading);
        pinned.delete(heading);
        fallbacks.delete(heading);
      }
      let count = 0;
      for (const heading of headings) if (!removed.has(heading)) headings[count++] = heading;
      headings.length = count;
      foldsChanged();
    },
    { signal: lifetime.signal },
  );
  addEventListener(
    "beforeprint",
    () => {
      printing = true;
      headings.forEach((heading) => {
        void mount(heading).catch(
          (error) => !lifetime.signal.aborted && console.error("[rich headings]", error),
        );
      });
    },
    { signal: lifetime.signal },
  );
  addEventListener(
    "afterprint",
    () => {
      printing = false;
    },
    { signal: lifetime.signal },
  );
  const dispose = () => {
    lifetime.abort();
    delete marker.dataset.headingUnavailable;
    notice?.remove();
    failed.clear();
    if (frame) cancelAnimationFrame(frame);
    size.disconnect();
    near.disconnect();
    far.disconnect();
    index.dispose();
    observed.clear();
    members.clear();
    headings.length = 0;
  };
  addEventListener(
    "airi:reader-surface",
    () => {
      queue();
      if (activeReadingSurface() !== "document") hideNotice();
      void retryHeadings();
    },
    { signal: lifetime.signal },
  );
  addEventListener(
    "pagehide",
    (event) => {
      if (!event.persisted) dispose();
    },
    { signal: lifetime.signal },
  );

  const warmViewport = async (target?: Element | null) => {
    if (!headings.length) return;
    index.invalidate(true);
    const limit = innerHeight * (target ? 3 : 1);
    const top = target?.isConnected ? target.getBoundingClientRect().top : 0;
    const ready = index
      .range(top, top + limit)
      .filter((box) => box.height)
      .map((box) => box.element);
    // Read geometry before mounting. A failed decoration already reports its
    // status and leaves the resident text and heading anchor in place.
    await Promise.allSettled(ready.map((heading) => mount(heading)));
  };
  return { warmViewport, dispose };
}
