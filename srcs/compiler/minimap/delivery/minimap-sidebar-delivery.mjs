import { prepareNativeSidebarRows } from "../source/minimap-sidebar-dispatch.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { minimapBlockFontProfile } from "../raster/minimap-font-profile.mjs";
import { minimapStyleDependencies } from "../source/minimap-style-dependencies.mjs";
import { minimapCacheInputs } from "./minimap-cache-inputs.mjs";
import {
  minimapSidebarCheckpointInputs,
  validMinimapSidebarCheckpoint,
  minimapSidebarCheckpointPresent,
  readMinimapSidebarCheckpoint,
} from "../source/minimap-sidebar-checkpoint.mjs";
import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import { NativeMinimapRangePublisher } from "./minimap-native-range.mjs";
import { NativeMinimapRowSource } from "../logical/minimap-logical-source.mjs";
import { pageMinimapTiles } from "./minimap-tile-directory.mjs";

const captures = new WeakMap();
function deferred() {
  let resolve, reject;
  const promise = new Promise((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  // A cancellation may precede the cold compute reaching its Node barrier.
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

const sources = new WeakMap();
/** Capture navigation while the real source pane still owns its widths and
 * inherited environment. A later capture consumes this exact adapter once. */
export function prepareMinimapSidebarSource({ page, pageName, programs, css }) {
  let pending = sources.get(page);
  if (pending) return pending;
  pending = (async () => {
    await page.minimapBrowserPhase?.({ prepared: false });
    await page.addScriptTag({ content: programs.sidebarProof });
    await page.addScriptTag({ content: programs.sidebarLayout });
    await page.addScriptTag({ content: programs.sidebar });
    const plan = minimapStyleDependencies(css);
    return page.evaluate(
      async (name, plan) => {
        window.minimapSidebarBuild = await window.createBuildSidebars(name, plan);
        return window.minimapSidebarBuild?.inventory() ?? null;
      },
      pageName,
      plan,
    );
  })();
  sources.set(page, pending);
  pending.catch(() => {
    if (sources.get(page) === pending) sources.delete(page);
  });
  return pending;
}
export async function freezeMinimapSidebarSource({ page, css, inputs }) {
  const plan = minimapStyleDependencies(css);
  return page.evaluate(
    (plan, captured) => {
      const previous = window.minimapSidebarBuild;
      if (!previous) return false;
      const source = captured ?? previous.captureSourceInputs();
      previous.dispose();
      window.minimapSidebarBuild = window.createBuildSidebarsFromInputs(source, plan);
      return true;
    },
    plan,
    inputs ?? null,
  );
}
/** Sidebars use the document's immutable geometry/pixel store and compositor.
 * A row edit invalidates its own native layout and the strips containing it. */
export async function captureMinimapSidebars({
  composeAtlas,
  captureAtlas,
  completeAtlas,
  programs,
  proofAlgorithm,
  layoutAlgorithm,
  productAlgorithm,
  page,
  pageName,
  profile,
  mapWidth = 128,
  mapHeight = profile.viewportHeight ?? 900,
  environment,
  css,
  version,
  session,
  pixelProcessor,
  pixelAlgorithm,
  overviewAlgorithm,
  paintAlgorithm,
  nativePixelAlgorithm,
  cacheInputs = minimapCacheInputs(css),
  saveReference,
  signal,
  onProgress,
}) {
  const runtime = programs.sidebar;
  const inventory = await prepareMinimapSidebarSource({ page, pageName, programs, css });
  sources.delete(page);
  if (!inventory) return { complete: async () => ({}), cancel: async () => {} };
  let disposed = false;
  const dispose = async () => {
    if (!disposed) {
      disposed = true;
      await page.evaluate(() => window.minimapSidebarBuild.dispose());
    }
  };
  try {
    const { input, fontsReady } = await page.evaluate(() => ({
      input: window.minimapSidebarBuild.checkpointInput(),
      fontsReady: document.fonts.status === "loaded",
    }));
    // Preserve checkpoint timing. An unfinished font load retains setup capacity.
    if (fontsReady) await page.minimapBrowserPhase?.({ prepared: true });
    if (
      input?.version !== 1 ||
      input.pageName !== pageName ||
      !input.profiles ||
      typeof input.css !== "string" ||
      !Array.isArray(input.environment?.html) ||
      !Array.isArray(input.environment?.body) ||
      !Array.isArray(input.nativeEnvironment?.html) ||
      !Array.isArray(input.nativeEnvironment?.body)
    )
      throw Error("Invalid sidebar checkpoint input");
    const dependency = keyOf(css, version, proofAlgorithm, layoutAlgorithm, productAlgorithm, runtime);
    const checkpointInputs = minimapSidebarCheckpointInputs(input, profile, environment);
    const parameters = { ...checkpointInputs, inventory, mapWidth, mapHeight, pageName },
      dependencies = [
        dependency,
        pixelAlgorithm,
        overviewAlgorithm,
        paintAlgorithm,
        nativePixelAlgorithm,
        programs.atlas,
      ],
      key = keyOf(parameters, dependencies);
    let flights = captures.get(session);
    if (!flights) captures.set(session, (flights = new Map()));
    const existing = flights.get(key);
    if (existing) {
      await dispose();
      // A projected profile can share an unfinished cold checkpoint even when
      // jobs differ. Do not wait here or release its owner's Node barrier: the
      // owner may be an earlier profile on this same browser lane.
      return {
        waitForNodeOwner: () => existing.pending,
        complete: async () => {
          const surfaces = await existing.pending;
          for (const ref of existing.references) saveReference(ref);
          onProgress?.({
            phase: "native-sidebar-profile",
            theme: profile.theme,
            viewportWidth: profile.viewportWidth,
            dpr: profile.dpr,
            reused: true,
            references: existing.references.length,
          });
          return surfaces;
        },
        cancel: existing.cancel,
      };
    }
    const captured = deferred(),
      resume = deferred();
    let reused = false,
      nodeWorkingBytes = 0;
    const flight = {
      cancel: async (error) => {
        resume.reject(error);
        await flight.pending.catch(() => {});
      },
    };
    const interrupted = () => resume.reject(signal.reason);
    if (signal?.aborted) interrupted();
    else signal?.addEventListener("abort", interrupted, { once: true });
    flights.set(key, flight);
    const pending = session
      .node(
        "minimap-native-sidebar-profile",
        2,
        parameters,
        dependencies,
        async () => {
          const result = {},
            references = new Set(),
            surfaces = [],
            rowStyles = minimapStyleDependencies(input.css),
            sidebarCacheInputs = minimapCacheInputs(input.css);
          await page.evaluate((plan) => window.minimapSidebarBuild.setDependenciesPlan(plan), rowStyles);
          const proofDependency = keyOf(
              version,
              input.nativeCss ?? input.css,
              checkpointInputs.input.nativeEnvironment,
              proofAlgorithm,
              rowStyles,
            ),
            layoutDependency = keyOf(
              version,
              input.nativeCss ?? input.css,
              checkpointInputs.input.nativeEnvironment,
              layoutAlgorithm,
            );
          const remember = (digest) => {
            if (typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest))
              throw Error("Invalid sidebar output reference");
            references.add(digest);
            return digest;
          };
          for (const [kind, count] of Object.entries(inventory)) {
            if (!count) continue;
            const shape = input.profiles[kind];
            if (!shape) throw Error("Missing sidebar checkpoint profile: " + kind);
            if (shape.width < 1) throw Error("Missing build sidebar width: " + kind);
            const paged = Boolean(input.logicalOutline) && kind === "outline",
              rows = [],
              temporary = paged ? new NativeMinimapRangePublisher(session.store, () => {}, signal) : null,
              publisher = paged
                ? new NativeMinimapRangePublisher(session.store, (_, hash) => remember(hash), signal)
                : null,
              sourceRows = paged ? new LogicalRangeWriter(temporary.emit, { inlineBytes: 4096 }) : null,
              directoryRows = paged ? new LogicalRangeWriter(publisher.emit, { inlineBytes: 4096 }) : null,
              geometryRows = paged ? new LogicalRangeWriter(publisher.emit, { inlineBytes: 4096 }) : null;
            let top = 0,
              fontDependencies = 0;
            let completed = 0;
            for await (const batch of prepareNativeSidebarRows({
              session,
              page,
              kind,
              count,
              shape,
              profile,
              environment,
              proofDependency,
              layoutDependency,
              cacheInputs: sidebarCacheInputs,
              signal,
            }))
              for (const { input, proof, cached, cache } of batch) {
                fontDependencies |= proof.value;
                const value = cached.value;
                // Outline rows have two pixels of margin on either side. The native
                // measured box excludes margins, as does the live sidebar's committed index.
                const gap = input.gap,
                  position = top + gap / 2;
                const row = {
                  id: input.id,
                  top: position,
                  height: value.height,
                  visible: true,
                  digest: value.body,
                  paint: keyOf(
                    value.paint,
                    minimapBlockFontProfile(cache.profile, proof.value),
                    cache.environment,
                  ),
                };
                if (paged) {
                  sourceRows.append({ ...row, gap }, value.height + gap);
                  directoryRows.append({ id: input.id, height: value.height, gap }, value.height + gap);
                  geometryRows.append({ ordinal: completed }, value.height + gap);
                  await temporary.flush();
                  await publisher.flush();
                } else rows.push(row);
                top += value.height + gap;
                if (++completed % 40 === 0 || completed === count)
                  onProgress?.({
                    theme: profile.theme,
                    viewportWidth: profile.viewportWidth,
                    dpr: profile.dpr,
                    surface: kind,
                    completed,
                    total: count,
                  });
              }
            const rowDirectory = directoryRows?.finish(),
              geometry = geometryRows?.finish(),
              sourceDirectory = sourceRows?.finish();
            await temporary?.flush(true);
            await publisher?.flush(true);
            const atlasOptions = {
              script: programs.atlas,
              ...(paged
                ? {
                    source: new NativeMinimapRowSource(
                      { rowDirectory: sourceDirectory },
                      session.store,
                      signal,
                    ),
                  }
                : { placed: rows }),
              total: top,
              profile: minimapBlockFontProfile(
                {
                  ...cacheInputs({ html: "" }, profile, environment).profile,
                  width: shape.width,
                  fontSignature: shape.fontSignature,
                  background: shape.background,
                },
                fontDependencies,
              ),
              mapWidth,
              mapHeight,
              page,
              session,
              pixelProcessor,
              pixelAlgorithm: keyOf(css, version, pixelAlgorithm, overviewAlgorithm),
              paintAlgorithm,
              nativePixelAlgorithm: keyOf(css, version, nativePixelAlgorithm, paintAlgorithm),
              saveReference: remember,
              signal,
              onProgress: (progress) =>
                onProgress?.({
                  theme: profile.theme,
                  viewportWidth: profile.viewportWidth,
                  dpr: profile.dpr,
                  surface: kind,
                  ...progress,
                }),
            };
            const atlas = captureAtlas
              ? await captureAtlas(atlasOptions)
              : { overviews: await composeAtlas(atlasOptions) };
            nodeWorkingBytes = Math.max(nodeWorkingBytes, atlas.nodeWorkingBytes ?? 0);
            surfaces.push({
              kind,
              shape,
              total: top,
              ...(paged
                ? {
                    rowDirectory,
                    geometry,
                    logicalOutline: input.logicalOutline.root.digest,
                  }
                : { rows: rows.map(({ digest, paint, ...row }) => row) }),
              atlas,
            });
          }
          await dispose();
          captured.resolve();
          await resume.promise;
          signal?.throwIfAborted();
          for (const { kind, shape, total, atlas, ...directory } of surfaces) {
            const overviews = completeAtlas ? await completeAtlas(atlas) : atlas.overviews;
            result[kind] = { ...shape, mapWidth, total, ...directory, overviews };
            await pageMinimapTiles(
              [{ sidebars: { [kind]: result[kind] } }],
              session.store,
              { set: (_, hash) => remember(hash) },
              signal,
            );
          }
          return { version: 2, surfaces: JSON.stringify(result), references: [...references].sort() };
        },
        {
          signal,
          verify: validMinimapSidebarCheckpoint,
          restore: (value) => minimapSidebarCheckpointPresent(session.store, value, signal),
          onCache: (row) => {
            if (row.status === "reused") reused = true;
          },
        },
      )
      .then((product) => {
        flight.references = product.value.references;
        for (const ref of product.value.references) saveReference(ref);
        onProgress?.({
          phase: "native-sidebar-profile",
          theme: profile.theme,
          viewportWidth: profile.viewportWidth,
          dpr: profile.dpr,
          reused,
          references: product.value.references.length,
        });
        return readMinimapSidebarCheckpoint(product.value);
      })
      .finally(async () => {
        signal?.removeEventListener("abort", interrupted);
        try {
          await dispose();
        } finally {
          if (flights.get(key) === flight) flights.delete(key);
        }
      });
    flight.pending = pending;
    void pending.then(captured.resolve, captured.reject);
    await captured.promise;
    return {
      complete() {
        resume.resolve();
        return pending;
      },
      cancel: flight.cancel,
      get nodeWorkingBytes() {
        return nodeWorkingBytes;
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
