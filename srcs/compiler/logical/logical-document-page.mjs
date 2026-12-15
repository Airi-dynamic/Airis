import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { keyOf, digest } from "../storage/content-identity.mjs";
import { renderPreparedContentPage } from "../document/page/page-template.mjs";
import { prepareCompositionPageContent } from "../document/page/composition-page-content.mjs";
import { prepareIncrementalCompositionPageContent } from "./composition/logical-source-composition.mjs";
import { renderLogicalContentTemplate } from "./logical-content-template.mjs";
import { readStoredLogicalRange } from "./storage/logical-range-store.mjs";
import { logicalRangeRows, logicalRangeRefValid } from "../../src/shared/logical/logical-range.mjs";
import {
  LogicalOutputCatalog,
  logicalOutputEntries,
  applicationOutputEntries,
} from "./storage/logical-output-catalog.mjs";
import { mapBoundedIO } from "../execution/resources/bounded-io.mjs";
import { visitSearchProjectionResources } from "../search/projection/search-projection-resources.mjs";
import { withPreparedMetadataScope } from "../article/regions/prepared-region-memo-store.mjs";
import { visitLogicalMountGroupResources } from "./composition/logical-mount-groups.mjs";
import { logicalUnitViewFactory } from "./composition/logical-unit-view-factory.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

/** Formal native multi-source page product. `identity` binds the caller's
 * frozen source inputs and admission recipes; `sources()` lazily supplies the
 * actual admitted source plans with their native headings/section metadata.
 * A runtime-only change can reuse the logical content and physical packs.
 * Returned outputs enter the host's ordinary atomic publication transaction. */
export function renderLogicalDocumentPage(request) {
  // A direct composition host has no render-worker scope. Own the existing
  // bounded metadata connections for this page, rather than reopening a whole
  // SQLite container for every unit read. This scope grants no artifact lease;
  // the normal host continues to own admission and cache retirement exclusion.
  return withPreparedMetadataScope(() => renderOwnedLogicalDocumentPage(request));
}

async function renderOwnedLogicalDocumentPage({
  session,
  identity,
  implementation,
  sourceImplementation = implementation,
  compositionImplementation = sourceImplementation,
  closedImplementation = compositionImplementation,
  nativeImplementation,
  outlineImplementation,
  sources,
  analysisKey,
  kit,
  title,
  input,
  assets,
  signal,
  onWork,
  completedSource,
  pageData = {},
  ...options
}) {
  if (!hash(identity) || !hash(implementation) || typeof sources !== "function" || !title)
    throw Error("Invalid native composed page request");
  if (Object.keys(pageData).some((id) => !/^[a-z][a-z0-9-]*$/u.test(id)))
    throw Error("Invalid native page data marker");
  const pageDataWire = JSON.stringify(pageData);
  const unitViewFactory = await logicalUnitViewFactory(nativeImplementation),
    getUnitViewFactory = async (implementation) =>
      implementation && implementation !== unitViewFactory.implementation
        ? logicalUnitViewFactory(implementation)
        : unitViewFactory;
  const page = options.pageRelative ?? options.output,
    rendererIdentity = outlineImplementation ?? digest(await readFile(kit)),
    sourceContentDigest = keyOf(
      "composed-document-page/6",
      identity,
      sourceImplementation,
      compositionImplementation,
      closedImplementation,
      analysisKey,
      rendererIdentity,
      title,
      page,
      Boolean(options.memberPresentation),
      Boolean(options.sourceProjections),
      unitViewFactory?.implementation ?? null,
    ),
    contentDigest = keyOf(sourceContentDigest, digest(pageDataWire), options.additionalOutputs ?? null),
    store = session.store,
    minimapDelivery = options.minimapDelivery ?? input.minimap !== false;
  const rendered = await renderPreparedContentPage({
    ...options,
    session,
    input,
    assets,
    signal,
    minimapDelivery,
    content: {
      digest: contentDigest,
      prepare: async ({ assets: renderAssets, signal, onWork: pageWork }) => {
        const renderer = await import(pathToFileURL(kit)),
          work = (value) => {
            onWork?.(value);
            pageWork(value);
          };
        let built = false,
          content;
        const readContent = async (value) => {
          if (!hash(value?.body)) return false;
          const bytes = await store.get(value.body);
          if (!bytes) return false;
          try {
            content = JSON.parse(bytes);
          } catch (error) {
            if (error instanceof SyntaxError) return false;
            throw error;
          }
          return (
            hash(content?.document?.manifest) &&
            hash(content?.projection?.body) &&
            logicalRangeRefValid(content.outputs) &&
            logicalRangeRefValid(content.applicationOutputs)
          );
        };
        const result = await session.node(
          "composed-document-content",
          1,
          { page, title, includeInSite: input.searchIncludeInSite !== false },
          [sourceContentDigest],
          async () => {
            built = true;
            let previous;
            if (options.sourceProjections && options.previousPage?.pageTemplate?.body) {
              const templateBytes = await store.get(options.previousPage.pageTemplate.body);
              const template = templateBytes && JSON.parse(templateBytes);
              const previousBytes = template?.nativeContent && (await store.get(template.nativeContent));
              previous = previousBytes && JSON.parse(previousBytes);
            }
            const prepare = options.sourceProjections
              ? prepareIncrementalCompositionPageContent
              : prepareCompositionPageContent;
            content = await prepare({
              sources: sources(signal, { pageRelative: page, onWork: work }),
              store,
              session,
              implementation: options.sourceProjections ? sourceImplementation : compositionImplementation,
              compositionImplementation,
              closedImplementation,
              analysisKey,
              rendererIdentity,
              previous,
              completedSource,
              contributionProjections: Boolean(options.sourceProjections),
              unitViewFactory,
              getUnitViewFactory,
              renderOutline: (navigation) => renderer.renderDocumentOutline(navigation),
              renderOutlineEntries:
                typeof renderer.renderDocumentOutlineEntries === "function"
                  ? (navigation, state) => renderer.renderDocumentOutlineEntries(navigation, state)
                  : undefined,
              page,
              title,
              includeInSite: input.searchIncludeInSite !== false,
              memberPresentation: Boolean(options.memberPresentation),
              signal,
              onWork: work,
            });
            // Native inline page digests bind their original JSON property
            // order. The generic memo canonicalizes values, so store only the
            // address of these exact producer bytes in that memo.
            return { body: await store.put(JSON.stringify(content)) };
          },
          {
            signal,
            verify: (value) => hash(value?.body),
            restore: async (value) => {
              if (!(await readContent(value)) || !(await store.has(content.document.manifest))) return false;
              const batch = [];
              const present = async () => {
                const values = await mapBoundedIO(batch, 8, ([, body]) => store.has(body), { signal });
                batch.length = 0;
                return values.every(Boolean);
              };
              try {
                for await (const entry of logicalOutputEntries(store, content.outputs, signal)) {
                  batch.push(entry);
                  if (batch.length === 32 && !(await present())) return false;
                }
                for await (const entry of applicationOutputEntries(
                  store,
                  content.applicationOutputs,
                  signal,
                )) {
                  batch.push(entry);
                  if (batch.length === 32 && !(await present())) return false;
                }
                if (!(await present())) return false;
                await visitSearchProjectionResources(store, content.projection, { signal });
                await visitLogicalMountGroupResources(store, content.document.mountGroups, { signal });
                for await (const _ of logicalRangeRows(
                  content.palette,
                  (ref) => readStoredLogicalRange(store, ref, signal),
                  { signal },
                ))
                  signal?.throwIfAborted();
                if (content.placedSources)
                  for await (const { value } of logicalRangeRows(
                    content.placedSources,
                    (ref) => readStoredLogicalRange(store, ref, signal),
                    { signal },
                  ))
                    if (!(await store.has(value.body))) return false;
                return true;
              } catch (error) {
                if (
                  [
                    "LOGICAL_OUTPUTS_UNAVAILABLE",
                    "SEARCH_PROJECTION_UNAVAILABLE",
                    "LOGICAL_RANGE_UNAVAILABLE",
                  ].includes(error.code)
                )
                  return false;
                throw error;
              }
            },
          },
        );
        if (!content && !(await readContent(result.value))) throw Error("Native page content disappeared");
        const manifestBytes = await store.get(content.document.manifest);
        if (!manifestBytes) throw Error("Composed document manifest disappeared");
        const manifest = JSON.parse(manifestBytes);
        const markers = JSON.parse(pageDataWire);
        const markerOutputs = await options.preparePageData?.({ markers, content, manifest, signal });
        const { html, full } = await renderLogicalContentTemplate({
          store,
          content,
          manifest,
          renderer,
          input,
          title,
          assets: renderAssets,
          minimapDelivery,
          pageData: markers,
          signal,
        });
        const catalog = await LogicalOutputCatalog.open(store, signal);
        let outputs;
        try {
          for await (const [file, body] of logicalOutputEntries(store, content.outputs, signal))
            catalog.includeOutput(file, body);
          if (options.additionalOutputs)
            for await (const [file, body] of logicalOutputEntries(store, options.additionalOutputs, signal))
              catalog.includeOutput(file, body);
          if (markerOutputs)
            for await (const [file, body] of logicalOutputEntries(store, markerOutputs, signal))
              catalog.includeOutput(file, body);
          outputs = await catalog.finish();
        } finally {
          await catalog.dispose();
        }
        work({
          compositionPageContentBuilt: Number(built),
          compositionPageContentReused: Number(!built),
          compositionPageFullHtml: Number(full),
        });
        return {
          html,
          outputs,
          ...(content.document.mountGroups ? { mountGroups: content.document.mountGroups } : {}),
          projection: { ...content.projection, version: contentDigest },
          patched: {},
          contentEvidence: content.contentEvidence,
          reference: result.value.body,
        };
      },
    },
  });
  const bytes = await store.get(rendered.nativeContent);
  if (!bytes) throw Error("Native page content disappeared before delivery");
  signal?.throwIfAborted();
  return { ...rendered, applicationOutputs: JSON.parse(bytes).applicationOutputs };
}
