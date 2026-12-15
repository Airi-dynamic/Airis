import { createPixelBuilder } from "./minimap-pixel-builder.mjs";
import { createMinimapCodec } from "./minimap-lz4.mjs";
import {
  MINIMAP_BUDGET,
  validatePixelProfile,
  validatePixelLevel,
  selectPixelLevel,
  visiblePixelBlocks,
} from "./minimap-pixels.mjs";

/** Shared worker/main fallback engine. It never fetches or lays out content. */
export async function createMinimapPainter(wasm, makeCanvas) {
  const codec = await createMinimapCodec(wasm),
    packs = new Map(),
    profiles = new Map(),
    reservations = new Map();
  let encodedBytes = 0,
    last = null,
    front = makeCanvas(1, 1),
    stage = makeCanvas(1, 1),
    underlay = makeCanvas(1, 1),
    underlayKey = null;
  const frontContext = front.getContext("2d", { alpha: true }),
    stageContext = stage.getContext("2d", { alpha: true }),
    underlayContext = underlay.getContext("2d", { alpha: true });
  const install = (key, data) => {
    if (packs.has(key)) return;
    if (encodedBytes + data.byteLength > MINIMAP_BUDGET.encoded)
      throw Error("Minimap encoded resource budget exceeded");
    packs.set(key, data);
    encodedBytes += data.byteLength;
  };
  const prepare = (profile) => {
    validatePixelProfile(profile);
    for (const level of profile.levels) {
      validatePixelLevel(level);
      for (const block of level.blocks) {
        const pack = packs.get(level.packs[block.pack].digest);
        if (
          !pack ||
          block.offset + block.length > pack.length ||
          new DataView(pack.buffer, pack.byteOffset + block.offset, 4).getUint32(0, true) !== block.rawBytes
        )
          throw Error("Minimap inventory is not completely resident");
      }
    }
    profiles.set(profile.key, profile);
    reservations.delete(profile.key);
    // Warm allocation/JIT/putImageData before publishing the readiness promise.
    stage.width = profile.levels[0].width;
    stage.height = 256;
    const level = profile.levels[0],
      b = level.blocks[0],
      p = packs.get(level.packs[b.pack].digest);
    for (let n = 0; n < 6; n++)
      codec.consume(p.subarray(b.offset, b.offset + b.length), b.rawBytes, (bytes) =>
        stageContext.putImageData(
          new ImageData(
            new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength),
            level.width,
            b.height,
          ),
          0,
          0,
        ),
      );
    last = null;
  };
  const paintUnderlay = (context, request, width, height) => {
    if (request.underlay) {
      const layer = profiles.get(request.underlay.profile),
        level = layer?.levels[0];
      if (!level) throw Error("Viewport layer is not ready");
      if (
        width * height * 8 + stage.width * stage.height * 4 + level.width * level.pixels * 4 >
        MINIMAP_BUDGET.raster
      )
        throw Error("Minimap viewport layer budget exceeded");
      if (underlayKey !== layer.key) {
        underlay.width = level.width;
        underlay.height = level.pixels;
        for (const b of level.blocks) {
          const p = packs.get(level.packs[b.pack].digest);
          codec.consume(p.subarray(b.offset, b.offset + b.length), b.rawBytes, (rgba) =>
            underlayContext.putImageData(
              new ImageData(
                new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength),
                level.width,
                b.height,
              ),
              0,
              b.y,
            ),
          );
        }
        underlayKey = layer.key;
      }
      context.drawImage(
        underlay,
        0,
        ((request.underlay.top - request.camera.from) * height) / request.camera.span,
        width,
        (request.underlay.height * height) / request.camera.span,
      );
    }
  };
  const viewCanvas = makeCanvas(1, 1),
    viewContext = viewCanvas.getContext("2d");
  const prepareView = (profile) => {
    let end = 0;
    for (const segment of profile.segments) {
      const source = profiles.get(segment.profile);
      if (
        !source ||
        source.segments ||
        Math.abs(segment.top - end) > 0.01 ||
        segment.to <= segment.from ||
        segment.from < 0 ||
        segment.to > source.total + 0.01 ||
        Math.abs(segment.bottom - segment.top - (segment.to - segment.from)) > 0.01
      )
        throw Error("Invalid composed flow");
      end = segment.bottom;
    }
    if (Math.abs(end - profile.total) > 0.01) throw Error("Incomplete composed flow");
    profiles.set(profile.key, profile);
  };
  const renderView = (request) => {
    const started = performance.now(),
      profile = profiles.get(request.profile),
      { width, height, camera } = request;
    if (viewCanvas.width !== width) viewCanvas.width = width;
    if (viewCanvas.height !== height) viewCanvas.height = height;
    viewContext.clearRect(0, 0, width, height);
    if (request.background) {
      viewContext.fillStyle = request.background;
      viewContext.fillRect(0, 0, width, height);
    }
    paintUnderlay(viewContext, request, width, height);
    let decoded = 0;
    for (const segment of profile.segments) {
      const from = Math.max(camera.from, segment.top),
        to = Math.min(camera.to, segment.bottom);
      if (to <= from) continue;
      const destinationTop = ((from - camera.from) * height) / camera.span,
        destinationHeight = ((to - from) * height) / camera.span;
      const sourceFrom = segment.from + from - segment.top,
        sourceTo = sourceFrom + to - from;
      const result = render({
        profile: segment.profile,
        camera: { from: sourceFrom, to: sourceTo, span: sourceTo - sourceFrom },
        width,
        height: Math.max(1, Math.ceil(destinationHeight)),
      });
      viewContext.drawImage(result.canvas, 0, destinationTop, width, destinationHeight);
      decoded += result.metrics.decoded;
    }
    return {
      canvas: viewCanvas,
      metrics: {
        paintMs: performance.now() - started,
        decoded,
        encodedBytes,
        decodeBytes: codec.heapBytes,
        rasterBytes:
          width * height * 12 + stage.width * stage.height * 4 + underlay.width * underlay.height * 4,
        level: -1,
        coverage: [camera.from, camera.to],
      },
    };
  };
  const render = (request) => {
    const start = performance.now(),
      profile = profiles.get(request.profile);
    if (!profile) throw Error("Minimap profile is not ready: " + request.profile);
    let { camera } = request;
    // Reader geometry accepts at most half a CSS pixel of rounding drift. Apply
    // that same tolerance at the raster boundary; a fractional last row must not
    // turn a valid full-document view into a failed inventory or a blank edge.
    if (camera.from < 0 || camera.to > profile.total + 0.5 || camera.to <= camera.from)
      throw Error("Minimap camera outside resident geometry");
    if (camera.to > profile.total) {
      camera = { ...camera, to: profile.total, span: profile.total - camera.from };
      request = { ...request, camera };
    }
    if (profile.segments) return renderView(request);
    const { width, height } = request;
    const level = selectPixelLevel(profile.levels, profile.total, camera.span, height),
      ratio = level.pixels / profile.total;
    const blocks = visiblePixelBlocks(level, camera.from, camera.to);
    if (!blocks.length) throw Error("Missing minimap coverage");
    const startY = blocks[0].y,
      endY = blocks.at(-1).y + blocks.at(-1).height;
    let decoded = 0;
    if (!(
      last?.profile === profile.key &&
      last.level === level &&
      last.start <= camera.from * ratio &&
      last.end >= camera.to * ratio
    )) {
      const reserve = 256;
      const selected = visiblePixelBlocks(
        level,
        Math.max(0, camera.from - reserve / ratio),
        Math.min(profile.total, camera.to + reserve / ratio),
      );
      const top = selected[0].y,
        bottom = selected.at(-1).y + selected.at(-1).height;
      const bytes =
        width * height * 8 + level.width * (bottom - top) * 4 + underlay.width * underlay.height * 4;
      if (bytes > MINIMAP_BUDGET.raster) throw Error("Minimap canvas budget exceeded");
      const reuse =
        last?.profile === profile.key &&
        last.level === level &&
        stage.width === level.width &&
        stage.height === bottom - top;
      const overlapTop = reuse ? Math.max(top, last.start) : 0,
        overlapBottom = reuse ? Math.min(bottom, last.end) : 0;
      if (stage.width !== level.width) stage.width = level.width;
      if (stage.height !== bottom - top) stage.height = bottom - top;
      if (overlapBottom > overlapTop) {
        // Moving transparent flow pixels is a replacement, not source-over paint.
        // Otherwise yesterday's text survives underneath newly empty regions.
        stageContext.globalCompositeOperation = "copy";
        stageContext.drawImage(
          stage,
          0,
          overlapTop - last.start,
          level.width,
          overlapBottom - overlapTop,
          0,
          overlapTop - top,
          level.width,
          overlapBottom - overlapTop,
        );
        stageContext.globalCompositeOperation = "source-over";
      }
      for (const b of selected) {
        if (overlapBottom > overlapTop && b.y >= overlapTop && b.y + b.height <= overlapBottom) continue;
        const p = packs.get(level.packs[b.pack].digest);
        codec.consume(p.subarray(b.offset, b.offset + b.length), b.rawBytes, (rgba) =>
          stageContext.putImageData(
            new ImageData(
              new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength),
              level.width,
              b.height,
            ),
            0,
            b.y - top,
          ),
        );
        decoded++;
      }
      last = { profile: profile.key, level, start: top, end: bottom };
    }
    if (front.width !== width) front.width = width;
    if (front.height !== height) front.height = height;
    frontContext.clearRect(0, 0, width, height);
    if (request.background) {
      frontContext.fillStyle = request.background;
      frontContext.fillRect(0, 0, width, height);
    }
    paintUnderlay(frontContext, request, width, height);
    frontContext.imageSmoothingEnabled = true;
    frontContext.imageSmoothingQuality = "high";
    frontContext.drawImage(
      stage,
      0,
      camera.from * ratio - last.start,
      level.width,
      camera.span * ratio,
      0,
      0,
      width,
      height,
    );
    return {
      canvas: front,
      metrics: {
        paintMs: performance.now() - start,
        decoded,
        encodedBytes,
        decodeBytes: codec.heapBytes,
        rasterBytes:
          width * height * 8 + stage.width * stage.height * 4 + underlay.width * underlay.height * 4,
        level: profile.levels.indexOf(level),
        coverage: [startY / ratio, endY / ratio],
      },
    };
  };
  return {
    install,
    prepare,
    prepareView,
    render,
    tiles(pack, width, blocks) {
      return blocks.map((block) => {
        const canvas = makeCanvas(width, block.height);
        codec.consume(pack.subarray(block.offset, block.offset + block.length), block.rawBytes, (rgba) =>
          canvas
            .getContext("2d")
            .putImageData(
              new ImageData(
                new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength),
                width,
                block.height,
              ),
              0,
              0,
            ),
        );
        return { id: block.id, canvas };
      });
    },
    exportPack(key) {
      const pack = packs.get(key);
      if (!pack) throw Error("Missing resident pack");
      return pack.slice();
    },
    reserve(key, ids) {
      reservations.set(key, new Set(ids));
    },
    builder(header) {
      const ids = new Set();
      reservations.set(header.key, ids);
      return createPixelBuilder(header, codec, (key, data) => {
        install(key, data);
        ids.add(key);
      });
    },
    drop(key) {
      const profile = profiles.get(key),
        candidates = new Set([
          ...(reservations.get(key) ?? []),
          ...(profile?.levels?.flatMap((l) => l.packs.map((p) => p.digest)) ?? []),
        ]);
      profiles.delete(key);
      reservations.delete(key);
      const used = new Set(
        [...profiles.values()]
          .flatMap((p) => p.levels?.flatMap((l) => l.packs.map((p) => p.digest)) ?? [])
          .concat([...reservations.values()].flatMap((ids) => [...ids])),
      );
      for (const id of candidates) {
        const p = packs.get(id);
        if (p && !used.has(id)) {
          encodedBytes -= p.length;
          packs.delete(id);
        }
      }
      if (last?.profile === key) last = null;
      if (underlayKey === key) {
        underlayKey = null;
        underlay.width = underlay.height = 1;
      }
    },
    dispose() {
      packs.clear();
      profiles.clear();
      reservations.clear();
      encodedBytes = 0;
      last = null;
      front.width =
        front.height =
        stage.width =
        stage.height =
        underlay.width =
        underlay.height =
        viewCanvas.width =
        viewCanvas.height =
          1;
      underlayKey = null;
    },
  };
}
