import sharp from "sharp";
import { gunzipSync } from "node:zlib";
import { keyOf } from "../../storage/content-identity.mjs";
import { nativeMinimapRangeIndex } from "./minimap-range-index.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { captureNativeMinimapBatch, nativeCaptureCohort } from "./minimap-native-capture-batch.mjs";
import { createNativeMinimapPaintProjector } from "../source/minimap-native-paint-projection.mjs";

/** Keep large atomic contexts on their own grid and resynchronize after edits. */
export function nativeMinimapSourcePartitions(placed, total, divisor) {
  const target = 1024 * divisor,
    minimum = 256 * divisor;
  const candidates = placed
    .filter((row) => row.visible && row.top >= 0 && row.top < total)
    .sort((a, b) => a.top - b.top);
  // A large atomic formatting context always owns its own local raster grid.
  // Moving an unchanged context must not move a grid inherited from the page.
  const mandatory = new Set([0, total]);
  for (const row of candidates) if (row.height >= target) mandatory.add(row.top);
  const required = [...mandatory].sort((a, b) => a - b),
    proposed = [],
    deque = [];
  let head = 0,
    lastScore;
  for (const row of candidates) {
    const score = row.paint ?? row.digest;
    while (deque.length > head && deque.at(-1).score > score) deque.pop();
    deque.push({ top: row.top, score });
    while (head < deque.length - 1 && deque[head].top < row.top - target) head++;
    if (row.top - (candidates[0]?.top ?? 0) < target) continue;
    const selected = deque[head];
    // Equal minima in periodic content are the same anchor opportunity, rather
    // than one new one-pixel image every time the oldest equal row expires.
    if (selected.score !== lastScore) {
      proposed.push(selected.top);
      lastScore = selected.score;
    }
  }
  const boundaries = new Set(required);
  let previous = 0,
    nextRequired = 1,
    firstContent = true;
  for (const top of proposed) {
    while (nextRequired < required.length && required[nextRequired] <= top) {
      previous = required[nextRequired++];
    }
    if (mandatory.has(top)) continue;
    const next = required[nextRequired] ?? total;
    // One short prefix anchor permits rejoining an unchanged content grid after
    // an insertion. Elsewhere tiny intervals cannot multiply delivery requests.
    const prefix = firstContent && previous === 0;
    if ((prefix || top - previous >= minimum) && next - top >= minimum) {
      boundaries.add(top);
      previous = top;
      firstContent = false;
    }
  }
  const sorted = [...boundaries].sort((a, b) => a - b),
    pieces = [];
  for (let i = 1; i < sorted.length; i++)
    for (let from = sorted[i - 1]; from < sorted[i];) {
      // Both neighbours own the same endpoint. Reassociating base + offset
      // separately from the preceding from + target can overlap by one ULP.
      const to = Math.min(sorted[i], from + target);
      pieces.push({ from, to });
      from = to;
    }
  return pieces;
}

const png = { compressionLevel: 3, adaptiveFiltering: true };
/** Native PNG CAS is independent of delivery WebP and the derived filter. */
async function nativeSourcePng(parts, width, height) {
  const inputs = await Promise.all(
    parts.map(async (part) => {
      if (part.raw)
        return {
          input: part.raw,
          raw: { width: part.width, height: part.height, channels: 4 },
          left: 0,
          top: part.top,
        };
      let input = Buffer.from(part.image.slice(part.image.indexOf(",") + 1), "base64");
      if (part.sourceTop !== undefined)
        input = await sharp(input)
          .extract({
            left: 0,
            top: part.sourceTop,
            width: part.sourceWidth ?? width,
            height: part.sourceHeight ?? height,
          })
          .png(png)
          .toBuffer();
      return { input, left: 0, top: part.top };
    }),
  );
  if (inputs.length === 1 && inputs[0].top === 0) {
    const { input, raw } = inputs[0];
    return raw ? sharp(input, { raw }).png(png).toBuffer() : input;
  }
  return sharp({ create: { width, height, channels: 4, background: "#00000000" } })
    .composite(inputs)
    .png(png)
    .toBuffer();
}

/** Capture only fine rasters. Real halo pixels retain native layout/phase;
 * geometry and root-byte limits keep each live browser scene bounded. */
export async function composeNativeMinimapSource({
  script,
  placed,
  source,
  total,
  profile,
  mapWidth,
  divisor,
  page,
  session,
  nativePixelAlgorithm,
  paintAlgorithm,
  pixelAlgorithm,
  signal,
  onProgress = () => {},
}) {
  const width = Math.ceil(mapWidth * (profile.dpr ?? 1)),
    decoded = new Map(),
    residency = { active: new Set() };
  let decodedBytes = 0;
  const maximumDecodedBytes = 16 * 1024 ** 2;
  const metrics = {
    screenshotAttempts: 0,
    batchFrames: 0,
    batchScenes: 0,
    singleCaptures: 0,
    captureParts: 0,
    batchFallbacks: 0,
    fallbackScenes: 0,
    rawDecodeBytes: 0,
    fragmentCachePeakBytes: 0,
  };
  const query = source
    ? (from, to) => source.range(from, to)
    : nativeMinimapRangeIndex(
        placed.map((row, index) => ({
          ...row,
          atlasInstance: keyOf(index, row.digest, row.placement ?? null),
        })),
      );
  const dependency = keyOf(
    "canonical-native-source/2",
    nativePixelAlgorithm ?? paintAlgorithm ?? pixelAlgorithm,
    script,
    sharp.versions,
    png,
    nativeSourcePng.toString(),
  );
  const pieces = [];
  let ready = false,
    completed = false,
    paintProjector;
  const load = async (row) => {
    const known = decoded.get(row.digest);
    if (known) {
      decoded.delete(row.digest);
      decoded.set(row.digest, known);
      return known.fragment;
    }
    {
      const bytes = await session.store.get(row.digest);
      if (!bytes) throw Error("Missing native fragment " + row.digest);
      let fragment = JSON.parse(gunzipSync(unwrapPayload(bytes)));
      if (fragment.markup.includes("ctx-body") && fragment.markup.includes("hidden")) {
        if (!paintProjector) {
          const began = performance.now(),
            context = await page.evaluate(
              (profile) => window.minimapNativeAtlas.paintContext(profile),
              profile,
            );
          paintProjector = createNativeMinimapPaintProjector(context);
          paintProjector.metrics.contextMs = performance.now() - began - paintProjector.metrics.cssAnalysisMs;
        }
        fragment = paintProjector.project(fragment);
      }
      // Entry count does not bound a cache of native markup. Oversized active
      // inputs still use the ordinary scene budget, but do not become another
      // retained copy merely because fewer than 32 fragments were requested.
      const charge = JSON.stringify(fragment).length * 2;
      if (charge <= maximumDecodedBytes) {
        while (decodedBytes + charge > maximumDecodedBytes && decoded.size) {
          const [key, entry] = decoded.entries().next().value;
          decoded.delete(key);
          decodedBytes -= entry.bytes;
        }
        decoded.set(row.digest, { fragment, bytes: charge });
        decodedBytes += charge;
        metrics.fragmentCachePeakBytes = Math.max(metrics.fragmentCachePeakBytes, decodedBytes);
      }
      return fragment;
    }
  };
  const runWave = async (jobs) => {
    const cohort = nativeCaptureCohort(jobs.length, async (requests) => {
      if (!ready) {
        await page.addScriptTag({ content: script });
        ready = true;
      }
      return captureNativeMinimapBatch({ page, requests, residency, load, signal, metrics });
    });
    const settled = await Promise.allSettled(
      jobs.map(async (job) => {
        const { from, to, span, height, selected } = job;
        try {
          const node = await session.node(
            "minimap-native-anchor-raster",
            2,
            {
              width,
              height,
              mapWidth,
              divisor,
              span,
              profile,
              rows: selected.map((row) => [row.paint ?? row.digest, row.top, row.height]),
            },
            [dependency],
            async () => {
              const parts = await cohort.capture({
                selected,
                profile,
                mapWidth,
                from: -divisor,
                divisor,
                width,
                height,
              });
              const image = await nativeSourcePng(parts, width, height);
              return { raster: await session.store.put(image), width, height };
            },
            {
              signal,
              restore: (value) => session.store.has(value.raster),
              waitForShared: cohort.waitForShared,
            },
          );
          return {
            ...node.value,
            from,
            to,
            imageTop: from - divisor,
            imageSpan: height * divisor,
          };
        } finally {
          cohort.complete();
        }
      }),
    );
    const failed = settled.find((row) => row.status === "rejected");
    if (failed) throw failed.reason;
    for (const { value } of settled) {
      pieces.push(value);
      if (pieces.length % 16 === 0 || value.to >= total)
        onProgress({ phase: "native-pyramid-raster", completed: Math.min(value.to, total), total });
    }
  };
  try {
    let wave = [];
    for await (const partition of source
      ? source.partitions(divisor)
      : nativeMinimapSourcePartitions(placed, total, divisor))
      for (let from = partition.from; from < partition.to;) {
        signal?.throwIfAborted();
        let to = partition.to,
          span = to - from,
          height;
        for (;;) {
          height = Math.ceil(span / divisor - 1e-7) + 2;
          if (width * height * 4 <= 2 * 1024 ** 2) break;
          if (span <= divisor) throw Error("Native source strip exceeds decoder budget");
          span = Math.max(divisor, Math.floor(span / divisor / 2) * divisor);
          to = from + span;
          span = to - from;
        }
        const selected = (await query(from - divisor - 64, to + divisor + 64)).map((row) => ({
          ...row,
          top: row.top - from,
        }));
        wave.push({ from, to, span, height, selected });
        from = to;
        // The wave bounds cache lookups and pending immutable output. Scene packing
        // independently sums the existing DOM/input/raw budgets before mounting.
        if (wave.length === 8) {
          await runWave(wave);
          wave = [];
        }
      }
    if (wave.length) await runWave(wave);
    completed = true;
  } finally {
    try {
      if (ready) await page.evaluate(() => window.minimapNativeAtlas.dispose());
    } finally {
      onProgress({
        phase: "native-pyramid-capture",
        completed,
        pieces: pieces.length,
        ...metrics,
        paintProjection: paintProjector?.metrics ?? null,
      });
    }
  }
  return pieces;
}
