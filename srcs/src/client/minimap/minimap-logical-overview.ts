import type { LogicalReadingMap } from "../logical/map/logical-reading-map";
import { LogicalRangeCache, type LogicalRange, type LogicalRangeRef } from "../logical/logical-range";
import { readLogicalStatePage } from "../logical/state/logical-state-store";
import { nativeMinimapRange } from "./capture/minimap-native-range";
import { minimapProfileChanges } from "./tiles/minimap-profile-selection.mjs";
import { readLiveProfiles } from "./minimap-prepared";
import { minimapAuthorEnvironment, minimapPublicationBindings } from "./capture/minimap-environment";
import {
  readingFontSignature,
  readingFontEnvironment,
  readingLiveCss,
  readingStylesheetIdentity,
} from "../reading/windows/reading-render-native";
import { observeMinimapCssEnvironment } from "./capture/minimap-css-environment";
import { readingComponentScales } from "../reading/layout/reading-presentation";
import { nativeFontEnvironment } from "../figures/measurement/native-font-environment";

type Geometry = { key?: string; ordinal?: number };
type Segment = { from: number; to: number; sourceFrom: number };
type Hole = { from: number; to: number; ordinal: number; count: number };
type Projection = { segments: Segment[]; holes: Hole[] };

/** Compare only changed geometry paths intersecting this camera. Unchanged
 * immutable subtrees translate as a unit, including their native whitespace.
 * A changed row stays a hole; equal aggregate heights alone prove nothing. */
type Read = { directory: LogicalRange<Geometry> | LogicalRange<null>; ref: LogicalRangeRef };
type GeometryPage = import("../logical/logical-range").LogicalRangePage<Geometry>;
type Page = GeometryPage | import("../logical/logical-range").LogicalRangePage<null>;
type Traversal<T> = Generator<Read, T, Page>;
export function* projectMinimapGeometry(
  current: LogicalRange<Geometry>,
  native: LogicalRange<Geometry>,
  from: number,
  to: number,
  signal: AbortSignal,
  changed?: LogicalRange<null>,
): Traversal<Projection> {
  const segments: Segment[] = [],
    holes: Hole[] = [];
  const append = (start: number, end: number, sourceFrom: number) => {
    const last = segments.at(-1);
    if (last && last.to === start && last.sourceFrom + last.to - last.from === sourceFrom) last.to = end;
    else segments.push({ from: start, to: end, sourceFrom });
  };
  function* appearanceChanged(
    ref: LogicalRangeRef,
    ordinal: number,
    begin: number,
    end: number,
  ): Traversal<boolean> {
    if (!ref.extent || ordinal >= end || ordinal + ref.count <= begin) return false;
    if (begin <= ordinal && end >= ordinal + ref.count) return true;
    const page = yield { directory: changed!, ref };
    if (page.children) {
      for (const child of page.children) {
        if (yield* appearanceChanged(child, ordinal, begin, end)) return true;
        ordinal += child.count;
      }
    } else if (page.rows) {
      for (const row of page.rows) {
        if (ordinal >= begin && ordinal < end && row.extent) return true;
        ordinal++;
      }
    }
    return false;
  }
  function* corresponding(
    ordinal: number,
    count: number,
  ): Traversal<{ ref: LogicalRangeRef; top: number } | null> {
    let ref = native.root,
      offset = 0,
      top = 0;
    for (;;) {
      if (offset === ordinal && ref.count === count) return { ref, top };
      const page = (yield { directory: native, ref }) as GeometryPage;
      if (!page.children) return null;
      let found = false;
      for (const child of page.children) {
        if (ordinal >= offset && ordinal + count <= offset + child.count) {
          ref = child;
          found = true;
          break;
        }
        offset += child.count;
        top += child.extent;
      }
      if (!found) return null;
    }
  }
  function* originalRows(
    ref: LogicalRangeRef,
    ordinal: number,
    top: number,
    begin: number,
    end: number,
    hidden = false,
  ): Traversal<{ key: string | number | undefined; extent: number; top: number }[]> {
    if (ordinal >= end || ordinal + ref.count <= begin) return [];
    const page = (yield { directory: native, ref }) as GeometryPage;
    if (page.source) return yield* originalRows(page.source, ordinal, top, begin, end, true);
    const result: { key: string | number | undefined; extent: number; top: number }[] = [];
    if (page.children)
      for (const child of page.children) {
        result.push(...(yield* originalRows(child, ordinal, top, begin, end, hidden)));
        ordinal += child.count;
        if (!hidden) top += child.extent;
      }
    else
      for (const row of page.rows!) {
        if (ordinal >= begin && ordinal < end)
          result.push({
            key: row.value.key ?? row.value.ordinal ?? ordinal,
            extent: hidden ? 0 : row.extent,
            top,
          });
        ordinal++;
        if (!hidden) top += row.extent;
      }
    return result;
  }
  function* visit(ref: LogicalRangeRef, ordinal: number, top: number): Traversal<void> {
    signal.throwIfAborted();
    if (!ref.extent || top >= to || top + ref.extent <= from) return;
    const match = yield* corresponding(ordinal, ref.count);
    const changedHere = changed && (yield* appearanceChanged(changed.root, 0, ordinal, ordinal + ref.count));
    if (match?.ref.digest === ref.digest && !changedHere) {
      append(top, top + ref.extent, match.top);
      return;
    }
    const page = (yield { directory: current, ref }) as GeometryPage;
    if (page.children) {
      for (const child of page.children) {
        yield* visit(child, ordinal, top);
        ordinal += child.count;
        top += child.extent;
      }
      return;
    }
    if (!page.rows) return;
    // Only a corrected leaf's finite matching interval is materialized.
    const original = yield* originalRows(native.root, 0, 0, ordinal, ordinal + ref.count);
    for (let index = 0; index < page.rows.length; index++) {
      const row = page.rows[index],
        before = original[index];
      if (!before || before.key !== (row.value.key ?? row.value.ordinal ?? ordinal))
        throw Error("原生地图几何属于不同的逻辑排版");
      if (row.extent && top < to && top + row.extent > from) {
        if (
          before.extent === row.extent &&
          !(changedHere && (yield* appearanceChanged(changed!.root, 0, ordinal, ordinal + 1)))
        )
          append(top, top + row.extent, before.top);
        else holes.push({ from: top, to: top + row.extent, ordinal, count: 1 });
      }
      ordinal++;
      top += row.extent;
    }
  }
  yield* visit(current.root, 0, 0);
  return { segments, holes };
}
export function preparedMinimapProjection(
  traversal: Traversal<Projection>,
  missing?: (read: Read) => void,
): Projection | undefined {
  let next = traversal.next();
  while (!next.done) {
    const page = next.value.directory.peek(next.value.ref);
    if (!page) {
      missing?.(next.value);
      return;
    }
    next = traversal.next(page);
  }
  return next.value;
}
export async function prepareMinimapProjection(
  traversal: Traversal<Projection>,
  signal: AbortSignal,
): Promise<Projection> {
  let next = traversal.next();
  while (!next.done) next = traversal.next(await next.value.directory.page(next.value.ref, signal));
  return next.value;
}

/** The selected native profile holds roots, never all rows or a Fenwick tree.
 * Geometry adoption uses the reader's ordinary atomic reading transaction. */
export function logicalMinimapOverview(
  reader: LogicalReadingMap,
  article: HTMLElement,
  signal: AbortSignal,
  invalidate: () => void,
  coldFontCompletionAccounted?: (event: FontFaceSetLoadEvent, allowRegional?: boolean) => boolean,
) {
  const source = reader.geometry().source;
  // The reader adopts this very range/cache. Native geometry and its immutable
  // comparison frontier share one budget, separate from decoded text/owners.
  const geometryCache = new LogicalRangeCache();
  const trace = new URL(location.href).searchParams.has("reader-timing");
  let lastDiagnostic = "";
  const report = (reason: string, detail: object = {}) => {
    if (!trace) return;
    const value = JSON.stringify({ reason, ...detail });
    if (value !== lastDiagnostic) {
      lastDiagnostic = value;
      console.debug("[map native]", value);
    }
  };
  let fontEpoch = 0;
  const pendingFontFaces = new Set<FontFace>();
  let profiles = readLiveProfiles(),
    selected: any,
    selectedFontEnvironment: string | undefined,
    environmentIdentity = "",
    native: LogicalRange<{ key: string }> | undefined,
    observed = "",
    adopted = false,
    failed = false,
    appearance: Awaited<ReturnType<LogicalReadingMap["baselineAppearance"]>> | undefined,
    checkingAppearance: AbortController | undefined,
    pendingAppearance: string | undefined,
    adopting: AbortController | undefined,
    frame = 0,
    pending: AbortController | undefined,
    wanted: { geometry: string; mask: string; from: number; to: number } | undefined,
    loaded:
      { geometry: string; mask: string; from: number; to: number; value: any; holes: Hole[] } | undefined;
  const currentAppearance = () => {
    const snapshot = reader.snapshot();
    return appearance?.profile === snapshot.profile &&
      appearance.appearanceRevision === snapshot.appearanceRevision
      ? appearance.changed
      : undefined;
  };
  const cssEnvironment = observeMinimapCssEnvironment(
    readingLiveCss,
    () => {
      observed = "";
      adopting?.abort();
      pending?.abort();
      invalidate();
    },
    signal,
  );
  const profileTarget = (snapshot: ReturnType<LogicalReadingMap["snapshot"]>) => {
    const style = getComputedStyle(document.documentElement);
    return {
      width: snapshot.sourceWidth,
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      viewportCssWidth: visualViewport?.width ?? innerWidth,
      viewportCssHeight: visualViewport?.height ?? innerHeight,
      dpr: devicePixelRatio || 1,
      fontScale: Number(style.getPropertyValue("--font-scale")) || 1,
      ...readingComponentScales(),
      theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
      fontSignature: readingFontSignature(article),
      fontEnvironment: readingFontEnvironment(article),
      authorEnvironment: minimapAuthorEnvironment(),
      cssEnvironment: cssEnvironment(),
      stylesheet: readingStylesheetIdentity(),
      publicationBindings: minimapPublicationBindings(),
    };
  };
  for (const type of ["airi:reading-render-styles", "airi:typography-style-change"])
    addEventListener(
      type,
      () => {
        observed = "";
        adopting?.abort();
        pending?.abort();
        invalidate();
      },
      { signal },
    );
  const environment = new MutationObserver(() => {
    observed = "";
    invalidate();
  });
  environment.observe(document.documentElement, { attributes: true });
  environment.observe(document.body, { attributes: true });
  addEventListener(
    "airi:native-minimap-ready",
    () => {
      profiles = readLiveProfiles();
      observed = "";
      failed = false;
      invalidate();
    },
    { signal },
  );
  const fontCompletion = (event: FontFaceSetLoadEvent, deferred = false) => {
    // The published pixels were completed with their authenticated font
    // resources. Runtime readiness alone cannot change those bytes. Keep
    // their original strict profile and local FontFace descriptor identity;
    // a new face, changed stylesheet or changed metrics still invalidates.
    const baselineAccounted = Boolean(
      selected &&
      selectedFontEnvironment !== undefined &&
      selectedFontEnvironment === nativeFontEnvironment() &&
      minimapProfileChanges(selected.profile, profileTarget(reader.snapshot())) === 0,
    );
    const accounted =
      reader.fontCompletionAccounted(event) ||
      coldFontCompletionAccounted?.(event, !selected || baselineAccounted) ||
      baselineAccounted;
    if (!accounted) fontEpoch++;
    if (new URL(location.href).searchParams.has("reader-timing"))
      console.debug(
        "[map fonts]",
        JSON.stringify({
          time: performance.now(),
          deferred,
          accounted,
          completed: event.fontfaces.length,
          faces: event.fontfaces.slice(0, 8).map((face) => ({
            family: face.family,
            style: face.style,
            weight: face.weight,
            stretch: face.stretch,
            ranges: face.unicodeRange.slice(0, 160),
            rangeCharacters: face.unicodeRange.length,
          })),
        }),
      );
    if (!accounted) {
      observed = "";
      invalidate();
    }
  };
  const flushFontCompletion = () => {
    if (!pendingFontFaces.size || !article.getClientRects().length) return;
    const event = new FontFaceSetLoadEvent("loadingdone", { fontfaces: [...pendingFontFaces] });
    pendingFontFaces.clear();
    fontCompletion(event, true);
  };
  document.fonts.addEventListener(
    "loadingdone",
    (event) => {
      // The source surface hides the document. Its zero-width box cannot
      // validate a document profile; retain every real face until the next
      // visible update can use the actual width and all original checks.
      if (!article.getClientRects().length || pendingFontFaces.size) {
        for (const face of event.fontfaces) pendingFontFaces.add(face);
        flushFontCompletion();
      } else fontCompletion(event);
    },
    { signal },
  );
  const adopt = () => {
    if (!native || adopted || failed || adopting || frame || signal.aborted) return;
    const directory = native,
      profile = reader.snapshot().profile,
      author = minimapAuthorEnvironment(),
      css = cssEnvironment();
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (native !== directory || minimapAuthorEnvironment() !== author || cssEnvironment() !== css) {
        observed = "";
        invalidate();
        return;
      }
      const task = new AbortController(),
        lifetime = AbortSignal.any([signal, task.signal]);
      adopting = task;
      void reader
        .adoptGeometry(directory, profile, lifetime)
        .then(
          () => {
            if (!lifetime.aborted) adopted = true;
          },
          (error) => {
            if (!lifetime.aborted && error?.name !== "AbortError") {
              failed = true;
              console.error("原生地图几何采用失败", error);
            }
          },
        )
        .finally(() => {
          if (adopting === task) adopting = undefined;
          if (!signal.aborted) invalidate();
        });
    });
  };
  signal.addEventListener(
    "abort",
    () => {
      cancelAnimationFrame(frame);
      environment.disconnect();
      geometryCache.clear();
      pendingFontFaces.clear();
      adopting?.abort();
      checkingAppearance?.abort();
      pending?.abort();
    },
    { once: true },
  );
  return {
    update(snapshot: ReturnType<LogicalReadingMap["snapshot"]>) {
      flushFontCompletion();
      if (snapshot.profile !== observed) {
        observed = snapshot.profile;
        const target = profileTarget(snapshot),
          // Native capture may batch several reader groups into one fragment.
          // Public overview images and geometry retain source ordinals, so
          // capture batching is not part of their compatibility with a reader.
          next = profiles.find(
            (candidate) =>
              minimapProfileChanges(candidate.profile, target) === 0 &&
              candidate.logicalDocument === source.manifest.root &&
              candidate.logicalLayout === source.layout!.root.digest,
          );
        // Profile selection and cold pixels share the same native environment.
        // authorEnvironment already retains authored root selectors and inline
        // inheritance while reader lifecycle flags belong to their own state
        // transactions. Reintroducing every raw attribute here would retire
        // valid pixels on an unrelated busy, drag or source-panel update.
        environmentIdentity = JSON.stringify([target, fontEpoch]);
        if (next !== selected) {
          adopting?.abort();
          pending?.abort();
          selected = next;
          selectedFontEnvironment = next ? nativeFontEnvironment() : undefined;
          native = next
            ? nativeMinimapRange<{ key: string }>(next.geometry, {
                cache: geometryCache,
                localPage: readLogicalStatePage,
              })
            : undefined;
          adopted = false;
          failed = false;
          loaded = undefined;
          wanted = undefined;
        }
      }
      const appearanceKey = JSON.stringify([snapshot.profile, snapshot.appearanceRevision]);
      if (selected && !currentAppearance() && pendingAppearance !== appearanceKey) {
        checkingAppearance?.abort();
        {
          const task = new AbortController(),
            lifetime = AbortSignal.any([signal, task.signal]);
          checkingAppearance = task;
          pendingAppearance = appearanceKey;
          void reader
            .baselineAppearance(lifetime)
            .then((next) => {
              lifetime.throwIfAborted();
              const snapshot = reader.snapshot();
              if (
                snapshot.profile === next.profile &&
                snapshot.appearanceRevision === next.appearanceRevision
              )
                appearance = next;
              invalidate();
            })
            .catch((error) => {
              if (!lifetime.aborted) console.error("地图外观证明未完成", error);
            })
            .finally(() => {
              if (checkingAppearance === task) {
                checkingAppearance = undefined;
                pendingAppearance = undefined;
              }
            });
        }
      }
      adopt();
    },
    invalidateProjection() {
      cancelAnimationFrame(frame);
      frame = 0;
      adopting?.abort();
      checkingAppearance?.abort();
      pending?.abort();
      appearance = undefined;
      pendingAppearance = undefined;
      loaded = undefined;
      wanted = undefined;
      observed = "";
    },
    environment: () => environmentIdentity,
    coldRequired: () => !selected || failed || currentAppearance()?.root.extent === source.layout!.root.count,
    overview(from: number, to: number) {
      if (!selected || !adopted || !native) {
        report("profile", { matched: Boolean(selected), adopted, failed });
        return null;
      }
      const changed = currentAppearance();
      if (!changed || changed.root.extent === changed.root.count) {
        report("appearance", { proven: Boolean(changed), changed: changed?.root.extent });
        return null;
      }
      const geometry = reader.geometry(),
        root = geometry.snapshot();
      if (root.digest === native.root.digest && !changed.root.extent) {
        report("ready");
        return selected;
      }
      if (
        loaded?.geometry === root.digest &&
        loaded.mask === changed.root.digest &&
        loaded.from <= from &&
        loaded.to >= to
      ) {
        report("ready");
        return loaded.value;
      }
      const prepared = preparedMinimapProjection(
        projectMinimapGeometry(geometry.directory(), native, from, to, signal, changed),
        ({ ref }) => report("geometry-page", { file: ref.file, count: ref.count }),
      );
      if (prepared) {
        report("ready");
        loaded = {
          geometry: root.digest,
          mask: changed.root.digest,
          from,
          to,
          value: { ...selected, total: root.extent, segments: prepared.segments },
          holes: prepared.holes,
        };
        return loaded.value;
      }
      if (
        wanted?.geometry === root.digest &&
        wanted.mask === changed.root.digest &&
        wanted.from === from &&
        wanted.to === to
      )
        return null;
      pending?.abort();
      const task = new AbortController(),
        lifetime = AbortSignal.any([signal, task.signal]),
        request = { geometry: root.digest, mask: changed.root.digest, from, to },
        profile = selected;
      wanted = request;
      pending = task;
      void prepareMinimapProjection(
        projectMinimapGeometry(geometry.directory(), native, from, to, lifetime, changed),
        lifetime,
      )
        .then((projection) => {
          lifetime.throwIfAborted();
          loaded = {
            ...request,
            value: { ...profile, total: root.extent, segments: projection.segments },
            holes: projection.holes,
          };
          invalidate();
        })
        .catch((error) => {
          if (!lifetime.aborted) console.error("原生地图几何范围未完成", error);
        })
        .finally(() => {
          if (pending === task) pending = undefined;
        });
      return null;
    },
    holes(from: number, to: number): Hole[] | undefined {
      const root = reader.geometry().snapshot();
      const changed = currentAppearance();
      if (!changed) return;
      if (adopted && root.digest === native?.root.digest && !changed.root.extent) return [];
      if (
        loaded?.geometry === root.digest &&
        loaded.mask === changed.root.digest &&
        loaded.from <= from &&
        loaded.to >= to
      )
        return loaded.holes;
    },
  };
}
