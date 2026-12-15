import { availableParallelism } from "node:os";
import { keyOf } from "../../storage/content-identity.mjs";
import { mapPoolCore as mapPool } from "../../../platform/async-map.mjs";
import { composeNativeMinimapSource, nativeMinimapSourcePartitions } from "./minimap-native-atlas-source.mjs";
import {
  createNativePyramidPixels,
  nativeAreaPyramidRecipe,
  nativePyramidRawBytes,
} from "./minimap-native-area-pyramid.mjs";
import { createNativePyramidMemo, nativePyramidMemoBytes } from "./minimap-native-area-memo.mjs";
import { createNativeAreaTree } from "./minimap-native-area-tree.mjs";
import { encodeMinimapRaster, cropMinimapRaster } from "./minimap-native-pyramid.mjs";
import {
  minimapSpriteGroups,
  composeMinimapSprite,
  minimapSpritePadding,
} from "./minimap-pyramid-sprite.mjs";
import {
  minimapNodeWorkingBytes,
  minimapNodePixelConcurrency,
} from "../execution/minimap-node-working-memory.mjs";
import { nativeMinimapDivisors } from "./minimap-native-levels.mjs";
const nodeLimits = Object.freeze({
  rawBytes: nativePyramidRawBytes,
  memoBytes: nativePyramidMemoBytes,
  delivery: availableParallelism(),
});

/** Retain immutable fine-PNG references only, never the browser capability. */
export async function captureNativeMinimapAtlas({
  script,
  placed,
  source,
  total,
  profile,
  mapWidth,
  mapHeight,
  page,
  session,
  pixelAlgorithm,
  nativePixelAlgorithm,
  paintAlgorithm,
  saveReference,
  signal,
  onProgress = () => {},
}) {
  const [first] = nativeMinimapDivisors({ total, mapHeight, mapWidth, profile });
  const pieces = await composeNativeMinimapSource({
    script,
    placed,
    source,
    total,
    profile,
    mapWidth,
    divisor: first,
    page,
    session,
    nativePixelAlgorithm: nativePixelAlgorithm ?? paintAlgorithm ?? pixelAlgorithm,
    signal,
    onProgress,
  });
  const plan = {
    pieces,
    total,
    profile,
    mapWidth,
    mapHeight,
    session,
    pixelAlgorithm,
    saveReference,
    signal,
    onProgress,
  };
  return { ...plan, nodeWorkingBytes: minimapNodeWorkingBytes(plan, nodeLimits) };
}
export function completeNativeMinimapAtlas(captured, { enterCpuPhase } = {}) {
  return composeNativeMinimapPyramid({ ...captured, enterCpuPhase });
}

/** Keep this browser-independent entry point for raw-raster consumers. Every
 * derived leaf retains its fine content anchor and a fixed sampling density.
 * The camera downsamples the last tier at full fit; changing the document's
 * height does not invalidate all fine pixels for a new exact-fit resampling. */
export async function composeNativeMinimapPyramid({
  pieces,
  total,
  profile,
  mapWidth,
  mapHeight,
  session,
  saveReference,
  signal,
  onProgress = () => {},
  enterCpuPhase,
}) {
  const width = Math.ceil(mapWidth * (profile.dpr ?? 1)),
    divisors = nativeMinimapDivisors({ total, mapHeight, mapWidth, profile });
  const [first] = divisors,
    overviews = [];
  const fine = pieces.map((piece) => ({
    ...piece,
    imageTop: piece.imageTop ?? piece.from,
    imageSpan: piece.imageSpan ?? piece.height * first,
  }));
  // The exact raw PNGs and local sampling plan own the input. Native capture,
  // publication and delivery codec changes cannot alter this filter's result.
  const pixels = createNativePyramidPixels(session.store, { rawRaster: true }),
    dependency = await nativeAreaPyramidRecipe(),
    memo = createNativePyramidMemo(pixels, { maximumBytes: nodeLimits.memoBytes });
  // Planning is metadata-only. Final delivery owns the area computation, so a
  // reusable sprite never decodes a fine PNG or computes an intermediate leaf.
  let areaTree;
  const planTiles = async (from, to, divisor) => {
    const height = Math.ceil((to - from) / divisor - 1e-7) + 2;
    if (width * height * 4 > nodeLimits.rawBytes) {
      if (to - from <= divisor) throw Error("Derived source strip exceeds decoder budget");
      const middle = from + Math.max(divisor, Math.floor((to - from) / divisor / 2) * divisor);
      return [...(await planTiles(from, middle, divisor)), ...(await planTiles(middle, to, divisor))];
    }
    const plan = await areaTree.plan({ from, divisor, height });
    const input = { width, height, divisor, span: to - from, sourceDivisor: first, plan };
    const raster = keyOf("minimap-planned-area-tree/1", dependency, areaTree.recipe, input);
    return [
      {
        raster,
        width,
        height,
        from,
        to,
        imageTop: from - divisor,
        imageSpan: height * divisor,
        area: { ...input, raster },
        cropTop: 0,
      },
    ];
  };
  const deliver = async (tile) => {
    let value;
    try {
      value = await encodeMinimapRaster({ session, ...tile, signal });
    } catch (error) {
      if (error.message !== "Minimap pyramid tile exceeds the existing decoder budget" || tile.height <= 3)
        throw error;
      const middle = (tile.from + tile.to) / 2,
        step = tile.imageSpan / tile.height;
      const edge = (middle - tile.imageTop) / step,
        end = Math.min(tile.height, Math.ceil(edge) + 1),
        start = Math.max(0, Math.floor(edge) - 1);
      const leading = await cropMinimapRaster({ session, ...tile, top: 0, height: end, signal });
      const trailing = await cropMinimapRaster({
        session,
        ...tile,
        top: start,
        height: tile.height - start,
        signal,
      });
      return [
        ...(await deliver({
          ...leading,
          from: tile.from,
          to: middle,
          imageTop: tile.imageTop,
          imageSpan: end * step,
        })),
        ...(await deliver({
          ...trailing,
          from: middle,
          to: tile.to,
          imageTop: tile.imageTop + start * step,
          imageSpan: trailing.height * step,
        })),
      ];
    }
    saveReference(value.body);
    return [
      {
        digest: value.body,
        file: "reading-map/" + value.body + ".bin",
        top: tile.from,
        end: tile.to,
        height: tile.to - tile.from,
        imageTop: tile.imageTop,
        imageSpan: tile.imageSpan,
      },
    ];
  };
  // Pixel production owns at most the memo-sized neighbouring working sets;
  // encoding can continue at the wider delivery fanout after those return.
  const pixelLimit = minimapNodePixelConcurrency({ pieces }, nodeLimits),
    pixelWaiting = [];
  let activePixelWork = 0;
  const withPixelWork = async (work) => {
    if (activePixelWork >= pixelLimit) await new Promise((resolve) => pixelWaiting.push(resolve));
    else activePixelWork++;
    try {
      signal?.throwIfAborted();
      return await work();
    } finally {
      const next = pixelWaiting.shift();
      if (next) next();
      else activePixelWork--;
    }
  };
  const cropPlanned = (tile, top, height) => ({
    ...tile,
    height,
    cropTop: tile.cropTop + top,
    raster: keyOf("minimap-planned-area-crop/1", tile.area.raster, tile.cropTop + top, height),
  });
  const deliverDerived = async (initial) => {
    // Retain at most one bounded group's raw leaves for a rare encoded-size
    // split. Child groups/crops share these buffers instead of reducing twice.
    const raw = new Map();
    const loadPixels = async (tile) => {
      let data = raw.get(tile.area.raster);
      if (!data) {
        data = await areaTree.reduce(tile.area);
        raw.set(tile.area.raster, data);
      }
      return data.subarray(tile.cropTop * width * 4, (tile.cropTop + tile.height) * width * 4);
    };
    const deliverGroup = async (group) => {
      signal?.throwIfAborted();
      let sprite;
      const split = async (reuse = true) => {
        const next = reuse ? deliverGroup : deliverDerived;
        if (group.length > 1) {
          const middle = Math.ceil(group.length / 2);
          return [...(await next(group.slice(0, middle))), ...(await next(group.slice(middle)))];
        }
        const tile = group[0];
        if (tile.height <= 3) throw Error("Minimap pyramid tile exceeds the existing decoder budget");
        const middle = (tile.from + tile.to) / 2,
          step = tile.imageSpan / tile.height;
        const edge = (middle - tile.imageTop) / step,
          end = Math.min(tile.height, Math.ceil(edge) + 1),
          start = Math.max(0, Math.floor(edge) - 1);
        return [
          ...(await next([{ ...cropPlanned(tile, 0, end), to: middle, imageSpan: end * step }])),
          ...(await next([
            {
              ...cropPlanned(tile, start, tile.height - start),
              from: middle,
              imageTop: tile.imageTop + start * step,
              imageSpan: (tile.height - start) * step,
            },
          ])),
        ];
      };
      // The same decoder limit already applies to final sprites. Split before
      // allocating an overlarge composition, while all inputs are still plans.
      if (
        width * group.reduce((height, tile) => height + tile.height + 2 * minimapSpritePadding, 0) * 4 >
        nodeLimits.rawBytes
      )
        return split(false);
      try {
        sprite = await composeMinimapSprite({
          session,
          tiles: group,
          width,
          signal,
          loadPixels,
          withPixelWork,
        });
      } catch (error) {
        if (error.message !== "Minimap pyramid tile exceeds the existing decoder budget") throw error;
        return split();
      }
      saveReference(sprite.body);
      return group.map((tile, index) => ({
        digest: sprite.body,
        file: "reading-map/" + sprite.body + ".bin",
        top: tile.from,
        end: tile.to,
        height: tile.to - tile.from,
        imageTop: tile.imageTop,
        imageSpan: tile.imageSpan,
        ...sprite.sources[index],
      }));
    };
    try {
      return await deliverGroup(initial);
    } finally {
      raw.clear();
    }
  };
  // Derived tiers own their output-resolution grid. Giving every fine leaf a
  // halo and sprite padding at every density made even a fit-to-page picture
  // retain one record per fine leaf. Content-selected cuts still resynchronise
  // after edits, while the number of coarse strips follows output pixels.
  // Reduction continues to integrate original premultiplied fine pixels;
  // intermediate rounded tiers never become the source of another tier.
  const anchors = fine.map((tile) => ({
    top: tile.from,
    height: tile.to - tile.from,
    visible: true,
    paint: tile.raster,
  }));
  try {
    // Admission covers summary construction too, not only final encoders.
    const wanted = Math.max(1, Math.min(fine.length * divisors.length, nodeLimits.delivery));
    const delivery = enterCpuPhase ? await enterCpuPhase(wanted) : wanted;
    if (divisors.length > 1)
      areaTree = await createNativeAreaTree({
        session,
        pieces: fine,
        width,
        sourceDivisor: first,
        pixels: memo,
        signal,
        onProgress,
      });
    const levels = [fine];
    for (const divisor of divisors.slice(1)) {
      const level = [];
      for (const { from, to } of nativeMinimapSourcePartitions(anchors, total, divisor))
        level.push(...(await planTiles(from, to, divisor)));
      levels.push(level);
    }
    const groups = levels.map((level, index) =>
      index === 0 ? level.map((tile) => [tile]) : minimapSpriteGroups(level, nativeMinimapSourcePartitions),
    );
    const results = groups.map((level) => new Array(level.length));
    const jobs = groups.flatMap((level, index) => level.map((group, ordinal) => ({ index, ordinal, group })));
    // Prefer groups whose last source dependency is nearest: a final coarse
    // group starting at zero must not pull the entire page ahead of fine work.
    jobs.sort((a, b) => a.group.at(-1).to - b.group.at(-1).to || a.index - b.index);
    // Reduction is synchronous on this isolate; delivery can exchange its CPU
    // reservation for independent native encoders without changing memory ownership.
    await mapPool(jobs, delivery, async ({ index, ordinal, group }) => {
      signal?.throwIfAborted();
      results[index][ordinal] = index === 0 ? await deliver(group[0]) : await deliverDerived(group);
    });
    for (const [index, divisor] of divisors.entries()) {
      const tiles = results[index].flat();
      overviews.push({ divisor, xDivisor: profile.width / width, tiles });
      onProgress({ phase: "native-pyramid-level", divisor, completed: tiles.length, total: tiles.length });
    }
    onProgress({ phase: "native-pyramid-memo", ...memo.metrics });
    return overviews;
  } finally {
    areaTree?.clear();
    memo.clear();
  }
}
