import { keyOf } from "../storage/content-identity.mjs";
import { currentObservation } from "../../platform/task-progress.mjs";
import { LogicalOutputCatalog, logicalOutputEntries } from "../logical/storage/logical-output-catalog.mjs";
import { logicalRangeRefValid } from "../../src/shared/logical/logical-range.mjs";
import { mapBoundedIO } from "../execution/resources/bounded-io.mjs";
import { packContentPayloads } from "./payload/content-payload-pack.mjs";
import { readContentPayloadPackState, contentPackTrustedPayloads } from "./payload/content-payload-state.mjs";
import { placeLogicalReaderWindow } from "../../render/reader/logical-reader-entry.mjs";
import { prepareContentReadingGroupProduct } from "./reading/content-reading-group-product.mjs";
import { openOutputPreparation } from "../output/completed-stage-retention.mjs";
import { payloadMountLayout } from "./payload/content-payload-mount-rows.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

/** Hosts bind the physical phase separately from logical page production.
 * Its own implementation key owns pack placement and restore semantics. */
export const contentPageTransport = Object.freeze({
  prepare: prepareContentPageProduct,
  readPrevious: readContentPayloadPackState,
  trustedPayloads: contentPackTrustedPayloads,
});

/** Physical placement is a product of the logical template and its complete
 * resource closure. Runtime tags and batch addresses are bound afterwards.
 * A hit verifies the delivered packs/direct resources, without unfolding the
 * logical members or the previous generation's pack membership tables. */
export async function prepareContentPageProduct({
  session,
  template,
  payloadDirectory,
  mountGroups,
  logicalProducts,
  implementation,
  page,
  logicalWindow,
  minimapDelivery = !logicalWindow,
  prepare,
  acceptTemplate,
  physicalOutputs,
  committedOutputRoot,
  sourcePreparationInputs,
  signal,
}) {
  let built = false,
    html,
    outputs;
  const result = await session.node(
    "page-physical-template",
    1,
    { page, logicalWindow, minimapDelivery },
    [
      implementation,
      template,
      keyOf(payloadDirectory),
      ...(mountGroups ? [keyOf(mountGroups)] : []),
      ...(logicalProducts ? [keyOf(logicalProducts)] : []),
    ],
    async () => {
      built = true;
      const progress = currentObservation();
      progress?.current(page, "读取逻辑页面与上次交付目录");
      const { previous } = await prepare();
      const bytes = await session.store.get(template);
      if (!bytes)
        throw Object.assign(Error("Missing logical page template"), { code: "PAGE_PAYLOADS_UNAVAILABLE" });
      html = bytes.toString("utf8");
      if (logicalWindow) html = placeLogicalReaderWindow(html);
      if (!minimapDelivery) html = html.replace(/<html\b/u, '<html data-reading-map-disabled="1"');
      const catalog = await LogicalOutputCatalog.open(session.store, signal);
      try {
        const preparation =
          logicalProducts && sourcePreparationInputs
            ? await openOutputPreparation({
                store: session.store,
                inputs: sourcePreparationInputs,
                pages: [page],
                sharedOutputs: {},
                signal,
              })
            : null;
        // Direct HTML already names its coarse shard resources. Only native
        // inspection products need the additional logical reading recipes.
        const readingGroups = logicalProducts
          ? await prepareContentReadingGroupProduct({
              session,
              store: session.store,
              page,
              products: logicalProducts,
              mountGroups,
              payloads: catalog,
              deferOutputs: true,
              previous,
              previousReading: await preparation?.previousReading(page),
              completed: preparation ? (node) => preparation.completedReading(page, node) : undefined,
              signal,
            })
          : {};
        const packed = await packContentPayloads({
          progress,
          store: session.store,
          html,
          payloads: {
            roots: [payloadDirectory, readingGroups.outputs].filter(Boolean),
            async *entries() {
              yield* logicalOutputEntries(session.store, payloadDirectory, signal);
              if (readingGroups.outputs)
                yield* logicalOutputEntries(session.store, readingGroups.outputs, signal);
            },
          },
          mountGroups: readingGroups.groups,
          readingScopes: readingGroups.scopes,
          contentRoot: readingGroups.contentRoot,
          flowRoot: readingGroups.flowRoot,
          textLayoutRoot: readingGroups.textLayoutRoot,
          readingImplementation: readingGroups.readingImplementation,
          reading: readingGroups.reading,
          session,
          previousSemantic: await preparation?.previousSemanticReading(page),
          completedSemantic: preparation
            ? (node) => preparation.completedSemanticReading(page, node)
            : undefined,
          layout: logicalProducts
            ? await payloadMountLayout(session.store, logicalProducts, signal)
            : undefined,
          page,
          previous,
          physicalOutputs,
          committedOutputRoot,
          signal,
        });
        html = packed.html;
        outputs = packed.outputs;
        catalog.clear();
        for (const [file, body] of Object.entries(outputs)) catalog.includeOutput(file, body);
        return {
          template: await session.store.put(html),
          outputs: await catalog.finish(),
          state: packed.state,
          work: { ...packed.work, ...readingGroups.work },
        };
      } finally {
        await catalog.dispose();
      }
    },
    {
      signal,
      verify: (value) =>
        Boolean(
          hash(value?.template) &&
          hash(value.state) &&
          logicalRangeRefValid(value.outputs) &&
          value.work &&
          typeof value.work === "object" &&
          !Array.isArray(value.work) &&
          Object.values(value.work).every((n) => Number.isFinite(n) && n >= 0),
        ),
      restore: async (value) => {
        const checked = currentObservation()?.meter("physicalOutputs", { unit: "复核文件" });
        const bytes = await session.store.get(value.template);
        if (!bytes || !(await session.store.has(value.state))) return false;
        if (!acceptTemplate(bytes.toString("utf8"))) return false;
        const restored = {},
          pending = [];
        const accept = async () => {
          const present = await mapBoundedIO(
            pending,
            Math.min(8, session.store.writeConcurrency ?? 8),
            ([file, body]) => physicalOutputs?.[file] === body || session.store.has(body),
            { signal },
          );
          if (!present.every(Boolean)) return false;
          checked?.add(pending.length);
          for (const [file, body] of pending) restored[file] = body;
          pending.length = 0;
          return true;
        };
        try {
          for await (const entry of logicalOutputEntries(session.store, value.outputs, signal)) {
            pending.push(entry);
            if (pending.length === 32 && !(await accept())) return false;
          }
          if (!(await accept())) return false;
        } catch (error) {
          if (error.code !== "LOGICAL_OUTPUTS_UNAVAILABLE") throw error;
          return false;
        }
        html = bytes.toString("utf8");
        outputs = restored;
        return true;
      },
    },
  );
  const work = result.value.work;
  return {
    html,
    outputs,
    state: result.value.state,
    work: {
      ...work,
      ...(!built
        ? {
            pageContentPackRetainedRecords: work.pageContentPackedRecords,
            pageContentPacksProduced: 0,
            pageContentPacksRetained: work.pageContentPacksProduced + work.pageContentPacksRetained,
            pageContentPackSourceBytes: 0,
            pageContentDirectoryBuilt: 0,
            pageContentDirectoryReused: Number(work.pageContentDirectoryPages > 0),
            pageReadingGroupsBuilt: 0,
            pageReadingGroupsReused: 0,
          }
        : {}),
      pagePhysicalTemplateBuilt: Number(built),
      pagePhysicalTemplateReused: Number(!built),
    },
  };
}
