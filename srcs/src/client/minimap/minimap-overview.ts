import { selectOverviewLevel } from "./tiles/minimap-overview-density.mjs";
import { createMinimapTileDecoder } from "./tiles/minimap-tile-decoder";
import { overviewIntervals } from "./tiles/minimap-overview-placement.mjs";
import type { MinimapRuntimeHost } from "./minimap-runtime-contract";
import type { MinimapTile } from "./tiles/minimap-tile-directory";
export type MinimapLayoutRow = {
  id: string;
  top: number;
  height: number;
  kind?: "heading" | "code" | "content" | "section";
};
export type MinimapNativeTilePlacement = {
  top: number;
  end?: number;
  height: number;
  imageTop?: number;
  imageSpan?: number;
  sourceTop?: number;
  sourceHeight?: number;
};
export type MinimapPaintCoverage = {
  coverage: { from: number; to: number }[];
  complete: boolean;
};
/** Coverage is in the current document coordinates, after source placement. */
export function coveredMinimapSpan(
  camera: { from: number; to: number },
  ranges: MinimapPaintCoverage["coverage"],
): number {
  let end = camera.from,
    covered = 0;
  for (const range of [...ranges].sort((a, b) => a.from - b.from)) {
    const from = Math.max(end, camera.from, range.from),
      to = Math.min(camera.to, range.to);
    if (to > from) {
      covered += to - from;
      end = to;
    }
  }
  return covered;
}
/** Published and locally derived tiers use the same owner/halo composition. */
export function drawMinimapNativeTile(
  context: CanvasRenderingContext2D,
  image: ImageBitmap,
  tile: MinimapNativeTilePlacement,
  range: { from: number; sourceFrom: number; sourceTo: number },
  camera: { from: number; scale: number; width: number },
) {
  const from = Math.max(tile.top, range.sourceFrom),
    to = Math.min(tile.end ?? tile.top + tile.height, range.sourceTo);
  if (to <= from) return;
  const imageTop = tile.imageTop ?? tile.top,
    imageSpan = tile.imageSpan ?? tile.height,
    sourceTop = tile.sourceTop ?? 0,
    sourceHeight = tile.sourceHeight ?? image.height;
  context.drawImage(
    image,
    0,
    sourceTop + ((from - imageTop) / imageSpan) * sourceHeight,
    image.width,
    ((to - from) / imageSpan) * sourceHeight,
    0,
    (range.from + from - range.sourceFrom - camera.from) * camera.scale,
    camera.width,
    (to - from) * camera.scale,
  );
}
function overviewPlans(profile: any, camera: any) {
  return overviewIntervals(profile, camera.from, camera.to).map((range: any) => {
    const source = range.variant === undefined ? profile : profile.variants?.[range.variant];
    return { range, source, level: selectOverviewLevel(source, camera, devicePixelRatio || 1) };
  });
}
type OverviewPlan = ReturnType<typeof overviewPlans>[number];
const sameDrawRange = (left: any, right: any) =>
  ["from", "to", "sourceFrom", "sourceTo"].every(
    (key) => Number.isFinite(left[key]) && left[key] === right[key],
  );
/** Decode ahead of presentation; paint is synchronous and shares the camera. */
export function createMinimapOverview(
  tiles: MinimapRuntimeHost["tiles"],
  parentSignal: AbortSignal,
  onReady?: () => void,
) {
  const lifetime = new AbortController(),
    signal = AbortSignal.any([parentSignal, lifetime.signal]);
  let warmedCamera: { profile: any; camera: any; key: string; displayKey?: string } | undefined;
  const directory = tiles.directory(signal, () => {
      if (warmedCamera) warm(warmedCamera.profile, warmedCamera.camera, warmedCamera.displayKey);
      onReady?.();
    }),
    decoder = createMinimapTileDecoder(signal),
    images = new Map<string, ImageBitmap>(),
    pending = new Set<string>(),
    seeding = new Set<string>();
  let bytes = 0;
  const queue = new Map<string, { tile: MinimapTile; visible: boolean }>();
  const failed = new Set<string>();
  type Draw = { tile: MinimapTile; range: any };
  type FramePlan = { range: any; level: any; identity: string | null; planned: boolean };
  type Frame = {
    profile: any;
    key: string;
    context?: string;
    camera: any;
    plans: FramePlan[];
    canvas: HTMLCanvasElement;
    draws: Draw[];
    deferred: Draw[];
    cursor: number;
    complete: boolean;
    planned: boolean;
    coverage: MinimapPaintCoverage["coverage"];
  };
  let frame: Frame | undefined,
    presentationFrame = 0,
    owner = "",
    frameValidated = false,
    restoredFrame = false;
  // These are the existing compositor surfaces, not another tile cache. Each
  // provider keeps exactly its own current camera; selecting another provider
  // never evicts it. Only that provider's next camera (its scroll) replaces it.
  const frames = new Map<string, Frame>();
  const releaseFrame = (value: Frame) => {
    value.canvas.width = value.canvas.height = 1;
  };
  const select = (id: string) => {
    if (id === owner) return;
    cancelAnimationFrame(presentationFrame);
    presentationFrame = 0;
    owner = id;
    frame = frames.get(id);
    // A decode may finish before the reader's next snapshot. Do not resume a
    // retained partial canvas until its current drawing permissions are proven.
    frameValidated = false;
    restoredFrame = !!frame;
    if (frame) {
      frames.delete(id);
      frames.set(id, frame);
    }
    warmedCamera = undefined;
    queue.clear();
    failed.clear();
  };
  const suspend = () => {
    cancelAnimationFrame(presentationFrame);
    presentationFrame = 0;
    frameValidated = false;
    restoredFrame = !!frame;
    warmedCamera = undefined;
    queue.clear();
  };
  const trim = () => {
    // Protect only the next finite composition step. A whole-page plan may
    // contain arbitrarily many tiles; it must never pin the image budget.
    const protectedImages = new Set<string>();
    let protectedBytes = 0;
    for (const draw of frame?.draws.slice(frame.cursor, frame.cursor + 2) ?? []) {
      const image = images.get(draw.tile.digest);
      if (!image || protectedImages.has(draw.tile.digest)) continue;
      const size = image.width * image.height * 4;
      if (protectedBytes + size > 8 * 1024 ** 2) continue;
      protectedImages.add(draw.tile.digest);
      protectedBytes += size;
    }
    while (bytes > 16 * 1024 ** 2 && images.size) {
      const disposable = [...images].find(([id]) => !protectedImages.has(id));
      if (!disposable) break;
      const [id, image] = disposable;
      bytes -= image.width * image.height * 4;
      image.close();
      images.delete(id);
    }
  };
  const initialImages = new WeakSet<HTMLImageElement>();
  const seed = async (image: HTMLImageElement) => {
    const id = image.dataset.nativeFitImage!;
    if (
      signal.aborted ||
      images.has(id) ||
      seeding.has(id) ||
      !image.dataset.nativeFitDecoded ||
      !matchMedia(image.dataset.nativeFitMedia!).matches ||
      image.naturalWidth !== image.width ||
      image.naturalHeight !== image.height
    )
      return;
    seeding.add(id);
    try {
      const bitmap = await createImageBitmap(image);
      if (signal.aborted || images.has(id)) {
        bitmap.close();
        return;
      }
      images.set(id, bitmap);
      bytes += bitmap.width * bitmap.height * 4;
      advanceFrame();
      trim();
      onReady?.();
    } catch {
      /* A changing picture source falls back to the immutable tile decoder. */
    } finally {
      seeding.delete(id);
    }
  };
  const seedInitialImages = () => {
    for (const image of document.querySelectorAll<HTMLImageElement>("img[data-native-fit-image]")) {
      if (initialImages.has(image)) continue;
      initialImages.add(image);
      void seed(image);
      image.addEventListener(
        "load",
        () => {
          void image.decode().then(
            () => {
              image.dataset.nativeFitDecoded = "1";
              void seed(image);
            },
            () => {},
          );
        },
        { signal },
      );
      if (!image.dataset.nativeFitDecoded && matchMedia(image.dataset.nativeFitMedia!).matches)
        void image.decode().then(
          () => {
            image.dataset.nativeFitDecoded = "1";
            void seed(image);
          },
          () => {},
        );
    }
  };
  seedInitialImages();
  if (document.readyState === "loading")
    addEventListener("DOMContentLoaded", seedInitialImages, { once: true, signal });
  const enqueue = (tile: MinimapTile, visible = false) => {
    const id = tile.digest;
    if (signal.aborted || images.has(id) || pending.has(id) || failed.has(id)) return;
    const queued = queue.get(id);
    if (queued) {
      queued.visible ||= visible;
      return;
    }
    if (queue.size >= 64) {
      const optional = visible && [...queue].find(([, job]) => !job.visible);
      if (!optional) return;
      queue.delete(optional[0]);
    }
    queue.set(id, { tile, visible });
  };
  const pump = () => {
    while (pending.size < 2 && queue.size && !signal.aborted) {
      let id = frameValidated ? frame?.draws[frame.cursor]?.tile.digest : undefined;
      if (!id || !queue.has(id)) {
        id = queue.keys().next().value!;
        for (const [key, job] of queue) {
          if (!job.visible) continue;
          id = key;
          break;
        }
      }
      const { tile } = queue.get(id)!;
      queue.delete(id);
      void load(tile);
    }
  };
  async function load(tile: MinimapTile) {
    if (images.has(tile.digest) || pending.has(tile.digest) || pending.size >= 2) return;
    pending.add(tile.digest);
    try {
      const inline = document.getElementById("reading-live-" + tile.digest);
      const image =
        inline && crypto.subtle
          ? await decoder.decodeEmbedded(inline.textContent ?? "", tile.digest)
          : await decoder.decode(await tiles.read(tile, signal));
      if (signal.aborted) {
        image.close();
        return;
      }
      if (images.has(tile.digest)) {
        image.close();
        return;
      }
      images.set(tile.digest, image);
      bytes += image.width * image.height * 4;
      advanceFrame();
      trim();
      onReady?.();
    } catch (error) {
      if (!signal.aborted) {
        failed.add(tile.digest);
        console.warn("[minimap overview]", error);
      }
    } finally {
      pending.delete(tile.digest);
      advanceFrame();
      pump();
    }
  }
  function advanceFrame() {
    const current = frame;
    if (!current || !frameValidated || current.complete || signal.aborted) return;
    const started = performance.now(),
      initialCursor = current.cursor,
      context = current.canvas.getContext("2d")!;
    while (current.cursor < current.draws.length) {
      const operation = current.draws[current.cursor],
        image = images.get(operation.tile.digest);
      if (!image) {
        enqueue(operation.tile, true);
        current.deferred.push(operation);
        current.cursor++;
        continue;
      }
      drawMinimapNativeTile(context, image, operation.tile, operation.range, current.camera);
      const { tile, range } = operation,
        from = Math.max(tile.top, range.sourceFrom),
        to = Math.min(tile.end ?? tile.top + tile.height, range.sourceTo);
      if (to > from)
        current.coverage.push({
          from: range.from + from - range.sourceFrom,
          to: range.from + to - range.sourceFrom,
        });
      images.delete(operation.tile.digest);
      images.set(operation.tile.digest, image);
      current.cursor++;
      // Each draw clips its source halo to the tile's owned interval. Missing
      // intervals can wait while independent completed intervals are shown.
      // Yield a large combination instead of pinning all decoded atlases.
      if (
        current.cursor < current.draws.length &&
        current.cursor - initialCursor >= 32 &&
        performance.now() - started >= 4
      ) {
        if (!presentationFrame)
          presentationFrame = requestAnimationFrame(() => {
            presentationFrame = 0;
            advanceFrame();
            onReady?.();
          });
        pump();
        return;
      }
    }
    current.draws = current.deferred;
    current.deferred = [];
    current.cursor = 0;
    current.complete = current.planned && current.draws.length === 0;
    pump();
  }
  function resetFrame() {
    cancelAnimationFrame(presentationFrame);
    presentationFrame = 0;
    if (frame) releaseFrame(frame);
    frames.delete(owner);
    frame = undefined;
    frameValidated = false;
    restoredFrame = false;
    failed.clear();
  }
  const frameKey = (camera: any) =>
    [camera.from, camera.to, camera.scale, camera.width, camera.height, devicePixelRatio || 1].join("/");
  function acceptFrame(
    profile: any,
    camera: any,
    plans: OverviewPlan[],
    displayKey?: string,
  ): Frame | undefined {
    if (!frame || frame.key !== frameKey(camera) || frame.plans.length !== plans.length) return;
    // The clipped segments are the provider's existing appearance/hole mask.
    // A native exclusion without such a projection cannot authorize old pixels.
    if (
      profile.native?.length &&
      !Array.isArray(profile.segments) &&
      (restoredFrame || frame.profile !== profile || frame.context !== displayKey)
    )
      return;
    const levels: any[] = [];
    for (let at = 0; at < plans.length; at++) {
      const next = plans[at],
        previous = frame.plans[at];
      if (!sameDrawRange(previous.range, next.range)) return;
      if (previous.identity === null) {
        // Unproven inputs may finish their active preparation. They never
        // certify a retained frame across provider selection or a new wrapper.
        if (restoredFrame || frame.profile !== profile || frame.context !== displayKey) return;
        levels.push(previous.level);
        continue;
      }
      const level = next.source?.overviews?.find(
        (candidate: any) =>
          candidate.divisor === previous.level.divisor &&
          candidate.xDivisor === previous.level.xDivisor &&
          selectOverviewLevel({ ...next.source, overviews: [candidate] }, camera, devicePixelRatio || 1) &&
          directory.paintIdentity(candidate, next.range.sourceFrom, next.range.sourceTo) ===
            previous.identity,
      );
      if (!level) return;
      levels.push(level);
    }
    for (let at = 0; at < levels.length; at++) frame.plans[at].level = levels[at];
    frame.profile = profile;
    frameValidated = true;
    restoredFrame = false;
    return frame;
  }
  function planFrame(current: Frame) {
    for (const plan of current.plans) {
      if (plan.planned) continue;
      const tiles = directory.range(plan.level, plan.range.sourceFrom, plan.range.sourceTo, true);
      if (!tiles) continue;
      for (const tile of tiles) current.draws.push({ tile, range: plan.range });
      plan.planned = true;
    }
    current.planned = current.plans.every((plan) => plan.planned);
  }
  function paint(
    canvas: HTMLCanvasElement,
    profile: any,
    camera: any,
    displayKey?: string,
  ): MinimapPaintCoverage | null {
    if (!profile?.overviews?.length) {
      resetFrame();
      return null;
    }
    const dpr = devicePixelRatio || 1,
      key = frameKey(camera),
      plans = overviewPlans(profile, camera);
    let current = acceptFrame(profile, camera, plans, displayKey);
    if (!current) {
      resetFrame();
      if (!plans.length || plans.some((plan) => !plan.level)) return null;
      directory.setView(profile, camera);
      const prepared: FramePlan[] = [];
      for (const { range, level: desired, source } of plans) {
        // A finer decoded tier is still an exact source for downsampling.
        // Crossing a mip boundary must not suspend an otherwise ready gesture
        // merely because its new, coarser preferred tier has not decoded yet.
        const level =
          [...source.overviews].reverse().find((candidate) => {
            if (!selectOverviewLevel({ ...source, overviews: [candidate] }, camera, dpr)) return false;
            const tiles = directory.range(candidate, range.sourceFrom, range.sourceTo);
            return tiles?.every((tile) => images.has(tile.digest));
          }) ?? desired;
        prepared.push({
          range,
          level,
          identity: directory.paintIdentity(level, range.sourceFrom, range.sourceTo),
          planned: false,
        });
      }
      const buffer = document.createElement("canvas");
      buffer.width = Math.ceil(camera.width * dpr);
      buffer.height = Math.ceil(camera.height * dpr);
      buffer.getContext("2d")!.setTransform(dpr, 0, 0, dpr, 0, 0);
      frame = {
        profile,
        key,
        context: displayKey,
        camera,
        plans: prepared,
        canvas: buffer,
        draws: [],
        deferred: [],
        cursor: 0,
        complete: false,
        planned: false,
        coverage: [],
      };
      frameValidated = true;
      frames.set(owner, frame);
      current = frame;
    }
    if (!current.complete) {
      directory.setView(profile, camera);
      planFrame(current);
    }
    advanceFrame();
    if (canvas.width !== current.canvas.width || canvas.height !== current.canvas.height) {
      canvas.width = current.canvas.width;
      canvas.height = current.canvas.height;
    }
    const context = canvas.getContext("2d")!;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(current.canvas, 0, 0);
    return { coverage: current.coverage, complete: current.complete };
  }
  function underlay(canvas: HTMLCanvasElement, profile: any, camera: any) {
    if (!profile?.overviews?.length) return false;
    const plans = overviewPlans(profile, camera);
    if (!plans.length) return false;
    const draws: (Draw & { image: ImageBitmap })[] = [];
    for (const { range, source } of plans) {
      const level = source?.overviews?.find((level: any) => {
        const tiles = directory.range(level, range.sourceFrom, range.sourceTo);
        return (
          tiles?.length &&
          tiles[0].top <= range.sourceFrom &&
          tiles.at(-1)!.top + tiles.at(-1)!.height >= range.sourceTo &&
          tiles.every(
            (tile, i) =>
              images.has(tile.digest) && (!i || tiles[i - 1].top + tiles[i - 1].height >= tile.top),
          )
        );
      });
      if (!level) return false;
      for (const tile of directory.range(level, range.sourceFrom, range.sourceTo)!)
        draws.push({ tile, range, image: images.get(tile.digest)! });
    }
    const dpr = devicePixelRatio || 1;
    if (canvas.width !== Math.ceil(camera.width * dpr) || canvas.height !== Math.ceil(camera.height * dpr)) {
      canvas.width = Math.ceil(camera.width * dpr);
      canvas.height = Math.ceil(camera.height * dpr);
    }
    const context = canvas.getContext("2d")!;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, camera.width, camera.height);
    for (const { tile, range, image } of draws) drawMinimapNativeTile(context, image, tile, range, camera);
    return true;
  }
  function warm(profile: any, camera: any, displayKey?: string) {
    const key = frameKey(camera);
    if (warmedCamera?.key !== key || warmedCamera.profile !== profile) {
      // Keep started immutable reads. A different camera supersedes every
      // unopened request, including speculative work from an earlier zoom.
      queue.clear();
    }
    warmedCamera = { profile, camera, key, displayKey };
    if (!profile?.overviews) return;
    const currentPlans = overviewPlans(profile, camera);
    // A completed current camera no longer depends on its decoded tile or
    // directory residency. Switching back must not reopen either resource path.
    const current = acceptFrame(profile, camera, currentPlans, displayKey);
    if (current) {
      if (!current.complete) {
        directory.setView(profile, camera);
        // Continue only this camera's unfinished plan and draws. Already
        // composed coverage and pending cursor/deferred work stay intact.
        planFrame(current);
        advanceFrame();
      }
      return;
    }
    frameValidated = false;
    directory.setView(profile, camera);
    const plans = currentPlans
      .filter((plan) => plan.source?.overviews?.length)
      .map((plan) => ({ ...plan, level: plan.level ?? plan.source.overviews[0] }));
    // Admit the current strips from every contributing atlas before warmup
    // can use an available request slot.
    for (const { range, level } of plans)
      for (const tile of directory.range(level, range.sourceFrom, range.sourceTo, true) ?? [])
        enqueue(tile, true);
    // The full-page tier is only a viewport of pixels, even for a giant page.
    // Prepare it before neighbouring near strips, so a first rapid zoom-out
    // never has to wait behind dozens of optional neighbour decodes.
    const fitting = new Set<any>();
    for (const { source } of plans) {
      if (fitting.has(source)) continue;
      fitting.add(source);
      for (const tile of directory.range(source.overviews.at(-1), 0, source.total, true, "prefetch") ?? []) {
        enqueue(tile);
      }
    }
    // Prepare neighbouring levels before a zoom crosses their sampling boundary.
    // One level's tile is taller than the viewport at that level; three around
    // the anchor cover the transition without decoding the whole document.
    const warmed = new Set<any>();
    for (const { range, source, level } of plans) {
      if (warmed.has(source)) continue;
      warmed.add(source);
      const center = (range.sourceFrom + range.sourceTo) / 2;
      const span = Math.min(source.total, camera.span * 2),
        from = Math.max(0, Math.min(source.total - span, center - span / 2));
      const near = (tiles: any[]) =>
        [...tiles].sort(
          (a: any, b: any) =>
            Math.abs(a.top + a.height / 2 - center) - Math.abs(b.top + b.height / 2 - center),
        );
      for (const tile of near(directory.range(level, from, from + span, true, "prefetch") ?? []))
        enqueue(tile);
      const ordinal = source.overviews.indexOf(level);
      // Adjacent sampling transitions have a bounded pixel footprint. Warming
      // every level would compete for the same cache as document size grows.
      for (const candidate of [source.overviews[ordinal - 1], source.overviews[ordinal + 1]])
        if (candidate) {
          const radius = camera.height * candidate.divisor * (devicePixelRatio || 1),
            span = Math.min(source.total, radius * 2),
            from = Math.max(0, Math.min(source.total - span, center - span / 2));
          for (const tile of near(directory.range(candidate, from, from + span, true, "prefetch") ?? []))
            enqueue(tile);
        }
    }
    pump();
  }
  return {
    select,
    suspend,
    retire(id: string) {
      const previous = frames.get(id);
      if (id === owner) resetFrame();
      else if (previous) {
        releaseFrame(previous);
        frames.delete(id);
      }
    },
    paint,
    underlay,
    warm,
    dispose() {
      lifetime.abort();
      warmedCamera = undefined;
      directory.dispose();
      queue.clear();
      resetFrame();
      for (const value of frames.values()) releaseFrame(value);
      frames.clear();
      for (const image of images.values()) image.close();
      images.clear();
    },
  };
}
