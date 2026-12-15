import {
  yieldLogicalMapTask,
  type LogicalReadingMap,
  type LogicalMapTransition,
  type PreparedLogicalMapTransition,
  type InspectLogicalNativePaint,
} from "../../logical/map/logical-reading-map";
import type { LogicalMapRow } from "../../logical/logical-geometry";
import type { LogicalRange } from "../../logical/logical-range";
import { LOGICAL_MAP_ROWS } from "../../logical/logical-geometry";
import { minimapReadingScene } from "../capture/minimap-reading-scene";
import {
  prepareReadingNativeRaster,
  type ReadingNativeRaster,
} from "../../reading/windows/reading-render-native";
import { createNativeFrameJob } from "./minimap-native-frame";
import { MinimapColdArchive } from "./minimap-cold-archive";
import { MinimapColdArea } from "./minimap-cold-area";
import { coldTilePlan, coldTile, type ColdTilePlan, type ColdTile } from "./minimap-cold-tiles";
import { coveredMinimapSpan, drawMinimapNativeTile, type MinimapPaintCoverage } from "../minimap-overview";
import {
  createNativeAreaSampling,
  type compactNativeAreaPrefix,
} from "../../../shared/minimap/minimap-area-sampling.mjs";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { projectMinimapGeometry, prepareMinimapProjection } from "../minimap-logical-overview";
import { captureNativeFontSettlement } from "../../figures/measurement/native-font-environment";
import type { LogicalPaintInputs } from "../../logical/map/logical-paint-inputs";
import type { LogicalStateView } from "../../logical/state/logical-state-store";
import {
  captureNativePaintEvidence,
  prepareNativePaintMetadata,
  prepareNativePaintDependencies,
  nativePaintPositions,
  type NativePaintEvidence,
  type NativePaintMetadata,
} from "../capture/minimap-paint-dependencies";
const {
  compactNativeAreaPrefix: prepareNativePrefix,
  accumulateNativeAreaRow,
  quantizeNativeAreaRow,
} = createNativeAreaSampling();

export type MinimapNativeCamera = {
  from: number;
  to: number;
  width: number;
  height: number;
  scale: number;
};
const idle = yieldLogicalMapTask;
type NativeConfiguration = {
  identity: string;
  appearanceEpoch: number;
  fonts?: ReturnType<typeof captureNativeFontSettlement>;
  fontDependencies?: Set<FontFace> | null;
};
type NativeOwner = {
  environment: string;
  configuration: NativeConfiguration;
  /** Finish the accepted native window before replacing camera demand. */
  capturing?: boolean;
  warming?: boolean;
  job?: ReturnType<typeof createNativeFrameJob>;
  work?: {
    layout: { completed: number; total: number };
    pixels: { completed: number; total: number };
  };
  /** Every requested native window finished, but its measured placement has
   * not become the current reader placement. These pixels await that input. */
  awaitingPlacement?: boolean;
};
type NativePreparation = NativeOwner & {
  key: string;
  controller: AbortController;
  plan?: ColdTilePlan;
};
type NativePixelProof = {
  environment: string;
  appearanceEpoch: number;
  layoutConfigKey: string;
  appearanceRevision: number;
  directory: LogicalRange<{ key: string }>;
  fonts: ReturnType<typeof captureNativeFontSettlement>;
  stateView: LogicalStateView;
  range: LogicalPaintInputs["range"];
  support: { from: number; to: number }[];
  paint: NativePaintEvidence;
  metadata: NativePaintMetadata;
  top: number;
};
type FinePlacement = {
  identity: string;
  geometry: string;
  from: number;
  to: number;
  imageTop: number;
};

/** Missing profiles use the ordinary paged reader and native browser images.
 * Completed current-state regions can be published while other regions arrive.
 * No all-document DOM, resident row list or older-state underlay is created. */
export function logicalMinimapCold(source: LogicalReadingMap, signal: AbortSignal, invalidate: () => void) {
  let identity = "",
    configurationState: NativeConfiguration = {
      identity,
      appearanceEpoch: 0,
    },
    pending: NativePreparation | undefined,
    failed = "",
    preparedCamera = "",
    pixelEvictions = 0,
    appearanceEpoch = 0,
    archiving = false,
    fineBytes = 0,
    frameBytes = 0,
    warmAttempt = "",
    pixelRevision = 0,
    reconciled = "",
    reconciliation: Promise<void> | undefined,
    progress: { completed: number; total: number } | null = null,
    movement = { top: source.snapshot().viewportTop, time: performance.now(), velocity: 0 };
  type Fine = {
    source: string;
    owner: string;
    sample: number;
    pixels: number;
    identity: string;
    geometry: string;
    from: number;
    to: number;
    imageTop: number;
    divisor: number;
    prefix?: ReturnType<typeof compactNativeAreaPrefix>;
    /** Native text readiness belongs to this completed region even when its
     * geometric placement has not yet earned an exact pixel projection. */
    fonts?: ReturnType<typeof captureNativeFontSettlement>;
    proof?: NativePixelProof;
    proofFailure?: string;
    placements?: FinePlacement[];
  };
  type Image = { bitmap: ImageBitmap | null; bytes: number; fine?: Fine; tile?: ColdTile };
  const fine = new Map<string, Image>(),
    prefixes = new Map<string, Image>(),
    frames = new Map<string, Image>(),
    limit = 32 * 1024 ** 2,
    host = document.getElementById("reading-map");
  const archive = new MinimapColdArchive(),
    areas = new MinimapColdArea();
  const immediate = document.createElement("canvas"),
    scratch = document.createElement("canvas"),
    scratchContext = scratch.getContext("2d", { willReadFrequently: true })!;
  let immediateKey = "";
  let observedConfiguration: Record<string, unknown> | undefined;
  const traceConfiguration = (environment: string, profile: string) => {
    if (!new URL(location.href).searchParams.has("reader-timing")) return;
    let current: Record<string, unknown>;
    try {
      const [target, fonts, attributes] = JSON.parse(environment);
      current = {
        ...target,
        fonts,
        ...Object.fromEntries(
          attributes.flatMap((values: string[][], index: number) =>
            values.map(([name, value]) => [`${index ? "body" : "html"}.${name}`, value]),
          ),
        ),
        profile,
        appearanceEpoch,
      };
    } catch {
      current = { environment, profile, appearanceEpoch };
    }
    const keys = new Set([...Object.keys(observedConfiguration ?? {}), ...Object.keys(current)]),
      changed = [...keys].filter(
        (key) => JSON.stringify(observedConfiguration?.[key]) !== JSON.stringify(current[key]),
      );
    console.debug(
      "[map cold]",
      JSON.stringify({
        phase: "configuration",
        time: performance.now(),
        changed,
        viewport: [innerWidth, innerHeight, devicePixelRatio, visualViewport?.width, visualViewport?.height],
      }),
    );
    observedConfiguration = current;
  };
  const clear = (cache: Map<string, Image>) => {
    for (const entry of cache.values()) entry.bitmap?.close();
    cache.clear();
    if (cache === fine) {
      prefixes.clear();
      preparedCamera = "";
      pixelEvictions++;
    }
  };
  const cancel = () => {
    pending?.controller.abort(new DOMException("地图相机已经改变", "AbortError"));
    pending = undefined;
    progress = null;
  };
  const retireAppearance = () => {
    // Component pixels may change without changing their exterior height.
    // Neither a warm root nor an older archive proves that new appearance.
    appearanceEpoch++;
    cancel();
    invalidate();
  };
  const invalidateAppearance = (event: Event) => {
    if (event.type === "loadingerror" && source.fontCompletionAccounted(event as FontFaceSetLoadEvent))
      return;
    const detail = (event as CustomEvent<{ root?: string; key?: string }>).detail,
      root = detail?.root;
    if (typeof root === "string" && root !== source.geometry().source.manifest.root) return;
    // The reader prepares keyed native input changes through the same durable
    // owner/state/geometry transaction as domain controls. Its commit supplies
    // the changed scope; this notification grants no new pixel authority.
    if (
      event.type === "airi:logical-component-layout" &&
      root === source.geometry().source.manifest.root &&
      typeof detail.key === "string" &&
      /^[a-f0-9]{64}$/u.test(detail.key)
    )
      return;
    retireAppearance();
  };
  for (const event of ["airi:logical-component-layout", "compiler:patch-committed"])
    addEventListener(event, invalidateAppearance, { signal });
  document.fonts.addEventListener("loadingerror", invalidateAppearance, { signal });
  // Prefixes are rebuildable accelerators, four times larger than their real
  // source pixels. Shed those first within the same combined byte budget.
  const shedPrefixes = (bytes: number, extra: number) => {
    while (prefixes.size && bytes + extra > limit) {
      const [id, entry] = prefixes.entries().next().value!,
        charge = entry.fine!.prefix!.prefix.byteLength;
      delete entry.fine!.prefix;
      entry.bytes -= charge;
      bytes -= charge;
      prefixes.delete(id);
    }
    return bytes;
  };
  const remember = (
    cache: Map<string, Image>,
    key: string,
    bitmap: ImageBitmap,
    bytes: number,
    area?: Fine,
  ) => {
    const charge = bitmap.width * bitmap.height * 4 + key.length * 2;
    if (area) bytes = shedPrefixes(bytes, charge);
    while (cache.size && bytes + charge > limit) {
      const [id, entry] = cache.entries().next().value!;
      entry.bitmap?.close();
      bytes -= entry.bytes;
      cache.delete(id);
      if (area) {
        prefixes.delete(id);
        preparedCamera = "";
        pixelEvictions++;
      }
    }
    cache.set(key, { bitmap, bytes: charge, ...(area ? { fine: area } : {}) });
    return bytes + charge;
  };
  const rememberPrefix = (key: string, entry: Image, prefix: NonNullable<Fine["prefix"]>) => {
    if (fine.get(key) !== entry || entry.fine!.prefix) return;
    const compact = "blocks" in prefix,
      sourceBytes = compact && entry.bitmap ? entry.bitmap.width * entry.bitmap.height * 4 : 0,
      charge =
        prefix.prefix.byteLength +
        (compact ? prefix.blocks.byteLength : 0) +
        ("high" in prefix ? prefix.high.byteLength : 0) -
        sourceBytes;
    fineBytes = shedPrefixes(fineBytes, charge);
    // Keep authentic pixels when the accelerators do not fit. Their next
    // camera can still be reduced in the Worker without preparing DOM again.
    if (fineBytes + charge > limit) return;
    if (compact) {
      // This exact representation retains the original RGB byte sums and
      // alpha plane. It replaces the bitmap instead of duplicating its data.
      entry.bitmap?.close();
      entry.bitmap = null;
    }
    entry.fine!.prefix = prefix;
    entry.bytes += charge;
    fineBytes += charge;
    if (!compact) prefixes.set(key, entry);
  };
  const restorePrefix = (key: string, prefix: NonNullable<Fine["prefix"]>, area: Fine) => {
    const charge =
      key.length * 2 +
      prefix.prefix.byteLength +
      prefix.blocks.byteLength +
      ("high" in prefix ? prefix.high.byteLength : 0);
    fineBytes = shedPrefixes(fineBytes, charge);
    while (fine.size && fineBytes + charge > limit) {
      const [id, entry] = fine.entries().next().value!;
      entry.bitmap?.close();
      fineBytes -= entry.bytes;
      fine.delete(id);
      preparedCamera = "";
      pixelEvictions++;
      prefixes.delete(id);
    }
    fine.set(key, { bitmap: null, bytes: charge, fine: { ...area, prefix } });
    fineBytes += charge;
  };
  const report = (phase: string, completed?: number, total?: number) => {
    if (!host) return;
    host.dataset.mapColdPhase = phase;
    if (completed !== undefined) host.dataset.mapColdCompleted = String(completed);
    if (total !== undefined) host.dataset.mapColdTotal = String(total);
  };
  const reportWork = (owner: NativeOwner, phase: "layout" | "pixels") => {
    if (pending !== owner || pending.controller.signal.aborted || owner.warming || !owner.work) return;
    const { layout, pixels } = owner.work;
    progress = {
      completed: layout.completed + pixels.completed,
      total: layout.total + pixels.total,
    };
    report(phase, owner.work[phase].completed, owner.work[phase].total);
    invalidate();
  };
  // Count this request's existing four-group native windows from their two
  // paged endpoints. No source rows or document-wide task list are expanded.
  const cameraGroups = async (ranges: { from: number; to: number }[], lifetime: AbortSignal) => {
    const layout = source.geometry(),
      groups = Math.ceil(layout.source.layout!.root.count / LOGICAL_MAP_ROWS);
    let count = 0;
    for (const range of ranges) {
      const from = Math.max(0, Math.min(layout.total, range.from)),
        to = Math.max(from, Math.min(layout.total, range.to));
      if (!(to > from)) continue;
      const [first, last] = await Promise.all([
        layout.at(from, lifetime),
        layout.at(to - Math.max(Number.MIN_VALUE, to * Number.EPSILON), lifetime),
      ]);
      if (first && last)
        count +=
          Math.min(groups, (Math.floor(last.ordinal / (LOGICAL_MAP_ROWS * 4)) + 1) * 4) -
          Math.floor(first.ordinal / (LOGICAL_MAP_ROWS * 4)) * 4;
    }
    return count;
  };
  const prepare = async (
    row: LogicalMapRow,
    lifetime: AbortSignal,
    through: number,
    inspectNativePaint?: InspectLogicalNativePaint,
  ): ReturnType<LogicalReadingMap["prepare"]> => {
    for (;;) {
      lifetime.throwIfAborted();
      try {
        return await source.prepare(row, lifetime, through, inspectNativePaint);
      } catch (error) {
        if (lifetime.aborted || !(error instanceof DOMException) || error.name !== "AbortError") throw error;
        await yieldLogicalMapTask(lifetime, true);
      }
    }
  };
  const draw = (canvas: HTMLCanvasElement, image: ImageBitmap | HTMLCanvasElement) => {
    if (canvas.width !== image.width || canvas.height !== image.height) {
      canvas.width = image.width;
      canvas.height = image.height;
    }
    const context = canvas.getContext("2d")!;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0);
  };
  const cachedTiles = (
    canvas: HTMLCanvasElement,
    camera: MinimapNativeCamera,
    key: string,
    preferred: ColdTilePlan,
    background: MinimapPaintCoverage | null,
  ): MinimapPaintCoverage | null => {
    const levels = [
      preferred.level,
      ...[...new Set([...frames.values()].flatMap((entry) => (entry.tile ? [entry.tile.plan.level] : [])))]
        .filter((level) => level < preferred.level)
        .sort((a, b) => b - a),
    ];
    let selected:
      { level: number; required: { tile: ColdTile; image: ImageBitmap }[]; complete: boolean } | undefined;
    for (const level of levels) {
      const plan =
        level === preferred.level
          ? preferred
          : coldTilePlan(camera, source.snapshot(), identity, limit, level);
      if (!plan) continue;
      const required: { tile: ColdTile; image: ImageBitmap }[] = [];
      for (let index = plan.first; index <= plan.last; index++) {
        const id = plan.key + "/" + index,
          entry = frames.get(id);
        if (!entry?.bitmap || !entry.tile) continue;
        frames.delete(id);
        frames.set(id, entry);
        required.push({ tile: entry.tile, image: entry.bitmap });
      }
      const complete = required.length === plan.last - plan.first + 1;
      if (required.length && (!selected || complete)) selected = { level, required, complete };
      if (complete) break;
    }
    if (selected) {
      const { level, required, complete } = selected;
      if (immediateKey !== key || !complete) {
        const started = performance.now(),
          dpr = devicePixelRatio || 1;
        immediate.width = Math.ceil(camera.width * dpr);
        immediate.height = Math.ceil(camera.height * dpr);
        const context = immediate.getContext("2d")!;
        if (!complete && background) context.drawImage(canvas, 0, 0);
        context.setTransform(dpr, 0, 0, dpr, 0, 0);
        const range = { from: camera.from, sourceFrom: camera.from, sourceTo: camera.to };
        for (const { tile, image } of required) {
          if (!complete && background) {
            const from = Math.max(tile.top, camera.from),
              to = Math.min(tile.end ?? tile.top + tile.height, camera.to);
            context.clearRect(
              0,
              (from - camera.from) * camera.scale,
              camera.width,
              (to - from) * camera.scale,
            );
          }
          drawMinimapNativeTile(context, image, tile, range, camera);
        }
        immediateKey = complete ? key : "";
        if (new URL(location.href).searchParams.has("reader-timing"))
          console.debug(
            "[map cold]",
            JSON.stringify({
              phase: "cached-tiles",
              ms: performance.now() - started,
              level,
              tiles: required.length,
            }),
          );
      }
      draw(canvas, immediate);
      return {
        complete: complete || background?.complete === true,
        coverage: [
          ...(!complete && background ? background.coverage : []),
          ...required.map(({ tile }) => ({ from: tile.top, to: tile.end ?? tile.top + tile.height })),
        ],
      };
    }
    return null;
  };
  const fineParts = (camera: MinimapNativeCamera) => {
    const root = source.snapshot().geometry,
      width = Math.ceil(camera.width * (devicePixelRatio || 1));
    return [...fine]
      .flatMap(([id, entry]) => {
        const area = entry.fine;
        if (!area || (entry.bitmap?.width ?? area.prefix?.width) !== width) return [];
        const placements =
          area.identity === identity && area.geometry === root
            ? [area]
            : (area.placements ?? []).filter(
                (value) => value.identity === identity && value.geometry === root,
              );
        return placements
          .filter((value) => value.from < camera.to && value.to > camera.from)
          .map((value) => ({ area: value === area ? area : { ...area, ...value }, entry, id }));
      })
      .sort((a, b) => a.area.from - b.area.from);
  };
  const fineCoverage = (parts: ReturnType<typeof fineParts>, from: number, to: number) => {
    let covered = from;
    for (const part of parts) {
      if (part.area.from > covered) return false;
      covered = Math.max(covered, part.area.to);
    }
    return covered >= to;
  };
  const cachedFrame = (
    canvas: HTMLCanvasElement,
    camera: MinimapNativeCamera,
    key: string,
    rebuild: boolean,
  ): MinimapPaintCoverage | null => {
    if (immediateKey === key) {
      draw(canvas, immediate);
      return { coverage: [{ from: camera.from, to: camera.to }], complete: true };
    }
    const width = Math.ceil(camera.width * (devicePixelRatio || 1)),
      height = Math.ceil(camera.height * (devicePixelRatio || 1)),
      parts = fineParts(camera).filter((part) => rebuild || part.area.prefix);
    if (!parts.length) return null;
    for (const part of parts) {
      const entry = fine.get(part.id)!;
      fine.delete(part.id);
      fine.set(part.id, entry);
      if (part.area.prefix && entry.bitmap) {
        prefixes.delete(part.id);
        prefixes.set(part.id, entry);
      }
    }
    // A fully resident camera has no IO/DOM work. An active pointer can stream
    // one missing prefix from its authentic bitmap, keeping the gesture alive.
    // Background cameras still build those accelerators in the Worker.
    const started = performance.now(),
      divisor = (camera.to - camera.from) / height,
      stride = width * 4,
      output = new Uint8ClampedArray(stride * height),
      sums = new Float64Array(stride),
      coverage: MinimapPaintCoverage["coverage"] = [];
    let index = 0,
      rebuilt = 0,
      completed = 0,
      current: (typeof parts)[number] | undefined,
      prefix: ReturnType<typeof compactNativeAreaPrefix> | undefined;
    for (let y = 0; y < height; y++) {
      sums.fill(0);
      const from = camera.from + y * divisor;
      let cursor = from;
      const end = camera.from + (y + 1) * divisor;
      while (cursor < end) {
        while (index < parts.length - 1 && parts[index].area.to <= cursor) index++;
        const part = parts[index],
          to = Math.min(end, part.area.to);
        if (part.area.from > cursor || !(to > cursor)) break;
        if (current !== part) {
          current = part;
          prefix = part.area.prefix;
          if (!prefix) {
            const bitmap = part.entry.bitmap!;
            scratch.width = bitmap.width;
            scratch.height = bitmap.height;
            scratchContext.drawImage(bitmap, 0, 0);
            prefix = prepareNativePrefix(
              scratchContext.getImageData(0, 0, scratch.width, scratch.height).data,
              scratch.width,
              scratch.height,
            );
            rememberPrefix(part.id, part.entry, prefix);
            rebuilt++;
          }
        }
        accumulateNativeAreaRow(
          sums,
          prefix!,
          (cursor - part.area.imageTop) / part.area.divisor,
          (to - part.area.imageTop) / part.area.divisor,
          part.area.divisor,
        );
        cursor = to;
      }
      if (cursor < end) continue;
      quantizeNativeAreaRow(sums, output, y * stride, divisor);
      completed++;
      const last = coverage.at(-1);
      if (last?.to === from) last.to = end;
      else coverage.push({ from, to: end });
    }
    if (!completed) return null;
    immediate.width = width;
    immediate.height = height;
    immediate.getContext("2d")!.putImageData(new ImageData(output, width, height), 0, 0);
    const complete = completed === height;
    immediateKey = complete ? key : "";
    draw(canvas, immediate);
    if (new URL(location.href).searchParams.has("reader-timing"))
      console.debug(
        "[map cold]",
        JSON.stringify({
          phase: "cached-frame",
          ms: performance.now() - started,
          parts: parts.length,
          rebuilt,
        }),
      );
    return { coverage, complete };
  };
  const reconcileCompleted = async (lifetime: AbortSignal) => {
    if (!fine.size) return;
    const snapshot = source.snapshot(),
      key = [identity, snapshot.profile, snapshot.geometry, pixelRevision].join("/");
    if (key === reconciled) return;
    if (reconciliation) {
      await reconciliation;
      return;
    }
    const task = source.reconcileMapPixels(lifetime).then((complete) => {
      if (complete) {
        reconciled = key;
        invalidate();
      }
    });
    reconciliation = task;
    try {
      await task;
    } finally {
      if (reconciliation === task) reconciliation = undefined;
    }
  };
  const prepareTransition = async (
    next: LogicalMapTransition,
    camera: MinimapNativeCamera,
    environment: string,
    lifetime: AbortSignal,
  ): Promise<PreparedLogicalMapTransition | null> => {
    lifetime.throwIfAborted();
    const started = performance.now(),
      tracing = new URL(location.href).searchParams.has("reader-timing"),
      diagnostics = tracing
        ? { rejected: {} as Record<string, number>, samples: [] as Record<string, unknown>[] }
        : undefined,
      note = (reason: string, detail?: Record<string, unknown>) => {
        if (!diagnostics) return;
        diagnostics.rejected[reason] = (diagnostics.rejected[reason] ?? 0) + 1;
        if (
          diagnostics.samples.length < 16 &&
          !diagnostics.samples.some((sample) => sample.category === reason)
        )
          diagnostics.samples.push({ category: reason, ...detail });
      },
      epoch = appearanceEpoch,
      input = JSON.stringify([environment, epoch]),
      before = next.previous ?? source.snapshot(),
      width = Math.ceil(camera.width * (devicePixelRatio || 1)),
      report = (outcome: string, detail?: Record<string, unknown>) => {
        if (!diagnostics) return;
        console.debug(
          "[map cold]",
          JSON.stringify({
            phase: "transition",
            time: performance.now(),
            totalMs: performance.now() - started,
            outcome,
            before: portableIndexCodec.digest(before.profile).slice(0, 12),
            next: portableIndexCodec.digest(next.profile).slice(0, 12),
            geometry: [before.geometry.slice(0, 12), next.geometry.snapshot().digest.slice(0, 12)],
            fine: fine.size,
            camera: { from: camera.from, to: camera.to, width },
            ...diagnostics,
            ...detail,
          }),
        );
      },
      settled = new Map<NativePixelProof["fonts"], boolean>(),
      eligible = [...fine].flatMap(([id, entry]) => {
        const area = entry.fine,
          proof = area?.proof,
          priorIdentity = [environment, before.profile, epoch].join("/");
        if (proof && !settled.has(proof.fonts)) settled.set(proof.fonts, proof.fonts.unchanged());
        if (diagnostics) {
          const checks = {
            area: !!area,
            proof: !!proof,
            width: (entry.bitmap?.width ?? area?.prefix?.width) === width,
            environment: !!proof && proof.environment === input,
            epoch: !!proof && proof.appearanceEpoch === epoch,
            layout: !!proof && proof.layoutConfigKey === next.layoutConfigKey,
            appearance: !!proof && proof.appearanceRevision === next.appearanceRevision,
            fonts: !!proof && !!settled.get(proof.fonts),
          };
          for (const [check, passed] of Object.entries(checks))
            if (!passed)
              note("eligible-" + check, {
                owner: area?.owner,
                proofFailure: area?.proofFailure,
                originalCurrent: area?.identity === priorIdentity,
                originalGeometry: area?.geometry === before.geometry,
                retainedPlacements: area?.placements?.length ?? 0,
                width: entry.bitmap?.width ?? area?.prefix?.width,
              });
        }
        return area &&
          proof &&
          (entry.bitmap?.width ?? area.prefix?.width) === width &&
          proof.environment === input &&
          proof.appearanceEpoch === epoch &&
          proof.layoutConfigKey === next.layoutConfigKey &&
          proof.appearanceRevision === next.appearanceRevision &&
          settled.get(proof.fonts)
          ? [{ id, entry, area, proof }]
          : [];
      });
    // No completed source pixels means there is nothing to authorize. Opening
    // a disclosure must not acquire an appearance mask on that path.
    if (!eligible.length) {
      report("no-eligible");
      return null;
    }
    const current = next.geometry.directory(),
      total = next.geometry.total,
      sameGeometry = current.root.digest === before.geometry,
      // A measurement corrects placement for every resident source image,
      // including bounded prefetched pixels just outside this camera. Their
      // immutable geometry subtrees translate without enumerating body rows;
      // changed rows remain holes and retain all native paint checks below.
      range =
        next.geometryOnly || (camera.from <= 0 && camera.to >= before.total)
          ? { from: 0, to: total }
          : { from: Math.max(0, camera.from), to: Math.min(total, camera.to) };
    if (range.to <= range.from) {
      report("empty-camera", { eligible: eligible.length });
      return null;
    }
    // Measuring another native region can refine the directory without
    // changing these pixels. Retain their own source coordinates and project
    // them through that correction instead of retiring every completed image.
    // Actual source/target state differences determine native reuse.
    // An authored-baseline mask would discard unchanged customized pixels.
    const unmodified = { segments: [{ ...range, sourceFrom: range.from }], holes: [] },
      projections = new Map<string, Awaited<ReturnType<typeof prepareMinimapProjection>>>(),
      supports = new Map<NativePixelProof, boolean>(),
      authorized = new Map<NativePixelProof, { from: number; to: number }[]>(),
      authorities = new Map<LogicalStateView, Awaited<ReturnType<typeof prepareNativePaintDependencies>>>(),
      addresses = nativePaintPositions(
        source.geometry().source,
        new Set(eligible.map(({ proof }) => proof.metadata)),
        lifetime,
      ),
      updates: { id: string; entry: Image; area: Fine; placements: FinePlacement[] }[] = [],
      proofs = new Set<NativePixelProof>(),
      targetIdentity = [environment, next.profile, epoch].join("/"),
      targetGeometry = current.root.digest;
    for (const { id, entry, area, proof } of eligible) {
      lifetime.throwIfAborted();
      // A native window can finish after several reader transactions. Compare
      // its immutable input directly with the current state; a cancelled
      // intermediate projection must not retire unrelated completed pixels.
      let authorize = authorities.get(proof.stateView);
      if (authorize === undefined) {
        authorize = await prepareNativePaintDependencies(
          source.geometry().source,
          { ...next, stateChanges: (signal) => next.stateChangesSince(proof.stateView, signal) },
          lifetime,
          addresses,
          diagnostics
            ? (phase, value) => note(phase + (value.reason ? "-" + value.reason : ""), value)
            : undefined,
        );
        authorities.set(proof.stateView, authorize);
      }
      if (!authorize) {
        note("no-paint-authority");
        continue;
      }
      const key = proof.directory.root.digest;
      let projection =
        proof.directory.root.digest === current.root.digest
          ? {
              segments: [{ from: area.from, to: area.to, sourceFrom: area.from }],
              holes: [],
            }
          : projections.get(key);
      if (!projection) {
        projection = await prepareMinimapProjection(
          projectMinimapGeometry(current, proof.directory, range.from, range.to, lifetime),
          lifetime,
        );
        projections.set(key, projection);
      }
      if (
        !projection.segments.some(
          (segment) =>
            segment.sourceFrom + Math.max(range.from, segment.from) - segment.from < area.to &&
            segment.sourceFrom + Math.min(range.to, segment.to) - segment.from > area.from,
        )
      ) {
        note("projection-miss", {
          owner: area.owner,
          segments: projection.segments.length,
          holes: projection.holes.length,
        });
        continue;
      }
      let support = proof.directory.root.digest === current.root.digest ? true : supports.get(proof);
      if (support === undefined) {
        support = true;
        const origin = await addresses.ordinal(proof.range.from);
        for (const row of proof.support) {
          if (row.to <= row.from) continue;
          const first = await addresses.ordinal(row.from),
            last = await addresses.ordinal(row.to - 1),
            from = Math.min(origin, first),
            to = Math.max(origin, first),
            native = proof.paint.support.find(
              (support) => support.from === row.from && support.to === row.to,
            );
          let reason: string | undefined;
          if (
            !(native?.normalFlow && row.from >= proof.range.to) &&
            (await current.extent(first, last + 1, lifetime)) !==
              (await proof.directory.extent(first, last + 1, lifetime))
          )
            reason = "height";
          else if (
            !native?.normalFlow &&
            !native?.emptyText &&
            (await current.extent(from, to, lifetime)) !== (await proof.directory.extent(from, to, lifetime))
          )
            reason = "placement";
          if (reason) {
            note("support-" + reason, {
              owner: area.owner,
              row,
              normalFlow: native?.normalFlow,
              emptyText: native?.emptyText,
              native: native?.debug,
            });
            support = false;
            break;
          }
        }
        supports.set(proof, support);
      }
      if (!support) {
        note("support-rejected");
        continue;
      }
      let native = authorized.get(proof);
      if (!native) {
        native = await authorize(proof.paint, proof.directory, proof.top);
        authorized.set(proof, native);
      }
      if (!native.length) {
        note("native-empty", { owner: area.owner });
        continue;
      }
      const placements: FinePlacement[] = [];
      let index = 0;
      for (const segment of projection.segments) {
        while (index < unmodified.segments.length && unmodified.segments[index].to <= segment.from) index++;
        for (
          let at = index;
          at < unmodified.segments.length && unmodified.segments[at].from < segment.to;
          at++
        ) {
          const allowed = unmodified.segments[at],
            start = Math.max(range.from, segment.from, allowed.from),
            end = Math.min(range.to, segment.to, allowed.to),
            sourceFrom = Math.max(area.from, segment.sourceFrom + start - segment.from),
            sourceTo = Math.min(area.to, segment.sourceFrom + end - segment.from),
            // A fine pixel crossing a dirty edge already contains its old
            // neighbour's colour. Reuse only complete authentic source samples.
            first = Math.ceil((sourceFrom - area.imageTop) / area.divisor) * area.divisor + area.imageTop,
            last = Math.floor((sourceTo - area.imageTop) / area.divisor) * area.divisor + area.imageTop;
          if (last <= first) continue;
          const shift = segment.from - segment.sourceFrom;
          for (const valid of native) {
            const begin =
                Math.ceil((Math.max(first, valid.from) - area.imageTop) / area.divisor) * area.divisor +
                area.imageTop,
              end =
                Math.floor((Math.min(last, valid.to) - area.imageTop) / area.divisor) * area.divisor +
                area.imageTop;
            if (end > begin)
              placements.push({
                identity: targetIdentity,
                geometry: targetGeometry,
                from: begin + shift,
                to: end + shift,
                imageTop: area.imageTop + shift,
              });
          }
        }
      }
      if (placements.length) {
        updates.push({ id, entry, area, placements });
        proofs.add(proof);
      } else
        note("sample-intersection-empty", {
          owner: area.owner,
          native: native.length,
          projection: projection.segments.length,
          unmodified: unmodified.segments.length,
        });
    }
    const coverage = diagnostics
      ? updates.flatMap((row) => row.placements.map(({ from, to }) => ({ from, to })))
      : [];
    if (!updates.length) {
      report("no-coverage", { eligible: eligible.length, sameGeometry });
      return null;
    }
    report("prepared", {
      eligible: eligible.length,
      sameGeometry,
      updates: updates.length,
      segments: coverage.length,
      first: coverage.slice(0, 4),
    });
    let valid = true;
    return {
      validate() {
        lifetime.throwIfAborted();
        // A map observation can retire independently of the reader's draft.
        // Drop that optional reuse; it must not veto a valid Context opening.
        const expected = next.committed ? { profile: next.profile, geometry: targetGeometry } : before;
        valid &&=
          appearanceEpoch === epoch &&
          source.snapshot().profile === expected.profile &&
          source.snapshot().geometry === expected.geometry &&
          [...authorities.values()].every((authorize) => !authorize || authorize.unchanged()) &&
          [...proofs].every((proof) => proof.fonts.unchanged());
        if (!valid)
          report("validate-rejected", {
            epoch: appearanceEpoch === epoch,
            profile: source.snapshot().profile === expected.profile,
            geometry: source.snapshot().geometry === expected.geometry,
            css: [...authorities.values()].every((authorize) => !authorize || authorize.unchanged()),
            fonts: [...proofs].every((proof) => proof.fonts.unchanged()),
          });
      },
      commit() {
        if (
          !valid ||
          source.snapshot().profile !== next.profile ||
          source.snapshot().geometry !== targetGeometry
        ) {
          report("commit-rejected", {
            valid,
            profile: source.snapshot().profile === next.profile,
            geometry: source.snapshot().geometry === targetGeometry,
          });
          return;
        }
        let adopted = 0;
        for (const row of updates)
          if (fine.get(row.id) === row.entry && row.entry.fine === row.area) {
            row.area.placements = row.placements;
            adopted++;
          }
        report("committed", { adopted, updates: updates.length });
        immediateKey = "";
        failed = "";
      },
      release() {
        updates.length = 0;
        proofs.clear();
      },
    };
  };
  const render = async (
    camera: MinimapNativeCamera,
    lifetime: AbortSignal,
    owner: NativeOwner,
    output?: {
      height: number;
      divisor: number;
      keepArea: boolean;
      gaps?: { from: number; to: number }[];
    },
    regions?: { from: number; to: number }[],
  ) => {
    const started = performance.now();
    let rasterized = 0,
      reused = 0,
      restored = 0,
      prepareMs = 0,
      sceneMs = 0,
      rasterMs = 0,
      nativeImages = 0,
      frameCompatible = true;
    const groups = Math.ceil(source.geometry().source.layout!.root.count / LOGICAL_MAP_ROWS),
      snapshot = source.snapshot(),
      frameGeometry = snapshot.geometry;
    const width = Math.ceil(camera.width * (devicePixelRatio || 1)),
      height = output?.height ?? Math.ceil(camera.height * (devicePixelRatio || 1)),
      sourceDivisor = snapshot.sourceWidth / width,
      stripRows = Math.max(1, Math.min(1024, Math.floor((2 * 1024 ** 2) / (width * 4)))),
      job = (owner.job ??= createNativeFrameJob(lifetime)),
      send = job.send;
    if (!output?.gaps)
      await send({
        type: "start",
        width,
        height,
        from: camera.from,
        to: camera.to,
        divisor: output?.divisor,
        keepArea: output?.keepArea,
      });
    // A constant-alpha source uses about six exact bytes per native pixel.
    // Mixed alpha uses exact integer limbs; admission uses the actual bytes.
    if (!snapshot.totalExact || output?.gaps || (snapshot.total / sourceDivisor) * width * 6 >= limit * 0.85)
      archiving = true;
    // Each native window is prepared and measured once, then captured before
    // moving on. Raster strips stay byte bounded, including a full overview.
    const windows = async function* () {
      const layout = source.geometry();
      // Available cache space is not a request to render the rest of the
      // article. A full overview arrives here as an explicit camera range.
      const ranges = output?.gaps ?? regions ?? [camera];
      for (const range of ranges) {
        let previous = -1;
        for await (const row of layout.mapRows(range.from, range.to, lifetime)) {
          const bucket = Math.floor(row.group / 4) * 4;
          if (bucket === previous) continue;
          previous = bucket;
          let first = row,
            last = row;
          // Camera cuts do not change the canonical pixel owner. Reuse the
          // same window and strip grid when a later zoom starts mid-bucket.
          for (let group = bucket; group < row.group; group++) {
            const candidate = await layout.mapRow(group, lifetime);
            if (candidate) {
              first = candidate;
              break;
            }
          }
          for (let group = Math.min(groups - 1, bucket + 3); group > row.group; group--) {
            const candidate = await layout.mapRow(group, lifetime);
            if (candidate) {
              last = candidate;
              break;
            }
          }
          yield {
            ...first,
            to: last.to,
            height: last.top + last.height - first.top,
            through: last.group,
            range,
          };
        }
      }
    };
    // Prepare only this camera's requested windows and real edge samples.
    const completedBefore = owner.work!.pixels.completed;
    let completed = 0,
      reportedThrough = -1;
    for await (const row of windows()) {
      let from = Math.max(row.top, row.range.from),
        to = Math.min(row.top + row.height, row.range.to),
        drawingGeometry = frameGeometry;
      const ownerKey = [row.group, row.through, width, sourceDivisor].join("/");
      const known = [...fine.values()].find(
        ({ fine }) =>
          fine?.identity === identity && fine.geometry === drawingGeometry && fine.owner === ownerKey,
      );
      let fragment: Awaited<ReturnType<LogicalReadingMap["prepare"]>> | undefined,
        raster: ReadingNativeRaster | undefined,
        window: ImageBitmap | undefined,
        sourceInput = known?.fine?.source,
        fonts = known?.fine?.fonts,
        proof = known?.fine?.proof,
        proofFailure = known?.fine?.proofFailure;
      const placement = (sample: number, pixels: number): Fine => ({
        source: sourceInput!,
        owner: ownerKey,
        sample,
        pixels,
        identity: owner.configuration.identity,
        geometry: drawingGeometry,
        from: row.top + sample * sourceDivisor,
        to: Math.min(row.top + row.height, row.top + (sample + pixels) * sourceDivisor),
        imageTop: row.top + sample * sourceDivisor,
        divisor: sourceDivisor,
        fonts,
        proof,
        proofFailure,
      });
      const prepareSource = async () => {
        const previousInput = sourceInput;
        const prepareStarted = performance.now();
        let paintEvidence: NativePaintEvidence | undefined;
        fragment = await prepare(row, lifetime, row.through, async (root, paint, signal) => {
          paintEvidence = await captureNativePaintEvidence(
            root,
            paint,
            signal,
            new URL(location.href).searchParams.has("reader-timing")
              ? (value) =>
                  console.debug(
                    "[map cold]",
                    JSON.stringify({ phase: "native-evidence", owner: ownerKey, ...value }),
                  )
              : undefined,
          );
        });
        owner.capturing = true;
        prepareMs += performance.now() - prepareStarted;
        // The preparation itself may correct estimated heights. Capture its
        // exact private tree, not another tree rebuilt after that correction.
        const captured = fragment;
        if (
          captured.profile !== snapshot.profile ||
          captured.layoutConfigKey !== snapshot.layoutConfigKey ||
          captured.appearanceRevision !== snapshot.appearanceRevision
        )
          return false;
        drawingGeometry = captured.geometry.root.digest;
        frameCompatible &&= drawingGeometry === frameGeometry;
        row.top = captured.top;
        row.height = captured.height;
        from = Math.max(row.top, row.range.from);
        to = Math.min(row.top + row.height, row.range.to);
        const paint = fragment.paint,
          sceneStarted = performance.now(),
          [scene, metadata] = await Promise.all([
            minimapReadingScene(fragment, snapshot.sourceWidth, lifetime),
            paintEvidence?.rows.length && paint?.sourceIdentity && paint.precision.localExact
              ? prepareNativePaintMetadata(
                  source.geometry().source,
                  paintEvidence,
                  paint,
                  captured.paths,
                  lifetime,
                )
              : undefined,
          ]);
        sceneMs += performance.now() - sceneStarted;
        fragment.dispose();
        fragment = undefined;
        const resourcesStarted = performance.now();
        raster = await prepareReadingNativeRaster(scene, lifetime, { cacheInput: true });
        rasterMs += performance.now() - resourcesStarted;
        // The source receipt is only a candidate. Reuse also binds the actual
        // prepared state, local support, complete CSS/resources and font owner.
        sourceInput =
          paint?.sourceIdentity && paint.precision.localExact && raster.inputIdentity
            ? portableIndexCodec.digest(
                JSON.stringify([
                  "native-map-local-source/1",
                  paint.sourceIdentity,
                  paint.rows.map(({ key, top, height }) => [key, top, height]),
                  paint.support,
                  paint.origin.bounds,
                  raster.inputIdentity,
                ]),
              )
            : [owner.configuration.identity, drawingGeometry, ownerKey].join("/");
        const state = owner.configuration;
        // Every completed frame/area also depends on this union. A new glyph
        // subset cannot retire earlier native pixels that never used it.
        if (state.fonts && !state.fonts.unchanged()) {
          retireAppearance();
          return false;
        }
        fonts = captured.fontSettlement;
        const dependencies = fonts?.dependencies;
        if (!dependencies) state.fontDependencies = null;
        else if (state.fontDependencies !== null) {
          state.fontDependencies ??= new Set();
          for (const face of dependencies) state.fontDependencies.add(face);
        }
        state.fonts = captureNativeFontSettlement(state.fontDependencies ?? undefined);
        proof =
          paintEvidence?.rows.length &&
          paint?.sourceIdentity &&
          paint.precision.localExact &&
          metadata &&
          raster.inputIdentity
            ? {
                environment: owner.environment,
                appearanceEpoch: owner.configuration.appearanceEpoch,
                layoutConfigKey: captured.layoutConfigKey,
                appearanceRevision: captured.appearanceRevision,
                directory: captured.geometry,
                fonts: captured.fontSettlement ?? state.fonts,
                stateView: captured.stateView,
                range: paint.range,
                support: paint.support.map(({ from, to }) => ({ from, to })),
                paint: paintEvidence,
                metadata,
                top: row.top,
              }
            : undefined;
        proofFailure = proof
          ? undefined
          : [
              !paintEvidence?.rows.length && "paint-rows",
              !paint?.sourceIdentity && "source",
              !paint?.precision.localExact && "local-exact",
              !raster.inputIdentity && "raster-input",
            ]
              .filter(Boolean)
              .join(",");
        lifetime.throwIfAborted();
        const current = source.snapshot();
        if (
          current.layoutConfigKey !== captured.layoutConfigKey ||
          current.appearanceRevision !== captured.appearanceRevision ||
          owner.configuration.appearanceEpoch !== appearanceEpoch
        )
          return false;
        if (previousInput && previousInput !== sourceInput) {
          retireAppearance();
          return false;
        }
        for (const entry of fine.values()) {
          const previous = entry.fine;
          if (previous?.source === sourceInput && previous.divisor === sourceDivisor)
            entry.fine = { ...placement(previous.sample, previous.pixels), prefix: previous.prefix };
        }
        immediateKey = "";
        return true;
      };
      try {
        if (!sourceInput && !(await prepareSource())) {
          invalidate();
          return;
        }
        // The owner, not its document prefix, anchors the fine sampling grid.
        // Current absolute coordinates are used only when combining its areas.
        const firstSample = Math.floor((from - row.top) / (sourceDivisor * stripRows)) * stripRows,
          first = row.top + firstSample * sourceDivisor,
          batchRows = Math.min(
            Math.ceil(row.height / sourceDivisor - firstSample - 1e-7),
            Math.ceil(Math.ceil((to - first) / sourceDivisor) / stripRows) * stripRows,
          ),
          batchImage = batchRows > stripRows && batchRows * width * 4 <= 2 * 1024 ** 2;
        for (let sample = firstSample, offset = 0; row.top + sample * sourceDivisor < to;) {
          const begin = row.top + sample * sourceDivisor;
          const pixels = Math.max(
              1,
              Math.min(stripRows, Math.ceil(row.height / sourceDivisor - sample - 1e-7)),
            ),
            end = Math.min(to, row.top + (sample + pixels) * sourceDivisor),
            id = [sourceInput, width, sourceDivisor, sample, pixels].join("/"),
            area = placement(sample, pixels);
          let entry = fine.get(id);
          if (entry) reused++;
          if (!entry && archiving) {
            const prefix = await archive.read(id, width, pixels, lifetime);
            if (prefix) {
              restorePrefix(id, prefix, area);
              entry = fine.get(id);
              restored++;
            }
          }
          const captured = !entry;
          if (!entry) {
            if (!raster) {
              if (!(await prepareSource())) {
                invalidate();
                return;
              }
            }
            const rasterStarted = performance.now();
            if (batchImage && !window) {
              // Decode this bounded native window once. Cropping leaves the
              // original fine grid, alpha representation and archive keys
              // intact; a transparent edge cannot inflate every fine source.
              window = await raster!.raster(firstSample * sourceDivisor, batchRows * sourceDivisor, width);
              nativeImages++;
            }
            const bitmap = window
              ? await createImageBitmap(window, 0, offset, width, pixels)
              : await raster!.raster(sample * sourceDivisor, pixels * sourceDivisor, width);
            if (!window) nativeImages++;
            rasterMs += performance.now() - rasterStarted;
            if (lifetime.aborted) {
              bitmap.close();
              lifetime.throwIfAborted();
            }
            fineBytes = remember(fine, id, bitmap, fineBytes, area);
            entry = fine.get(id)!;
            rasterized++;
          } else {
            entry.fine = { ...area, prefix: entry.fine!.prefix };
            fine.delete(id);
            fine.set(id, entry);
          }
          pixelRevision++;
          let start = Math.max(from, begin, row.range.from),
            finish = Math.min(end, row.range.to);
          if (output) {
            // Retain the true outer sample for output halos, as in the
            // published native pyramid. Never invent a background color.
            if (begin <= 0 && row.top === 0) start = Math.min(start, row.range.from);
            if (end >= snapshot.total) finish = Math.max(finish, row.range.to);
          }
          if (finish > start) {
            const prefix = entry.fine!.prefix,
              bitmap = prefix ? undefined : await createImageBitmap(entry.bitmap!);
            if (lifetime.aborted) {
              bitmap?.close();
              lifetime.throwIfAborted();
            }
            const reply = await send(
              {
                type: "append",
                bitmap,
                prefix,
                from: start,
                to: Math.max(start, finish),
                imageTop: begin,
                sourceDivisor,
                keepPrefix: !prefix,
              },
              bitmap ? [bitmap] : [],
            );
            if (reply.prefix) {
              rememberPrefix(id, entry, reply.prefix);
              if (fineBytes > limit * 0.85) archiving = true;
              if (archiving) archive.remember(id, reply.prefix);
            }
            // The ordinary host coalesces completed camera strips into one RAF.
            invalidate();
          }
          sample += pixels;
          offset += pixels;
          if (captured) await idle(lifetime);
        }
      } finally {
        owner.capturing = false;
        window?.close();
        raster?.dispose();
        fragment?.dispose();
      }
      const firstReported = output?.gaps ? Math.max(row.group, reportedThrough + 1) : row.group;
      completed += Math.max(0, row.through - firstReported + 1);
      reportedThrough = Math.max(reportedThrough, row.through);
      owner.work!.pixels.completed = completedBefore + completed;
      owner.work!.layout.completed = Math.max(owner.work!.layout.completed, completed);
      reportWork(owner, "pixels");
      // The frame's camera used the former estimates; its completed original
      // pixels belong to their own geometry and remain available for projection.
      // Recompose the latest camera rather than painting a frame at stale Y.
      if (
        !frameCompatible ||
        source.snapshot().geometry !== frameGeometry ||
        source.snapshot().profile !== snapshot.profile
      ) {
        // Native pixels can finish after the geometry transition that would
        // have projected them. Ask that same current-state dependency path
        // once now; this reads the committed window and never prepares it.
        await reconcileCompleted(lifetime);
        invalidate();
        // A private capture can measure a different placement while the
        // reader's input remains unchanged. Finish the remaining requested
        // native owners once; repeating this same capture cannot reconcile
        // its placement. A genuine reader input change selects a new demand.
        if (source.snapshot().geometry !== frameGeometry || source.snapshot().profile !== snapshot.profile)
          return;
      }
    }
    if (
      !frameCompatible ||
      source.snapshot().geometry !== frameGeometry ||
      source.snapshot().profile !== snapshot.profile
    ) {
      if (
        !frameCompatible &&
        source.snapshot().geometry === frameGeometry &&
        source.snapshot().profile === snapshot.profile
      )
        owner.awaitingPlacement = true;
      invalidate();
      return;
    }
    const result = await send({ type: "finish" });
    if (new URL(location.href).searchParams.has("reader-timing"))
      console.debug(
        "[map cold]",
        JSON.stringify({
          phase: "frame",
          ms: performance.now() - started,
          rasterized,
          reused,
          restored,
          prepareMs,
          sceneMs,
          rasterMs,
          nativeImages,
          fineBytes,
        }),
      );
    return result;
  };
  const warmAhead = (camera: MinimapNativeCamera, environment: string) => {
    if (pending || signal.aborted) return;
    const reading = source.snapshot(),
      // Follow the reader's existing short horizon, bounded by three screens.
      ahead = Math.min(
        reading.viewportHeight * 3,
        reading.viewportHeight + Math.abs(movement.velocity) * 180,
      ),
      range =
        movement.velocity < 0
          ? { from: Math.max(0, camera.from - ahead), to: Math.max(0, camera.from) }
          : { from: Math.min(reading.total, camera.to), to: Math.min(reading.total, camera.to + ahead) },
      target = [identity, reading.geometry, range.from, range.to, camera.width].join("/"),
      warmCamera = { ...camera, ...range };
    if (
      !(range.to > range.from) ||
      warmAttempt === target ||
      fineCoverage(fineParts(warmCamera), range.from, range.to)
    )
      return;
    const controller = new AbortController(),
      lifetime = AbortSignal.any([signal, controller.signal]),
      owner: NativePreparation = {
        key: target,
        controller,
        environment: JSON.stringify([environment, appearanceEpoch]),
        configuration: configurationState,
        warming: true,
        work: { layout: { completed: 0, total: 0 }, pixels: { completed: 0, total: 0 } },
      };
    pending = owner;
    warmAttempt = target;
    // Keep source pixels, not another camera-sized composite. A one-row
    // reduction still constructs the exact reusable area prefixes.
    void render(warmCamera, lifetime, owner, { height: 1, divisor: range.to - range.from, keepArea: false })
      .then((result) => result?.bitmap?.close())
      .catch((error) => {
        if (!lifetime.aborted && error?.name !== "AbortError") console.error("地图邻区准备未完成", error);
      })
      .finally(() => {
        owner.job?.dispose();
        if (lifetime.aborted && warmAttempt === target) warmAttempt = "";
        if (pending === owner) {
          pending = undefined;
          invalidate();
        }
      });
  };
  signal.addEventListener(
    "abort",
    () => {
      cancel();
      clear(fine);
      clear(frames);
      scratch.width = scratch.height = immediate.width = immediate.height = 1;
    },
    { once: true },
  );
  return {
    cancel,
    fontCompletionAccounted(event: FontFaceSetLoadEvent, allowRegional = true) {
      if (configurationState.fonts?.accountsFor(event)) return true;
      if (!allowRegional) return false;
      const current = [...fine.values()].some(
        ({ fine: area }) =>
          area &&
          (area.identity === identity || area.placements?.some((place) => place.identity === identity)),
      );
      if (!current) return false;
      let removed = false;
      const dependencies = new Set<FontFace>();
      let complete = true,
        retained = false;
      for (const [id, entry] of fine) {
        const area = entry.fine!,
          fonts = area.fonts ?? area.proof?.fonts;
        if (!fonts?.accountsFor(event)) {
          entry.bitmap?.close();
          fineBytes -= entry.bytes;
          fine.delete(id);
          prefixes.delete(id);
          removed = true;
          continue;
        }
        if (area.identity === identity || area.placements?.some((place) => place.identity === identity)) {
          retained = true;
          if (!fonts.dependencies) complete = false;
          else for (const face of fonts.dependencies) dependencies.add(face);
        }
      }
      // A missing/unmeasured part has no completed pixels to invalidate.
      // Rebuild the union from the regions that actually survived this event,
      // without waiting for a full-document measurement or advancing the
      // overview environment and discarding their independent ownership.
      configurationState.fontDependencies = complete ? dependencies : null;
      configurationState.fonts = retained
        ? captureNativeFontSettlement(complete ? dependencies : undefined)
        : undefined;
      if (removed) {
        cancel();
        areas.invalidate();
        clear(frames);
        frameBytes = 0;
        preparedCamera = immediateKey = reconciled = failed = "";
        pixelEvictions++;
        pixelRevision++;
        invalidate();
      }
      return true;
    },
    progress: () => progress,
    async prepareTransition(
      next: LogicalMapTransition,
      camera: MinimapNativeCamera,
      environment: string,
      lifetime: AbortSignal,
    ): Promise<PreparedLogicalMapTransition | null> {
      try {
        return await prepareTransition(next, camera, environment, lifetime);
      } catch (error) {
        lifetime.throwIfAborted();
        console.error("地图当前区域的像素投影暂不可用", error);
        return null;
      }
    },
    paint(
      canvas: HTMLCanvasElement,
      camera: MinimapNativeCamera,
      environment: string,
      interactive = false,
      regions?: { from: number; to: number }[],
      prepare = true,
    ): MinimapPaintCoverage | null {
      if (!prepare) cancel();
      const reading = source.snapshot(),
        now = performance.now();
      if (reading.viewportTop !== movement.top)
        movement = {
          top: reading.viewportTop,
          time: now,
          velocity: (reading.viewportTop - movement.top) / Math.max(1, now - movement.time),
        };
      const requested = regions
        ?.map(({ from, to }) => ({ from: Math.max(from, camera.from), to: Math.min(to, camera.to) }))
        .filter(({ from, to }) => to > from);
      if (requested && !requested.length) return null;
      const restrict = (painted: MinimapPaintCoverage | null): MinimapPaintCoverage | null => {
        if (!painted || !requested) return painted;
        const coverage = requested.flatMap((region) =>
          painted.coverage
            .map((part) => ({
              from: Math.max(region.from, part.from),
              to: Math.min(region.to, part.to),
            }))
            .filter(({ from, to }) => to > from),
        );
        return {
          coverage,
          complete: requested.every(
            (region) => coveredMinimapSpan(region, coverage) >= region.to - region.from,
          ),
        };
      };
      const profile = source.snapshot().profile,
        key = [environment, profile, appearanceEpoch].join("/");
      if (key !== identity) {
        traceConfiguration(environment, profile);
        if (!pending?.capturing || pending.environment !== JSON.stringify([environment, appearanceEpoch]))
          cancel();
        identity = key;
        configurationState = {
          identity: key,
          appearanceEpoch,
        };
        failed = "";
        archiving = fineBytes > limit * 0.85;
        immediateKey = "";
      }
      const request = [
        key,
        source.snapshot().geometry,
        camera.from,
        camera.to,
        camera.width,
        camera.height,
        devicePixelRatio,
        requested ? JSON.stringify(requested) : "",
      ].join("/");
      // State and geometry notifications already repaint this camera. Bring
      // retained source pixels to that state immediately; do not wait for a
      // new native capture merely to authorize unrelated completed regions.
      if (
        [...fine.values()].some(
          ({ fine: area }) =>
            area &&
            (area.identity !== identity || area.geometry !== reading.geometry) &&
            !area.placements?.some(
              (place) => place.identity === identity && place.geometry === reading.geometry,
            ),
        )
      )
        void reconcileCompleted(signal).catch((error) => {
          if (!signal.aborted && error?.name !== "AbortError")
            console.error("地图现有像素的状态投影未完成", error);
        });
      const ready = frames.get(request);
      if (ready) {
        if (!pending?.capturing && !pending?.warming) cancel();
        frames.delete(request);
        frames.set(request, ready);
        draw(canvas, ready.bitmap!);
        report("ready");
        if (prepare && !requested) warmAhead(camera, environment);
        return { coverage: requested ?? [{ from: camera.from, to: camera.to }], complete: true };
      }
      const plan = requested ? undefined : coldTilePlan(camera, source.snapshot(), key, limit),
        tiled = plan ? cachedTiles(canvas, camera, request, plan, null) : null;
      if (tiled?.complete) {
        if (!pending?.capturing && !pending?.warming) cancel();
        report("ready");
        if (prepare && !requested) warmAhead(camera, environment);
        return tiled;
      }
      const sampled = cachedFrame(canvas, camera, request, interactive),
        painted = restrict(
          sampled && tiled && plan ? cachedTiles(canvas, camera, request, plan, sampled) : (sampled ?? tiled),
        );
      if (painted?.complete) report("ready");
      if (painted?.complete && !plan) {
        if (!pending?.capturing && !pending?.warming) cancel();
        if (prepare && !requested) warmAhead(camera, environment);
        return painted;
      }
      if (!prepare) return painted;
      // Scrolling can move the camera while the accepted native window is
      // being rasterized. Keep that bounded completed work; the next frame
      // selects current demand after the window releases its private owner.
      if (pending?.capturing) return painted;
      const target = plan ? plan.key + "/" + plan.first + "-" + plan.last : request;
      if (
        pending?.key === target ||
        (plan &&
          pending?.plan?.key === plan.key &&
          plan.first >= pending.plan.first &&
          plan.last <= pending.plan.last) ||
        failed === target ||
        preparedCamera === target
      )
        return painted;
      cancel();
      const controller = new AbortController(),
        lifetime = AbortSignal.any([signal, controller.signal]),
        owner: NonNullable<typeof pending> = {
          key: target,
          controller,
          environment: JSON.stringify([environment, appearanceEpoch]),
          configuration: configurationState,
          plan,
        };
      pending = owner;
      const initialEvictions = pixelEvictions;
      void (async () => {
        // A coarse owner paints complete tiles, including their real outer
        // samples. Count only that finite range; preparation itself supplies
        // the native measurement and pixels in one pass below.
        const observation = plan
          ? {
              ...camera,
              from: Math.min(camera.from, coldTile(plan, plan.first, camera).camera.from),
              to: Math.max(camera.to, coldTile(plan, plan.last, camera).camera.to),
            }
          : camera;
        const observations = requested ?? [observation],
          measurementGroups: number[] = [];
        for (const region of observations) measurementGroups.push(await cameraGroups([region], lifetime));
        const groups = measurementGroups.reduce((sum, count) => sum + count, 0);
        owner.work = {
          layout: { completed: 0, total: groups },
          pixels: { completed: 0, total: groups },
        };
        reportWork(owner, "layout");
        if (plan) {
          // Tile edges can share a native window. Count each actual capture
          // task, including its reusable pixels, without scanning those rows.
          const tileGroups: number[] = [];
          for (let index = plan.first; index <= plan.last; index++) {
            const tile = coldTile(plan, index, camera);
            tileGroups.push(frames.has(tile.key) ? 0 : await cameraGroups([tile.camera], lifetime));
          }
          owner.work.pixels.total = tileGroups.reduce((sum, count) => sum + count, 0);
          reportWork(owner, "pixels");
          for (let index = plan.first; index <= plan.last; index++) {
            lifetime.throwIfAborted();
            const tile = coldTile(plan, index, camera);
            if (frames.has(tile.key)) continue;
            const completedBefore = owner.work.pixels.completed,
              snapshot = source.snapshot(),
              width = Math.ceil(camera.width * (devicePixelRatio || 1)),
              // A resident fine field is cheaper than archive IO. Summaries
              // serve fields that exceed that existing combined budget.
              keepArea =
                archiving || (snapshot.total / (snapshot.sourceWidth / width)) * width * 6 >= limit * 0.85,
              started = performance.now(),
              resident = fineCoverage(
                fineParts(tile.camera),
                Math.max(0, tile.camera.from),
                Math.min(snapshot.total, tile.camera.to),
              ),
              derived =
                keepArea && !resident
                  ? await areas.derive(
                      tile,
                      snapshot,
                      key,
                      lifetime,
                      () => (owner.job ??= createNativeFrameJob(lifetime)),
                    )
                  : undefined,
              result = derived?.bitmap
                ? derived
                : await render(tile.camera, lifetime, owner, {
                    height: tile.pixels,
                    divisor: plan.divisor,
                    keepArea,
                    gaps: derived?.gaps,
                  }),
              bitmap = result?.bitmap;
            if (!bitmap) {
              if (owner.awaitingPlacement) continue;
              return;
            }
            if (lifetime.aborted || pending !== owner || source.snapshot().geometry !== plan.geometry) {
              bitmap.close();
              invalidate();
              return;
            }
            frameBytes = remember(frames, tile.key, bitmap, frameBytes);
            frames.get(tile.key)!.tile = tile;
            owner.work.pixels.completed = completedBefore + tileGroups[index - plan.first];
            reportWork(owner, "pixels");
            invalidate();
            if (derived && new URL(location.href).searchParams.has("reader-timing"))
              console.debug(
                "[map cold]",
                JSON.stringify({
                  phase: derived.gaps ? "mixed-area-tile" : "area-tile",
                  ms: performance.now() - started,
                  level: plan.level,
                  index,
                  sources: derived.sources,
                  gaps: derived.gaps?.length ?? 0,
                }),
              );
            if (result.area) await areas.remember(tile, result.area, lifetime);
            await idle(lifetime);
          }
          return;
        }
        owner.work.pixels.total = await cameraGroups(requested ?? [camera], lifetime);
        reportWork(owner, "pixels");
        const bitmap = (await render(camera, lifetime, owner, undefined, requested))?.bitmap;
        if (!bitmap) return;
        if (lifetime.aborted || pending !== owner) {
          bitmap.close();
          return;
        }
        frameBytes = remember(frames, request, bitmap, frameBytes);
        owner.work.pixels.completed = owner.work.pixels.total;
        reportWork(owner, "pixels");
        invalidate();
      })()
        .then(() => {
          // A completed pixel demand is not another request to prepare its
          // DOM. Geometry/state/camera changes naturally produce a new key.
          if (!lifetime.aborted && owner.awaitingPlacement && initialEvictions === pixelEvictions)
            preparedCamera = target;
          invalidate();
        })
        .catch((error) => {
          if (!lifetime.aborted && !(error instanceof DOMException && error.name === "AbortError")) {
            failed = target;
            report("unavailable");
            console.error("原生地图冷画面尚未完成", error);
          }
        })
        .finally(() => {
          owner.job?.dispose();
          if (pending === owner) {
            pending = undefined;
            invalidate();
          }
        });
      return painted;
    },
  };
}
