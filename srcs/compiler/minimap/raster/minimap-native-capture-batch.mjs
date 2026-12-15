import sharp from "sharp";
import { planNativeMinimapStrip, captureNativeMinimapPart } from "./minimap-native-capture.mjs";

/** Packing changes readback scheduling, never a camera's layout dimensions.
 * Sum the existing DOM and raw-pixel budgets over all simultaneous cameras. */
function pack(
  parts,
  viewport,
  { maxRows = 64, maxBytes = 1024 ** 2, maxPixels = (2 * 1024 ** 2) / 4, maxScenes = 8 } = {},
) {
  const groups = [];
  let group;
  for (const part of parts) {
    const dpr = part.profile.dpr ?? 1,
      w = part.cssWidth,
      h = part.cssTo - part.cssFrom;
    const eligible =
      part.aligned &&
      w === part.mapWidth &&
      viewport &&
      viewport.width === part.profile.viewportWidth &&
      viewport.height === part.profile.viewportHeight &&
      (viewport.deviceScaleFactor ?? 1) === dpr &&
      w <= viewport.width &&
      h <= viewport.height &&
      part.rows.length <= maxRows &&
      part.bytes <= maxBytes;
    if (!eligible) {
      group = undefined;
      groups.push({ parts: [part] });
      continue;
    }
    const fit = (current) => {
      let x = current?.nextX ?? 0,
        y = current?.nextY ?? 0,
        lineHeight = current?.lineHeight ?? 0;
      if (x + w > viewport.width) {
        x = 0;
        y += lineHeight;
        lineHeight = 0;
      }
      const width = Math.max(current?.width ?? 0, x + w),
        height = Math.max(current?.height ?? 0, y + h);
      if (
        y + h > viewport.height ||
        width * height * dpr * dpr > maxPixels ||
        (current?.rows ?? 0) + part.rows.length > maxRows ||
        (current?.bytes ?? 0) + part.bytes > maxBytes ||
        (current?.parts.length ?? 0) >= maxScenes
      )
        return null;
      return { x, y, width, height, nextX: x + w, nextY: y, lineHeight: Math.max(lineHeight, h) };
    };
    let placement = fit(group);
    if (!placement) {
      group = undefined;
      placement = fit();
    }
    if (!placement) {
      groups.push({ parts: [part] });
      continue;
    }
    if (!group) {
      group = { parts: [], rows: 0, bytes: 0 };
      groups.push(group);
    }
    part.slot = { x: placement.x, y: placement.y };
    group.parts.push(part);
    group.rows += part.rows.length;
    group.bytes += part.bytes;
    Object.assign(group, placement);
  }
  return groups;
}

/** A page has one compositor transaction at a time. Different cameras are
 * really present in the same frame; concurrent CDP screenshots are not used. */
export async function captureNativeMinimapBatch({
  page,
  requests,
  load,
  residency = { active: new Set() },
  signal,
  metrics,
}) {
  const results = requests.map(() => []),
    parts = requests.flatMap((request, index) =>
      planNativeMinimapStrip(request).map((part) => ({ ...part, request: index })),
    ),
    groups = pack(parts, page.viewport());
  if (metrics) metrics.captureParts += parts.length;
  for (const group of groups) {
    signal?.throwIfAborted();
    let captured = false;
    if (group.parts.length > 1) {
      const scenes = [];
      for (const part of group.parts) {
        const rows = [];
        for (const row of part.rows) {
          const fragment = await load(row);
          rows.push({
            key: row.atlasInstance,
            top: row.top,
            height: row.height,
            markup: fragment.markup,
            origin: fragment.origin,
            placement: row.placement,
          });
        }
        scenes.push({
          rows,
          profile: part.profile,
          mapWidth: part.mapWidth,
          from: part.from,
          divisor: part.divisor,
          pixelHeight: part.height,
          ...part.slot,
          cssFrom: part.cssFrom,
          cssTo: part.cssTo,
        });
      }
      const safe = await page.evaluate(
        (scenes, width, height) => window.minimapNativeAtlas.renderBatch(scenes, width, height),
        scenes,
        group.width,
        group.height,
      );
      // renderBatch retired the legacy camera even when author CSS required a
      // fallback. No old resident descriptor can authenticate a new camera.
      residency.active.clear();
      residency.batch = true;
      if (safe) {
        if (metrics) metrics.screenshotAttempts++;
        const { data } = await page._client().send("Page.captureScreenshot", {
            format: "png",
            optimizeForSpeed: true,
            fromSurface: true,
            captureBeyondViewport: false,
            clip: { x: 0, y: 0, width: group.width, height: group.height, scale: 1 },
          }),
          sprite = Buffer.from(data, "base64");
        if (metrics) {
          metrics.batchFrames++;
          metrics.batchScenes += group.parts.length;
        }
        const { data: raw, info } = await sharp(sprite)
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        if (metrics) metrics.rawDecodeBytes += raw.byteLength;
        for (const part of group.parts) {
          const dpr = part.profile.dpr ?? 1,
            left = Math.round(part.slot.x * dpr),
            top = Math.round(part.slot.y * dpr) + part.y - Math.round(part.cssFrom * dpr);
          // Own only the requested pixels, rather than retaining each whole sprite
          // through a tiny view. All parts of one piece sum to its existing 2MiB
          // raw bound; the eight-piece wave therefore retains at most 16MiB here.
          const stride = part.width * 4,
            pixels = Buffer.allocUnsafe(stride * part.length);
          for (let y = 0; y < part.length; y++)
            raw.copy(
              pixels,
              y * stride,
              ((top + y) * info.width + left) * 4,
              ((top + y) * info.width + left) * 4 + stride,
            );
          results[part.request].push({ raw: pixels, width: part.width, height: part.length, top: part.y });
        }
        captured = true;
      } else if (metrics) {
        metrics.batchFallbacks++;
        metrics.fallbackScenes += group.parts.length;
      }
    }
    if (!captured)
      for (const part of group.parts) {
        if (residency.batch) {
          residency.active.clear();
          residency.batch = false;
        }
        results[part.request].push(await captureNativeMinimapPart({ page, part, load, residency, metrics }));
      }
  }
  return results;
}

/** Cache lookups and shared computations join a bounded caller-owned wave.
 * Hot hits never submit a scene; a short final wave never waits to fill up. */
export function nativeCaptureCohort(count, capture) {
  const queued = [];
  let remaining = count,
    waiting = 0,
    running = false;
  const ready = () => {
    if (running || !queued.length || waiting !== remaining) return;
    const batch = queued.splice(0);
    running = true;
    Promise.resolve()
      .then(() => capture(batch.map((row) => row.request)))
      .then(
        (values) => {
          running = false;
          for (const [i, row] of batch.entries()) {
            waiting--;
            row.resolve(values[i]);
          }
          ready();
        },
        (error) => {
          running = false;
          for (const row of batch) {
            waiting--;
            row.reject(error);
          }
          ready();
        },
      );
  };
  return {
    capture: (request) =>
      new Promise((resolve, reject) => {
        queued.push({ request, resolve, reject });
        waiting++;
        ready();
      }),
    async waitForShared(promise) {
      waiting++;
      ready();
      try {
        return await promise;
      } finally {
        waiting--;
        ready();
      }
    },
    complete() {
      remaining--;
      ready();
    },
  };
}
