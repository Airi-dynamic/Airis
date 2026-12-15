import {
  logicalReadingMap,
  type PreparedLogicalMapFragment,
  type PreparedLogicalNativeUpdate,
} from "./logical-reading-map";
import { LOGICAL_MAP_ROWS, type LogicalMapRow, type LogicalGeometry } from "../logical-geometry";
import type { LiveProvider, Row } from "../../minimap/minimap-live";
import { logicalMinimapOverview } from "../../minimap/minimap-logical-overview";
import { logicalMinimapCold } from "../../minimap/tiles/minimap-logical-cold";
import { coveredMinimapSpan } from "../../minimap/minimap-overview";
import { scrollTargetId } from "../../reading/layout/scroll-target-id";

type Chunk = Row & LogicalMapRow;
type Request = { from: number; to: number; geometry: string };

/** Camera metadata and native chunks both come from the reader's paged
 * layout. No mounted-placeholder scan, all-row index or transport expansion
 * belongs to this adapter. The ordinary map host owns fragment eviction. */
export function logicalMinimapSource(
  signal: AbortSignal,
  invalidate: () => void,
  stage: HTMLElement,
): LiveProvider {
  const source = logicalReadingMap()!,
    article = document.querySelector<HTMLElement>("article[data-logical-window]")!,
    documentScrollTarget = scrollTargetId(document.getElementById("content-wrap") ?? article),
    cold = logicalMinimapCold(source, signal, invalidate),
    pixels = logicalMinimapOverview(source, article, signal, invalidate, cold.fontCompletionAccounted),
    coldCanvas = document.createElement("canvas"),
    trace = new URL(location.href).searchParams.has("reader-timing");
  let current = source.snapshot(),
    mapHeight = 1,
    coldNeeded = false,
    overviewPending = false,
    transitionPixels = false,
    missingRegions: { from: number; to: number }[] | undefined,
    rows: Chunk[] = [],
    positions = new Map<string, Chunk>(),
    loaded: Request | undefined,
    wanted: Request | undefined,
    reading: Request | undefined,
    pending: AbortController | undefined,
    frame = 0,
    gesture: LogicalGeometry | undefined,
    decoration: { profile: unknown; value: unknown } | undefined;
  const pendingNative = new Set<() => void>();
  const nativeStageReady = () => stage.isConnected && stage.getClientRects().length > 0;
  const flushNative = () => {
    if (!nativeStageReady()) return;
    for (const resume of [...pendingNative]) {
      pendingNative.delete(resume);
      resume();
    }
  };
  const waitForNativeStage = (lifetime: AbortSignal) => {
    lifetime.throwIfAborted();
    if (nativeStageReady()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const resume = () => {
          lifetime.removeEventListener("abort", abort);
          resolve();
        },
        abort = () => {
          pendingNative.delete(resume);
          reject(lifetime.reason);
        };
      pendingNative.add(resume);
      lifetime.addEventListener("abort", abort, { once: true });
    });
  };
  const mirrors = new Map<string, PreparedLogicalMapFragment>(),
    retained = new Map<
      string,
      {
        fragment: PreparedLogicalMapFragment;
        row: Chunk | undefined;
        task: AbortController;
        ready: boolean;
        settled: Promise<boolean>;
      }
    >();
  const nativeCandidates = new WeakMap<
    PreparedLogicalMapFragment,
    {
      task: AbortController;
      settled: Promise<boolean>;
    }
  >();
  // These plans borrow only the runtime's finite retained band. All async state
  // and placement reads begin alongside the canonical reader draft; native
  // writes are held until the same commit that publishes its body.
  source.onPrepareNative((draft, caller) => {
    if (!mirrors.size) return { prepare() {}, commit() {}, release() {} };
    const task = new AbortController(),
      lifetime = AbortSignal.any([signal, task.signal]),
      abort = () => task.abort(),
      items = [...mirrors].map(([id, fragment]) => {
        // A new draft takes over this same retained native consumer. Retire
        // its previous item as well as replacing the WeakMap registration.
        nativeCandidates.get(fragment)?.task.abort();
        let resolve!: (ready: boolean) => void;
        const settled = new Promise<boolean>((done) => {
            resolve = done;
          }),
          itemTask = new AbortController(),
          itemSignal = AbortSignal.any([lifetime, itemTask.signal]),
          candidate = { task: itemTask, settled };
        nativeCandidates.set(fragment, candidate);
        return {
          id,
          fragment,
          candidate,
          itemSignal,
          resolve,
          state: fragment.prepareNative(draft, itemSignal).catch((error) => {
            if (!lifetime.aborted && error?.name !== "AbortError")
              console.error("地图原生状态预备未完成", error);
            return null;
          }),
          update: undefined as PreparedLogicalNativeUpdate | null | undefined,
          finished: false,
        };
      });
    caller.addEventListener("abort", abort, { once: true });
    if (caller.aborted) task.abort();
    let committed = false,
      version = 0,
      profile = "",
      geometry = "";
    const finish = (item: (typeof items)[number], ready: boolean) => {
      if (item.finished) return;
      item.finished = true;
      item.resolve(ready);
      if (items.every((candidate) => candidate.finished)) task.abort();
    };
    const apply = () => {
      if (!committed) return;
      // The IDE hides the document map. Its zero-layout shadow stage cannot
      // validate retained native boxes; keep this committed plan until its
      // next real visible snapshot can perform the original checks.
      if (!nativeStageReady()) {
        pendingNative.add(apply);
        return;
      }
      pendingNative.delete(apply);
      const started = performance.now(),
        available = items.filter((item) => !item.finished && item.update !== undefined),
        valid =
          !lifetime.aborted &&
          source.snapshot().profile === profile &&
          source.snapshot().geometry === geometry,
        attached: typeof items = [];
      if (!valid) {
        if (trace && available.length)
          console.debug(
            "[map native]",
            JSON.stringify({
              phase: "draft-retired",
              count: available.length,
              sameProfile: source.snapshot().profile === profile,
              sameGeometry: source.snapshot().geometry === geometry,
              aborted: lifetime.aborted,
            }),
          );
        for (const item of available) finish(item, false);
        return;
      }
      try {
        // Validate every computed environment before changing any mirror DOM.
        // Interleaving this read with attach would force one layout per unit.
        const eligible = available.map(
          (item) => !!item.update && !item.itemSignal.aborted && item.update.validate(),
        );
        for (let index = 0; index < available.length; index++) {
          const item = available[index];
          if (!eligible[index]) {
            finish(item, false);
            continue;
          }
          attached.push(item);
          item.update!.attach(stage);
        }
        const measurements = attached.map((item) => item.update!.measure());
        // Keep writes, measurements and restores separate so all held native
        // mirrors share one browser layout rather than forcing one per unit.
        for (let index = 0; index < attached.length; index++) {
          const item = attached[index],
            ready = measurements[index];
          item.update!.restore(ready ? profile : undefined);
          finish(item, ready);
        }
      } catch (error) {
        if (!lifetime.aborted && (error as Error)?.name !== "AbortError")
          console.error("地图原生片段提交未完成", error);
      } finally {
        for (const item of attached) {
          item.update!.restore();
          if (!item.finished) finish(item, false);
        }
        if (trace && available.length)
          console.debug(
            "[map native]",
            JSON.stringify({
              phase: "draft-commit",
              count: available.length,
              measured: attached.length,
              pending: items.filter((item) => !item.finished).length,
              totalMs: performance.now() - started,
            }),
          );
      }
    };
    lifetime.addEventListener(
      "abort",
      () => {
        pendingNative.delete(apply);
        for (const item of items) finish(item, false);
      },
      { once: true },
    );
    for (const item of items) {
      const abort = () => finish(item, false);
      item.itemSignal.addEventListener("abort", abort, { once: true });
      if (item.itemSignal.aborted) abort();
    }
    return {
      prepare(projection) {
        const revision = ++version,
          placed = projection.fork();
        geometry = placed.snapshot().digest;
        for (const item of items) {
          item.update = undefined;
          void item.state
            .then((state) => state?.place(placed, item.itemSignal) ?? null)
            .then((update) => {
              if (version !== revision || item.finished) return;
              item.update = update;
              apply();
            })
            .catch((error) => {
              if (version !== revision || item.finished) return;
              item.update = null;
              if (!lifetime.aborted && error?.name !== "AbortError")
                console.error("地图原生片段预备未完成", error);
              apply();
            });
        }
      },
      commit(nextProfile) {
        caller.removeEventListener("abort", abort);
        profile = nextProfile;
        committed = true;
        apply();
      },
      release() {
        caller.removeEventListener("abort", abort);
        if (!committed) task.abort();
      },
    };
  }, signal);
  const restoreRetainedRows = () => {
    for (const { fragment, ready, row } of retained.values()) {
      if (!ready || !row || fragment.profile !== current.profile) continue;
      const placed = { ...row, top: fragment.top, height: fragment.height };
      positions.set(placed.id, placed);
      rows.push(placed);
    }
    rows.sort((left, right) => left.top - right.top);
  };
  const releaseRetained = (id: string) => {
    const previous = retained.get(id);
    if (!previous) return;
    retained.delete(id);
    previous.task.abort();
    previous.fragment.dispose();
  };
  const own = (id: string, fragment: PreparedLogicalMapFragment) => {
    const dispose = fragment.dispose;
    fragment.dispose = () => {
      if (mirrors.get(id) === fragment) mirrors.delete(id);
      if (retained.get(id)?.fragment === fragment) fragment.element.remove();
      else {
        nativeCandidates.get(fragment)?.task.abort();
        nativeCandidates.delete(fragment);
        dispose();
      }
    };
    mirrors.set(id, fragment);
    return fragment;
  };
  const takeRetained = (id: string) => {
    const previous = retained.get(id);
    if (!previous?.ready || previous.fragment.profile !== current.profile) return null;
    retained.delete(id);
    mirrors.set(id, previous.fragment);
    nativeCandidates.delete(previous.fragment);
    return previous.fragment;
  };
  const retainNative = (profile: string) => {
    for (const id of retained.keys()) releaseRetained(id);
    // Only the runtime's current finite mirror band survives a state change.
    // Reconcile ready units independently, so one opened Context needing new
    // source cannot hide unrelated current native pictures.
    for (const [id, fragment] of mirrors) {
      const candidate = nativeCandidates.get(fragment),
        task = candidate?.task ?? new AbortController(),
        lifetime = AbortSignal.any([signal, task.signal]),
        row = positions.get(id),
        alreadyCurrent = fragment.profile === profile,
        previous = { fragment, row, task, ready: alreadyCurrent, settled: Promise.resolve(alreadyCurrent) };
      retained.set(id, previous);
      if (alreadyCurrent) continue;
      previous.settled = (
        candidate?.settled ??
        waitForNativeStage(lifetime).then(() => fragment.reconcileNative(stage, lifetime))
      )
        .then((ready) => {
          if (retained.get(id) !== previous) return false;
          previous.ready = ready;
          if (!ready) releaseRetained(id);
          else if (row && fragment.profile === current.profile) {
            // The stable group is already known and this native unit has just
            // measured its current placement. Publish that finite ready unit
            // immediately; a separate whole-camera directory read must not
            // hide it until unrelated missing groups have been enumerated.
            const placed = { ...row, top: fragment.top, height: fragment.height };
            positions.set(id, placed);
            rows = rows.filter((candidate) => candidate.id !== id);
            rows.push(placed);
            rows.sort((left, right) => left.top - right.top);
          }
          invalidate();
          return ready;
        })
        .catch((error) => {
          const cancelled = lifetime.aborted;
          if (retained.get(id) === previous) releaseRetained(id);
          if (!cancelled && error?.name !== "AbortError") console.error("地图原生片段更新未完成", error);
          invalidate();
          return false;
        });
    }
    mirrors.clear();
  };
  const wrap = (row: LogicalMapRow): Chunk => ({
    ...row,
    id: "logical-map-" + row.group,
    bootstrapReady: () => retained.get("logical-map-" + row.group)?.ready === true,
    index: row.group,
    root: article,
    gap: 0,
  });
  const covers = (request: Request | undefined, from: number, to: number) =>
    request?.geometry === current.geometry && request.from <= from && request.to >= to;
  const band = (from: number, to: number): [number, number] => {
    // Distant cameras use pixels. A missing image may prepare nearby native
    // content without turning its metadata query into an all-document walk.
    const span = Math.max(current.viewportHeight, mapHeight / 0.05) * 4;
    if (to - from > span) {
      const center = current.viewportTop + current.viewportHeight / 2;
      from = Math.max(0, Math.min(current.total - span, center - span / 2));
      to = Math.min(current.total, from + span);
    }
    return [Math.max(0, from), Math.min(current.total, to)];
  };
  const request = (from: number, to: number) => {
    if (covers(loaded, from, to) || covers(reading, from, to)) return;
    // A neighbouring camera still consumes this finite source band. Ordinary
    // reader measurements can change its placement while edge descriptors
    // are loading; finish those shared facts rather than restarting them at
    // every global geometry revision. Distant cameras and profile changes
    // retain the existing cancellation boundary.
    if (reading && pending && !pending.signal.aborted && reading.from < to && reading.to > from) return;
    // Coalesce nearby camera/scroll bands only. A fast jump supersedes the
    // previous location instead of reading the entire interval between them.
    if (wanted?.geometry === current.geometry && wanted.from <= to && wanted.to >= from)
      [from, to] = band(Math.min(from, wanted.from), Math.max(to, wanted.to));
    wanted = { from, to, geometry: current.geometry };
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const range = wanted!;
      wanted = undefined;
      pending?.abort();
      const controller = new AbortController(),
        lifetime = AbortSignal.any([signal, controller.signal]),
        geometry = source.geometry(),
        profile = current.profile;
      pending = controller;
      reading = range;
      void (async () => {
        try {
          const next = new Map<number, Chunk>(),
            available = new Map(rows.map((row) => [row.id, row])),
            directory = geometry.directory(),
            layout = geometry.source.layout!,
            buckets: number[] = [];
          let previous = -1;
          for await (const row of directory.byExtent(range.from, range.to, lifetime)) {
            const bucket = Math.floor(row.ordinal / LOGICAL_MAP_ROWS);
            if (bucket === previous) continue;
            previous = bucket;
            buckets.push(bucket);
          }
          const placedEdges = async (bucket: number, directory: ReturnType<LogicalGeometry["directory"]>) => {
              let first: { ordinal: number; start: number } | undefined,
                last: { ordinal: number; start: number; extent: number } | undefined;
              for await (const row of directory.range(
                bucket * LOGICAL_MAP_ROWS,
                Math.min(layout.root.count, (bucket + 1) * LOGICAL_MAP_ROWS),
                lifetime,
              )) {
                if (!row.extent) continue;
                first ??= row;
                last = row;
              }
              return first && last ? { first, last, geometry: directory.root.digest } : null;
            },
            place = async (bucket: number) => {
              let edges = await placedEdges(bucket, source.geometry().directory());
              while (edges) {
                const { first, last } = edges,
                  // These two immutable source edges, not their Y positions,
                  // define this native mirror's complete map row.
                  [begin, end] = await Promise.all([
                    layout.get(first.ordinal, lifetime),
                    first.ordinal === last.ordinal ? undefined : layout.get(last.ordinal, lifetime),
                  ]),
                  placed = source.geometry().directory();
                lifetime.throwIfAborted();
                if (source.snapshot().profile !== profile) return null;
                if (placed.root.digest !== edges.geometry) {
                  const latest = await placedEdges(bucket, placed);
                  if (!latest) return null;
                  edges = latest;
                  // A newly observed zero row can move an edge within this
                  // same bounded bucket. Resolve only the changed source edge.
                  if (first.ordinal !== latest.first.ordinal || last.ordinal !== latest.last.ordinal)
                    continue;
                }
                const current = edges;
                return wrap({
                  group: bucket,
                  from: begin.from,
                  to: (end ?? begin).to,
                  top: current.first.start,
                  height: current.last.start + current.last.extent - current.first.start,
                });
              }
              return null;
            },
            work = buckets.values(),
            jobs = Array.from({ length: Math.min(4, buckets.length) }, async () => {
              for (const bucket of work) {
                const completed = await place(bucket);
                lifetime.throwIfAborted();
                if (!completed || source.snapshot().profile !== profile) continue;
                next.set(bucket, completed);
                available.set(completed.id, completed);
                // Available local content may start preparing before distant
                // metadata finishes. Whole-camera ready still waits below.
                rows = [...available.values()].sort((left, right) => left.top - right.top);
                positions = new Map(rows.map((row) => [row.id, row]));
                invalidate();
              }
            });
          await Promise.all(jobs);
          lifetime.throwIfAborted();
          if (source.snapshot().profile !== profile) return;
          rows = [...next.values()].sort((left, right) => left.top - right.top);
          positions = new Map(rows.map((row) => [row.id, row]));
          // A changing placement may expose more source at the current
          // camera. This completed query certifies only its original root;
          // the next demand can fill that frontier without losing these rows.
          loaded = range;
          invalidate();
        } catch (error) {
          if (!lifetime.aborted) {
            controller.abort();
            console.error("地图范围读取失败", error);
          }
        } finally {
          if (pending === controller) {
            pending = undefined;
            reading = undefined;
          }
        }
      })();
    });
  };
  signal.addEventListener(
    "abort",
    () => {
      cancelAnimationFrame(frame);
      pending?.abort();
      for (const id of retained.keys()) releaseRetained(id);
    },
    { once: true },
  );
  return {
    id: "document",
    reuseLayout: false,
    preparationProgress: () => cold.progress(),
    async prepareTransition(next, camera, lifetime) {
      const prepared = await cold.prepareTransition(next, camera, pixels.environment(), lifetime);
      if (!prepared) return null;
      return {
        validate: () => prepared.validate(),
        commit() {
          prepared.commit();
          transitionPixels = true;
          invalidate();
        },
        release: () => prepared.release(),
      };
    },
    invalidateProjection(placementOnly = false) {
      const next = source.snapshot();
      if (next.profile !== current.profile) retainNative(next.profile);
      current = next;
      cancelAnimationFrame(frame);
      frame = 0;
      pending?.abort();
      if (!placementOnly) pixels.invalidateProjection();
      rows = [];
      positions.clear();
      restoreRetainedRows();
      loaded = wanted = reading = undefined;
      decoration = undefined;
      missingRegions = undefined;
    },
    snapshot(width, height) {
      flushNative();
      const next = source.snapshot();
      if (next.profile !== current.profile) {
        retainNative(next.profile);
        rows = [];
        positions.clear();
        current = next;
        restoreRetainedRows();
        loaded = undefined;
        wanted = undefined;
        cancelAnimationFrame(frame);
        frame = 0;
        pending?.abort();
        reading = undefined;
      }
      current = next;
      // Typography controls can commit CSS before the reader's new native
      // window. Do not combine those controls with the former logical profile.
      if (next.presentationReady) pixels.update(next);
      mapHeight = height;
      return next.total
        ? {
            ...next,
            provider: "document",
            sourceIdentity: article,
            scrollTargetId: documentScrollTarget,
            width,
            height,
          }
        : null;
    },
    overview(from = 0, to = current.total) {
      overviewPending = false;
      missingRegions = undefined;
      if (!current.presentationReady) {
        overviewPending = !pixels.coldRequired();
        coldNeeded = true;
        return null;
      }
      const profile = pixels.overview(from, to),
        holes = pixels.holes(from, to);
      overviewPending = !pixels.coldRequired() && holes === undefined;
      coldNeeded = pixels.coldRequired() || transitionPixels;
      if (!profile || !holes) return null;
      transitionPixels = false;
      coldNeeded = pixels.coldRequired();
      if (!holes.length) return profile;
      // Baseline pixels keep their authored source coordinates. Only changed
      // owners need current native paint, including holes outside the reader.
      missingRegions = holes;
      coldNeeded = true;
      if (decoration?.profile !== profile)
        decoration = {
          profile,
          value: {
            ...profile,
            native: [
              ...new Set(holes.map((hole) => "logical-map-" + Math.floor(hole.ordinal / LOGICAL_MAP_ROWS))),
            ],
          },
        };
      return decoration!.value;
    },
    pendingOverview: () => overviewPending,
    paintMissing(canvas, camera, interactive, background, native) {
      if (!current.presentationReady || !coldNeeded) {
        cold.cancel();
        return background ?? null;
      }
      // The native mirror is the first/near picture, using the same prepared
      // reading DOM without serializing it into an SVG on the reader thread.
      // Cold pixels cover only the remaining distant camera, once that picture
      // is usable. A new native gap takes priority over background capture.
      const regions = (missingRegions ?? [camera]).flatMap(({ from, to }) =>
          native && native.to > native.from
            ? [
                { from, to: Math.min(to, native.from) },
                { from: Math.max(from, native.to), to },
              ].filter((part) => part.to > part.from)
            : [{ from, to }],
        ),
        nativeReady =
          !native ||
          native.to <= native.from ||
          coveredMinimapSpan(native, [...(background?.coverage ?? []), ...native.coverage]) >=
            native.to - native.from;
      if (!regions.length) {
        cold.cancel();
        return background ?? null;
      }
      const painted = cold.paint(
        coldCanvas,
        camera,
        pixels.environment(),
        interactive,
        regions,
        nativeReady && !interactive,
      );
      if (!painted) return background ? { ...background, complete: false } : null;
      const dpr = devicePixelRatio || 1,
        width = Math.ceil(camera.width * dpr),
        height = Math.ceil(camera.height * dpr);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      const context = canvas.getContext("2d")!;
      context.setTransform(1, 0, 0, 1, 0, 0);
      if (!background) context.clearRect(0, 0, width, height);
      context.save();
      context.beginPath();
      for (const { from, to } of painted.coverage)
        context.rect(0, (from - camera.from) * camera.scale * dpr, width, (to - from) * camera.scale * dpr);
      context.clip();
      context.clearRect(0, 0, width, height);
      context.drawImage(coldCanvas, 0, 0);
      context.restore();
      const coverage = [...(background?.coverage ?? []), ...painted.coverage];
      return { coverage, complete: coveredMinimapSpan(camera, coverage) >= camera.to - camera.from };
    },
    range(from, to, required) {
      if (required && loaded?.geometry === current.geometry && [...required].every((id) => positions.has(id)))
        return rows.filter((row) => required.has(row.id) && row.top < to && row.top + row.height > from);
      [from, to] = band(from, to);
      request(from, to);
      return rows.filter((row) => row.top < to && row.top + row.height > from);
    },
    ready(from, to, required) {
      if (required)
        return loaded?.geometry === current.geometry && [...required].every((id) => positions.has(id));
      [from, to] = band(from, to);
      // The reader may commit a window without changing its geometry. Its
      // transaction revision alone must not invalidate this authenticated band.
      return covers(loaded, from, to);
    },
    presentationRow(root) {
      if (!(root instanceof HTMLElement)) return;
      const key = root.dataset.logicalNode;
      if (!key) return;
      for (const [id, fragment] of mirrors) {
        if (!fragment.content?.querySelector(`[data-logical-node="${key}"]`)) continue;
        const row = positions.get(id);
        if (row) return { ...row, root };
      }
    },
    invalidatePresentation(root) {
      if (!(root instanceof HTMLElement)) return;
      const key = root.dataset.logicalNode;
      if (!key) return;
      for (const [id, fragment] of mirrors)
        if (fragment.content?.querySelector(`[data-logical-node="${key}"]`)) return id;
    },
    position: (id) => positions.get(id)?.top ?? mirrors.get(id)?.top,
    row: (id) => positions.get(id),
    bootstrap(row) {
      return takeRetained(row.id);
    },
    async prepare(row, lifetime) {
      const previous = retained.get(row.id);
      if (previous) {
        await previous.settled;
        lifetime.throwIfAborted();
        const reused = takeRetained(row.id);
        if (reused) return reused;
      }
      // A live picture can commit one complete map row before distant native
      // owners settle. The reader's explicit range path supplies its actual
      // ancestor/margin neighbours without expanding it to a cold pixel bucket.
      // Cold raster owners keep their separate four-group sampling boundary.
      const chunk = row as Chunk,
        fragment = own(row.id, await source.prepareRange({ from: chunk.from, to: chunk.to }, lifetime));
      const placed = positions.get(row.id);
      if (placed) {
        placed.top = fragment.top;
        placed.height = fragment.height;
      }
      return fragment;
    },
    begin() {
      source.cancelNavigation();
      gesture = source.geometry();
    },
    end() {
      gesture = undefined;
    },
    navigate(center, _final, surface) {
      const edge =
        center <= surface.viewportHeight / 2
          ? "start"
          : center >= surface.total - surface.viewportHeight / 2
            ? "end"
            : undefined;
      void source.navigate(center, gesture, edge).catch((error) => {
        if (!signal.aborted && error?.name !== "AbortError") console.error("地图导航未完成", error);
      });
    },
  };
}
