import path from "node:path";
import { readFile } from "node:fs/promises";
import { outputPath } from "../../output/output-path.mjs";
import { isInlineAppOutput } from "../../../src/shared/wire/inline-app-path.mjs";
import { articleShellFile } from "../../../src/shared/wire/inline-payload.mjs";
import { mediaPayload } from "../../../plugins/markdown/media-fence.mjs";
import { storeNativeSearchSeed } from "../../search/seed/native-search-seed-store.mjs";
import { storeRichHeadingAddresses } from "../../logical/composition/logical-addresses.mjs";
import { storeLogicalOwnerAddresses } from "../../logical/logical-owner-addresses.mjs";
import { LogicalOutputCatalog } from "../../logical/storage/logical-output-catalog.mjs";
import { storeLogicalRangeRoots } from "../../logical/storage/logical-range-store.mjs";
import { logicalRangeRefValid } from "../../../src/shared/logical/logical-range.mjs";
import { externalizeSearchSeed, preloadPageSearchSeed } from "../../../render/search/prepare-search-html.mjs";
import { compactArticleShell, compactReaderNavigation } from "../../../render/content/inline-payload.mjs";
import { serializeSearchSeed } from "../../search/seed/search-seed-plan.mjs";
import { spliceStoredParagraphPage } from "../../article/regions/stored-paragraph-page.mjs";
import { UnitPayloadDirectory } from "../../article/catalog/unit-payload-directory.mjs";
import { unitDeliveryResource } from "../../article/units/unit-delivery-reader.mjs";
import { canonical, digest, keyOf } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/storage-access.mjs";
import { createPhaseTimers } from "../../../scripts/phase-timer.mjs";
import { canonicalPageHtml } from "../../../scripts/page/page-version.mjs";
import { saveSearchProjection } from "../../search/projection/search-projection.mjs";
import { visitSearchProjectionResources } from "../../search/projection/search-projection-resources.mjs";
import {
  resourceWrappers,
  sharedResourceTags,
  liveReaderStylePattern,
  inlineSharedReaderFonts,
  attachNativeReaderStyles,
  rawReaderCssTag,
} from "../../renderer/assets/shared-resources.mjs";
import { readerCompanions } from "../../../scripts/page/browser/reader-companions.mjs";
import { navigationScript } from "../../navigation/navigation-markup.mjs";
import { navigationScript as navigationRecordScript } from "../../navigation/records/navigation-record-markup.mjs";
import { saveArticleDeliveryPlan, articleDeliveryStoreWork } from "../../article/article-delivery-store.mjs";
import { attachNativeMinimapRequest } from "../../minimap/delivery/minimap-native-request.mjs";
import { placeReaderEntry } from "../../../render/reader/reader-entry.mjs";
import { preloadReaderEntry } from "../../../render/reader/preload-reader-entry.mjs";
import { bindingNames, pageApplicationIdentity, pageShellIdentity } from "./page-application.mjs";

const assetNames = ["css", "clientJS", "diagramJS"];
const slotNames = [...assetNames, ...bindingNames];
const addressNames = ["indexFile", "releaseFile"];
const isAddressSlot = (name) => addressNames.includes(name.replace(/Encoded$/u, ""));
export function pageTemplateSlots(identity) {
  const slots = Object.fromEntries(slotNames.map((name) => [name, `/*airi-page-slot:${identity}:${name}*/`]));
  for (const name of addressNames) {
    // URI encoding stays distinct from the raw attribute spelling.
    slots[name] = `airi-page-address:${identity}:${name}`;
    slots[name + "Encoded"] = encodeURIComponent(slots[name]);
  }
  return slots;
}
const escapeAttribute = (value) =>
  value.replace(
    /[&<>"']/gu,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#x27;",
      })[char],
  );
const payloadPath = /^(?:content-shards|toc-ranges|search-seeds|reading-map|demo-assets)\/[a-f0-9]{64}\.bin$/;
const contentAddress = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const invalidTemplate = (message) => Object.assign(Error(message), { code: "INVALID_PAGE_TEMPLATE" });

export function pageRuntimeIdentity(
  assets,
  sharedResources = null,
  navigationRuntime = null,
  navigationStyles = null,
  usedAssets = assetNames,
) {
  return pageApplicationIdentity(
    pageShellIdentity(assets),
    sharedResources ?? assets,
    usedAssets,
    sharedResources?.fonts,
    navigationRuntime,
    navigationStyles?.hash,
  );
}

/** Compile substitution sites once into typed slots. Substitution never scans
 * author content or inserted asset bytes on the hot path. */
export function pageTemplateParts(html, slots, wholeTags = false) {
  const matches = [];
  for (const [name, token] of Object.entries(slots)) {
    if (isAddressSlot(name)) {
      let from = 0;
      for (;;) {
        const at = html.indexOf(token, from);
        if (at < 0) break;
        matches.push({ name, token, at });
        from = at + token.length;
      }
      continue;
    }
    const at = html.indexOf(token);
    if (at < 0 && name === "diagramJS") continue;
    if (at < 0 || html.indexOf(token, at + token.length) !== -1)
      throw invalidTemplate(`page template slot must occur exactly once: ${name}`);
    if (wholeTags && assetNames.includes(name)) {
      const [before, after] = resourceWrappers[name];
      if (
        html.slice(at - before.length, at) !== before ||
        html.slice(at + token.length, at + token.length + after.length) !== after
      )
        throw invalidTemplate(`invalid page resource wrapper: ${name}`);
      matches.push({ name, token: before + token + after, at: at - before.length });
    } else matches.push({ name, token, at });
  }
  matches.sort((a, b) => a.at - b.at);
  const parts = [];
  let start = 0;
  for (const { name, token, at } of matches) {
    parts.push(
      html.slice(start, at),
      isAddressSlot(name)
        ? { asset: name.replace(/Encoded$/u, ""), encoding: name.endsWith("Encoded") ? "uri" : "html" }
        : { asset: name },
    );
    start = at + token.length;
  }
  parts.push(html.slice(start));
  return parts;
}

function bindPageAssets(parts, assets) {
  return parts
    .map((part) => {
      if (typeof part === "string") return part;
      if (addressNames.includes(part?.asset) && ["uri", "html"].includes(part.encoding)) {
        if (typeof assets[part.asset] !== "string") throw Error("Missing page template address");
        return escapeAttribute(
          part.encoding === "uri" ? encodeURIComponent(assets[part.asset]) : assets[part.asset],
        );
      }
      if (!slotNames.includes(part?.asset) || typeof assets[part.asset] !== "string")
        throw Error(`invalid or missing page template asset: ${part?.asset}`);
      return assets[part.asset];
    })
    .join("");
}

/** JSON syntax cannot complete one of these quote-free slot tokens across
 * property boundaries. JSON.stringify also leaves every token character
 * unchanged inside a string, so scan the giant HTML directly and serialize
 * only the smaller non-body inputs. */
export function assertNoPageSlotCollision(input, document, semanticAssets, slots) {
  const { html, ...metadata } = document;
  const otherInput = JSON.stringify([input, metadata, semanticAssets]);
  const tokens = Object.values(slots);
  // All generated slots have this fixed prefix. Retain its absence as an
  // advisory proof for a subsequently verified plain-paragraph substitution.
  const prefixAbsent = ["/*airi-page-slot:", "airi-page-address"].every(
    (prefix) => !html.includes(prefix) && !otherInput.includes(prefix),
  );
  if (prefixAbsent) return true;
  for (const token of tokens)
    if (html.includes(token) || otherInput.includes(token))
      throw Error("page template slot collides with author input");
  return false;
}

/** The page structure is independent of CSS and client program bytes. The
 * existing renderer, diagnostics, search projection and payload transforms run
 * exactly once on a miss; a hit validates every referenced immutable object.
 * One build schedules each source path once, so these path-keyed nodes cannot
 * compete across document workers. */
export async function renderCachedPage(options) {
  return renderContentPage(options);
}

/** A native content producer supplies its own logical template and closure.
 * Physical packs, runtime binding, snapshots and delivery use the same page
 * product as ordinary authored documents. It is not a compiled Markdown value. */
export async function renderPreparedContentPage(options) {
  if (
    !contentAddress(options.content?.digest) ||
    typeof options.content.prepare !== "function" ||
    options.compiled !== undefined
  )
    throw Error("invalid native page content producer");
  return renderContentPage(options);
}

async function renderContentPage(options) {
  let pagePayloads,
    previousContentPacks,
    stateMs = 0;
  const previous = async () => {
    if (previousContentPacks === undefined) {
      const stateStarted = performance.now();
      previousContentPacks = await options.contentTransport.readPrevious(
        options.session.store,
        options.previousPage?.pageTemplate?.contentPacks,
        options.pageRelative ?? options.output,
        options.signal,
      );
      stateMs += performance.now() - stateStarted;
    }
    return previousContentPacks;
  };
  try {
    pagePayloads = await LogicalOutputCatalog.open(options.session.store, options.signal);
    const page = await renderPageWithContentPacks(options, previous, pagePayloads);
    page.pageTimings.pageContentStateReadMs = stateMs;
    return page;
  } finally {
    try {
      await pagePayloads?.dispose();
    } finally {
      await previousContentPacks?.dispose();
    }
  }
}

async function renderPageWithContentPacks(
  {
    session,
    input,
    compiled,
    content,
    materializeCompiled = async () => compiled.value,
    visibleDocument = (document) => document,
    assets,
    sharedResources = null,
    pageRelative,
    algorithmKey,
    articleKey = algorithmKey,
    payloadKey = algorithmKey,
    contentTransport,
    sourcePreparationInputs,
    output,
    render,
    review = false,
    materialize = true,
    trustedPayloads = null,
    committedOutputRoot = null,
    onSearchProjection = null,
    onSearchProjectionReady,
    safePatch = null,
    previousProof = null,
    onPageProof = null,
    navigationRuntime = null,
    navigationStyles = null,
    navigationContexts = null,
    navigationRecords = null,
    minimapImplementation,
    articleDeliveryIdentity,
    getArticleDeliveryPlan,
    getLogicalProducts,
    prepareSourceTemplate,
    previousPage,
    paragraphEdit,
    analysisKey,
    minimapDelivery = true,
    mapDelivery = "prebuilt",
    signal,
  },
  previousContentPacks,
  pagePayloads,
) {
  signal?.throwIfAborted();
  const contentDigest = content?.digest ?? compiled.digest;
  const contentPackPage = pageRelative ?? output,
    physicalPayloads = trustedPayloads;
  let previousPrepared = false;
  const preparePrevious = async (logicalMembers = false) => {
    const previous = await previousContentPacks();
    if (logicalMembers && !previousPrepared) {
      trustedPayloads = contentTransport.trustedPayloads(previous, physicalPayloads);
      previousPrepared = true;
    }
    return previous;
  };
  const semanticAssets = Object.fromEntries(
    // Batch metadata names change with unrelated runtime inputs. Navigation is
    // rebound below; renderer addresses use typed substitution sites as well.
    Object.entries(assets).filter(
      ([name]) =>
        !slotNames.includes(name) &&
        !addressNames.includes(name) &&
        !["symbolCommentsFile", "minimapLayouts"].includes(name),
    ),
  );
  const parameters = {
    input: keyOf(input),
    assets: keyOf(semanticAssets),
    review,
    distribution: sharedResources ? "shared/v1" : "inline/v1",
    articleDelivery: Boolean(getArticleDeliveryPlan),
    ...(content ? { content: "native/v1" } : {}),
  };
  const identity = keyOf("page-template-slots/v1", contentDigest, parameters);
  const slots = pageTemplateSlots(identity);
  const restored = new Map();
  const timers = createPhaseTimers();
  let built = false;
  let nextProof = null;
  let templateParts;
  let packedContent;
  const physicalTemplate = async (value) => {
    packedContent = await timers.phase("pageContentPackMs", () =>
      contentTransport.prepare({
        session,
        template: value.template,
        payloadDirectory: value.payloadDirectory,
        mountGroups: value.mountGroups,
        logicalProducts:
          value.sourceProduct || value.nativeContent
            ? { source: value.sourceProduct?.body ?? null, composition: value.nativeContent ?? null }
            : undefined,
        page: contentPackPage,
        implementation: payloadKey,
        logicalWindow: Boolean(value.sourceProduct || value.nativeContent),
        minimapDelivery,
        physicalOutputs: materialize ? null : physicalPayloads,
        committedOutputRoot,
        sourcePreparationInputs,
        signal,
        acceptTemplate: (html) => {
          try {
            pageTemplateParts(html, slots, Boolean(sharedResources));
            return true;
          } catch (error) {
            if (error.code !== "INVALID_PAGE_TEMPLATE") throw error;
            return false;
          }
        },
        prepare: async () => {
          const previous = await preparePrevious();
          return { previous };
        },
      }),
    );
    templateParts = pageTemplateParts(packedContent.html, slots, Boolean(sharedResources));
    Object.assign(timers.phases, packedContent.work);
  };
  const sourceManifest = input.sourceManifest ?? {};
  const { sha256: _sha256, bytes: _bytes, ...stableSourceManifest } = sourceManifest;
  const { sourceDigest: _sourceDigest, sourceManifest: _sourceManifest, ...stableInput } = input;
  const stableInputKey = keyOf(stableInput, stableSourceManifest);
  const nodeStarted = performance.now();
  const result = await session.node(
    "page-template",
    4,
    parameters,
    [algorithmKey, contentDigest],
    async () => {
      built = true;
      await preparePrevious();
      packedContent = null;
      pagePayloads.clear();
      restored.clear();
      if (content) {
        const product = await content.prepare({
          slots,
          assets: { ...semanticAssets, ...slots },
          signal,
          onWork: (value) => Object.assign(timers.phases, value),
        });
        templateParts = pageTemplateParts(product.html, slots, Boolean(sharedResources));
        return {
          template: await session.store.put(product.html),
          payloadDirectory: product.outputs,
          ...(product.mountGroups ? { mountGroups: product.mountGroups } : {}),
          projection: product.projection,
          patched: product.patched,
          articleDelivery: null,
          contentEvidence: product.contentEvidence,
          nativeContent: product.reference,
        };
      }
      const sourceTemplate = await prepareSourceTemplate?.({
        input,
        assets: { ...semanticAssets, ...slots },
        signal,
        onWork: (value) => Object.assign(timers.phases, value),
      });
      if (sourceTemplate) {
        // The authenticated source is external to this native shell. Only
        // its current visible metadata participates in template substitution.
        const prefixAbsent = assertNoPageSlotCollision(
          input,
          visibleDocument({ ...compiled.value, html: "" }),
          semanticAssets,
          slots,
        );
        const { inspectRenderedContent } = await import("../../renderer/rendered-content-inspection.mjs");
        const verification = inspectRenderedContent(
          input.id,
          input.sourceManifest ?? input.md,
          sourceTemplate.html,
          {
            sourceDigestMeta: assets.sourceDigestMeta,
            contentEvidence: sourceTemplate.contentEvidence,
          },
        );
        if (verification.failures.length) throw Error(verification.failures.join("\n"));
        nextProof = {
          verified: !review,
          slotPrefixAbsent: prefixAbsent,
          sourceDigest: input.sourceDigest,
          pageRelative,
          algorithmKey,
          assetsKey: parameters.assets,
          stableInputKey,
        };
        templateParts = pageTemplateParts(sourceTemplate.html, slots, Boolean(sharedResources));
        if (sourceTemplate.projection) await onSearchProjectionReady?.(sourceTemplate.projection);
        return {
          template: await session.store.put(sourceTemplate.html),
          payloadDirectory: sourceTemplate.outputs,
          ...(sourceTemplate.mountGroups ? { mountGroups: sourceTemplate.mountGroups } : {}),
          projection: sourceTemplate.projection,
          patched: {},
          articleDelivery: sourceTemplate.articleDelivery,
          pageProof: nextProof,
          contentEvidence: sourceTemplate.contentEvidence,
          sourceProduct: sourceTemplate.sourceProduct,
        };
      }
      await preparePrevious(true);
      const spliced =
        !review && !materialize && paragraphEdit
          ? await spliceStoredParagraphPage({
              session,
              previous: previousPage,
              edit: paragraphEdit,
              input,
              rawSourceDigest: compiled.value.metadata.inputDigest,
              algorithmKey,
              analysisKey,
              articleIdentity: articleDeliveryIdentity,
              parameters,
              stableInputKey,
              slots,
              slotsFor: pageTemplateSlots,
              pageRelative,
              output,
              sharedResources,
              assets,
              trustedPayloads,
              signal,
              checkSlots: pageTemplateParts,
              checkCollision: (html) =>
                assertNoPageSlotCollision(
                  input,
                  visibleDocument({ ...compiled.value, html }),
                  semanticAssets,
                  slots,
                ),
              onWork: (value) => Object.assign(timers.phases, value),
            })
          : null;
      if (spliced) {
        templateParts = pageTemplateParts(
          (await session.store.get(spliced.template)).toString("utf8"),
          slots,
          Boolean(sharedResources),
        );
        nextProof = spliced.pageProof;
        const { payloads, ...product } = spliced;
        for (const name in payloads)
          if (Object.hasOwn(payloads, name)) pagePayloads.includeOutput(name, payloads[name]);
        const payloadDirectory = await pagePayloads.finish();
        return { ...product, payloadDirectory };
      }
      const document = await materializeCompiled();
      let parsedArticle = null;
      let preparedSearch = null;
      const html = await timers.phase("pageShellMs", () =>
        render(
          input,
          document,
          { ...semanticAssets, ...slots },
          (name, ms) => {
            timers.phases[name] = ms;
          },
          (value) => {
            parsedArticle = value;
          },
          (value) => {
            preparedSearch = value;
          },
          trustedPayloads,
        ),
      );
      const logicalProducts = getLogicalProducts?.();
      timers.phases.pageSearchArticleReused = Number(parsedArticle?.parseReused === true);
      timers.phases.pageSearchProjectionReused = Number(parsedArticle?.projectionReused === true);
      timers.phases.pageSearchAssemblyReused = Number(parsedArticle?.assemblyReused === true);
      // The frontend proved a single safe text edit; the presentation pass
      // independently verified the resulting whole raw page. Only this joint
      // proof can carry forward checks over unchanged, enormous page regions.
      const provenPatch = Boolean(
        safePatch &&
        previousProof?.verified &&
        previousProof.sourceDigest === safePatch.oldDigest &&
        input.sourceDigest === safePatch.newDigest &&
        previousProof.pageRelative === pageRelative &&
        previousProof.algorithmKey === algorithmKey &&
        previousProof.assetsKey === parameters.assets &&
        previousProof.stableInputKey === stableInputKey &&
        timers.phases.pagePresentationPatchHits === 1,
      );
      // A crafted author input must not be mistaken for a generated slot.
      // Safe paragraph text cannot contain the slot prefix, while every
      // non-body input must still match the previously checked fingerprint.
      const prefixAbsent =
        provenPatch && previousProof.slotPrefixAbsent
          ? true
          : timers.timeSync("pageSlotCollisionMs", () =>
              assertNoPageSlotCollision(input, visibleDocument(document), semanticAssets, slots),
            );
      timers.phases.pageSlotCollisionProofHits = Number(provenPatch && previousProof.slotPrefixAbsent);
      const { renderedContentEvidence } =
        await import("../../../render/content/rendered-content-evidence.mjs");
      const contentEvidence = parsedArticle?.contentEvidence?.() ?? renderedContentEvidence(html);
      if (!review && !provenPatch) {
        const { inspectRenderedContent } = await import("../../renderer/rendered-content-inspection.mjs");
        const verification = timers.timeSync("pageVerifySourceMs", () =>
          inspectRenderedContent(input.id, input.sourceManifest ?? input.md, html, {
            sourceDigestMeta: assets.sourceDigestMeta,
            contentEvidence,
          }),
        );
        if (verification.failures.length) throw Error(verification.failures.join("\n"));
      }
      timers.phases.pageSourceVerificationProofHits = Number(!review && provenPatch);
      nextProof = {
        verified: !review,
        slotPrefixAbsent: prefixAbsent,
        sourceDigest: input.sourceDigest,
        pageRelative,
        algorithmKey,
        assetsKey: parameters.assets,
        stableInputKey,
      };
      const { compilePage } = await import("../../../scripts/page/page-transform.mjs");
      const unitPayloads = await UnitPayloadDirectory.open({
        store: session.store,
        document: pageRelative ?? output,
        implementation: algorithmKey,
        force: session.force,
        trustedPayloads: materialize ? null : trustedPayloads,
      });
      const {
        searchProjection,
        deferredSeedProjection,
        html: transformedTemplate,
        stats: patched,
        payloads: buffers,
        articleDeliveryPlan: logicalArticlePlan,
      } = timers.timeSync("pageCompileTransformMs", () =>
        compilePage(html, {
          scripts: { app: slots.clientJS, diagram: slots.diagramJS },
          pageTransform: assets.pageTransform,
          timers,
          captureSearch: Boolean(input.collection) && !logicalProducts?.source,
          nativeSearchSeed: logicalProducts?.source?.product.content.seed,
          pageId: path.basename(output, ".html"),
          parsedArticle,
          preparedSearch,
          deferPageVersion: true,
          deferNativeSearchSeed: true,
          compactSearchProjection: true,
          externalToc: !logicalProducts?.outline,
          compactHeadings: true,
          encodeShardPayload: (content) => unitPayloads.encode(content),
        }),
      );
      const projection =
        logicalProducts?.source?.product.content.projection ??
        (searchProjection
          ? await timers.phase("pageProjectionStoreMs", () =>
              saveSearchProjection(session.store, searchProjection, path.basename(output, ".html"), {
                signal,
                onWork: (value) => Object.assign(timers.phases, value),
              }),
            )
          : null);
      // A stored projection only owns text. Search can prepare it while this
      // page writes its layout and delivery resources; final indexing still
      // checks the body identity and reads the delivered page version.
      if (projection) await onSearchProjectionReady?.(projection);
      let template = transformedTemplate,
        seedOutputs;
      template = await timers.phase("pageHeadingAddressStoreMs", () =>
        storeRichHeadingAddresses({
          html: template,
          payloads: buffers,
          store: session.store,
          signal,
          onWork: (work) => Object.assign(timers.phases, work),
        }),
      );
      template = await timers.phase("pageOwnerAddressStoreMs", async () => {
        return storeLogicalOwnerAddresses({
          html: template,
          plan: logicalArticlePlan,
          payloads: buffers,
          store: session.store,
          signal,
          onWork: (work) => Object.assign(timers.phases, work),
        });
      });
      template = placeReaderEntry(template, slots.clientJS);
      if (deferredSeedProjection) {
        const seed = await timers.phase("pageSeedTreeStoreMs", () =>
          storeNativeSearchSeed({
            store: session.store,
            projection: deferredSeedProjection,
            minBytes: assets.pageTransform.searchSeedTreeMinBytes ?? assets.pageTransform.searchSeedMinBytes,
            signal,
            work: timers.phases,
          }),
        );
        if (seed) {
          const pattern = /<script id="airi-page-search"[^>]* data-seed-pending><\/script>/u;
          if (!pattern.test(template)) throw Error("native seed storage lost its delivery placeholder");
          template = template.replace(
            pattern,
            `<script id="airi-page-search" type="application/json" data-search-ignore data-projection="${deferredSeedProjection.projection}" data-bytes="${seed.bytes}" data-seed-file="${seed.file}" data-seed-digest="${seed.body}" data-seed-encoding="${seed.encoding}"></script>`,
          );
          seedOutputs = seed.outputs;
          patched.seedBytes = seed.bytes;
          timers.phases.pageSeedTree = 1;
        } else {
          const inline = externalizeSearchSeed(
            template,
            (bytes, hash) => {
              const file = "search-seeds/" + hash + ".bin";
              buffers.set(file, bytes);
              return file;
            },
            {
              minBytes: assets.pageTransform.searchSeedMinBytes,
              deferredSeed: () => serializeSearchSeed(deferredSeedProjection),
            },
          );
          template = inline.html;
          patched.seedBytes = inline.bytes;
          patched.seedPackedBytes = inline.packedBytes ?? 0;
        }
      }
      timers.phases.pageSearchSeedHandoff = Number(patched.searchSeedHandoff === 1);
      for (const [name, bytes] of Object.entries(document.inlineAppPayloads ?? {}))
        buffers.set(name, Buffer.from(bytes, "base64"));
      for (const [name, bytes] of Object.entries(document.mediaPayloads ?? {}))
        buffers.set(name, Buffer.from(bytes, "base64"));
      for (const [file, hash] of seedOutputs ?? []) pagePayloads.includeOutput(file, hash);
      // An adopted source already owns this exact body and outline, plus its
      // current public search tree. Its internal document output root also
      // retains reusable contribution seeds; those are not page inventory.
      const sourceOutputs = logicalProducts?.source?.product.content.outputs,
        payloadRoots = (sourceOutputs ? [sourceOutputs] : []).filter(Boolean);
      if (materialize && seedOutputs)
        for (const [file, body] of seedOutputs) {
          const bytes = await session.store.get(body);
          if (!bytes) throw Error("native seed output disappeared");
          restored.set(file, bytes);
        }
      const payloadStarted = performance.now();
      await unitPayloads.commit();
      let retainedPayloads = 0,
        retainedPayloadBytes = 0;
      for (const relative of buffers.keys()) {
        const media = mediaPayload.exec(relative);
        const app = isInlineAppOutput(relative);
        if (!media && !app && !payloadPath.test(relative))
          throw Error(`invalid template payload: ${relative}`);
        // The resident runtime consumes DOM/layout invalidation. Legacy glyph
        // projections in the template are replaced at binding, not published.
        if (relative.startsWith("reading-map/")) continue;
        if (pagePayloads.get(relative) !== undefined) continue;
        let bytes = buffers.get(relative);
        const reference =
          media || app ? null : (unitPayloads.reference(bytes) ?? (await unitDeliveryResource(bytes)));
        if (reference) {
          if (!relative.endsWith(`/${reference.body}.bin`)) throw Error("unit payload reference mismatch");
          pagePayloads.includeOutput(relative, reference.body);
          if (!Buffer.isBuffer(bytes) || unitPayloads.external(reference)) {
            retainedPayloads++;
            retainedPayloadBytes += reference.bytes;
          }
          if (materialize) {
            const restoredBytes = Buffer.isBuffer(bytes) ? bytes : await session.store.get(reference.body);
            if (!restoredBytes) throw Error("unit payload disappeared during generation");
            restored.set(relative, restoredBytes);
          }
          continue;
        }
        if (!bytes) throw Error(`template references undeclared payload: ${relative}`);
        const claimed = app
          ? digest(bytes)
          : (media?.[1] ?? relative.slice(relative.lastIndexOf("/") + 1, -4));
        // The host may supply only paths from a committed output generation it
        // verified in this persistent session. Such unchanged outputs remain in
        // dist; a missing CAS copy can be recovered from that committed file.
        const retained =
          !materialize &&
          trustedPayloads &&
          Object.hasOwn(trustedPayloads, relative) &&
          trustedPayloads[relative] === claimed;
        const hash = retained ? claimed : await session.store.put(bytes);
        if (claimed !== hash) throw Error(`template payload digest mismatch: ${relative}`);
        pagePayloads.includeOutput(relative, hash);
        if (retained) {
          retainedPayloads++;
          retainedPayloadBytes += bytes.length;
        }
        if (materialize) restored.set(relative, bytes);
      }
      Object.assign(timers.phases, unitPayloads.work);
      timers.phases.pagePayloadStoreMs = performance.now() - payloadStarted;
      timers.phases.pagePayloadRetainedRefs = retainedPayloads;
      timers.phases.pagePayloadRetainedBytes = retainedPayloadBytes;
      templateParts = pageTemplateParts(template, slots, Boolean(sharedResources));
      const storedTemplate = await timers.phase("pageTemplateStoreMs", () => session.store.put(template));
      if (projection && searchProjection) onSearchProjection?.(searchProjection, projection);
      const deliveryWork = articleDeliveryStoreWork();
      const articleDelivery = getArticleDeliveryPlan
        ? await timers.phase("pageArticleDeliveryStoreMs", () =>
            saveArticleDeliveryPlan(session.store, getArticleDeliveryPlan(), articleDeliveryIdentity, {
              signal,
              work: deliveryWork,
            }),
          )
        : null;
      Object.assign(timers.phases, deliveryWork);
      payloadRoots.push(await pagePayloads.finish());
      // Every admitted output name includes its digest. Repeated names can
      // therefore only repeat the same value; the physical spool deduplicates
      // those rows once, without rebuilding stable source directories here.
      const roots = [
        ...new Map(payloadRoots.filter((root) => root.count).map((root) => [root.digest, root])).values(),
      ];
      const payloadDirectory =
        roots.length === 1 ? roots[0] : await storeLogicalRangeRoots(session.store, roots, signal);
      return {
        template: storedTemplate,
        payloadDirectory,
        ...(logicalProducts?.source?.product.content.document.mountGroups
          ? { mountGroups: logicalProducts.source.product.content.document.mountGroups }
          : {}),
        projection,
        patched,
        articleDelivery,
        pageProof: nextProof,
        contentEvidence,
        ...(logicalProducts?.source
          ? {
              sourceProduct: {
                body: logicalProducts.source.body,
                identity: logicalProducts.source.identity,
                source: logicalProducts.source.key,
                page: pageRelative ?? output,
              },
            }
          : {}),
      };
    },
    {
      signal,
      verify: (value) =>
        Boolean(
          contentAddress(value?.template) &&
          (value.projection == null || contentAddress(value.projection.body)) &&
          logicalRangeRefValid(value.payloadDirectory) &&
          value.patched &&
          typeof value.patched === "object" &&
          !Array.isArray(value.patched),
        ),
      restore: async (value) => {
        // The physical product is named by this exact logical template and
        // closure. Its authenticated compact HTML owns the same typed slots;
        // restoring it need not read the complete private source HTML first.
        if (input.collection && (!value.projection || !(await session.store.has(value.projection.body))))
          return false;
        const owned =
          !session.force &&
          previousPage?.sourceHash === input.sourceDigest &&
          contentAddress(compiled?.key) &&
          previousPage?.documentModelKey === compiled.key &&
          previousPage.pageTemplate?.body === digest(canonical(value));
        if (!owned && [2, 3].includes(value.projection?.storage)) {
          // Restored wire roots never inherit process-local child authority.
          // An exact accepted template under the same current model already
          // owns its private search closure. Runtime/style rebinding need not
          // reopen every original record; actual consumers still read/repair
          // their requested typed products through the ordinary paths.
          try {
            await visitSearchProjectionResources(session.store, value.projection, { signal });
          } catch (error) {
            if (error.code !== "SEARCH_PROJECTION_UNAVAILABLE") throw error;
            return false;
          }
        }
        try {
          await physicalTemplate(value);
        } catch (error) {
          if (!["PAGE_PAYLOADS_UNAVAILABLE", "LOGICAL_OUTPUTS_UNAVAILABLE"].includes(error.code)) throw error;
          return false;
        }
        return true;
      },
    },
  );
  timers.phases.pageTemplateNodeMs = performance.now() - nodeStarted;
  timers.phases.pageSeedChunks = result.value.patched.seedChunks ?? 0;
  timers.phases.pageSeedChunksReused = result.value.patched.seedChunksReused ?? 0;
  timers.phases.pageSeedPlanScannedBytes = result.value.patched.seedPlanScannedBytes ?? 0;
  timers.phases.pageSeedPlanComparedBytes = result.value.patched.seedPlanComparedBytes ?? 0;
  timers.phases.pageSeedPlanJoined = result.value.patched.seedPlanJoined ?? 0;
  timers.phases.pageSeedChunksDirectReused = result.value.patched.seedChunksDirectReused ?? 0;
  timers.phases.pageSeedChunkHashedBytes = result.value.patched.seedChunkHashedBytes ?? 0;
  const materializeStarted = performance.now();
  if (!packedContent) await physicalTemplate(result.value);
  let html = canonicalPageHtml(
    bindPageAssets(
      templateParts,
      sharedResources
        ? {
            ...sharedResourceTags(sharedResources, pageRelative),
            ...Object.fromEntries(addressNames.map((name) => [name, assets[name]])),
            ...Object.fromEntries(bindingNames.map((name) => [name, assets[name]])),
          }
        : assets,
    ),
  );
  html = compactReaderNavigation(html);
  html = preloadPageSearchSeed(html, assets.pageTransform.searchSeedTreeMinBytes);
  if (!sharedResources) {
    const runtimes =
      (assets.mapRuntimeJS
        ? `<script type="application/airi-minimap-runtime" id="reading-map-runtime">${assets.mapRuntimeJS}</script>`
        : "") +
      (assets.wordInspectionJS
        ? `<script type="application/airi-word-inspection" id="reading-word-inspection">${assets.wordInspectionJS}</script>`
        : "");
    if (runtimes) html = placeReaderEntry(html, assets.clientJS, runtimes);
  }
  if (navigationRuntime)
    html =
      navigationRecords === null
        ? navigationScript(
            html,
            input.collection,
            navigationRuntime,
            navigationContexts ?? [],
            assets.symbolCommentsFile,
          )
        : navigationRecordScript(
            html,
            input.collection,
            navigationRuntime,
            navigationRecords,
            assets.symbolCommentsFile,
          );
  let nativeCss;
  const liveReaderStyle = liveReaderStylePattern.test(sharedResources?.css);
  if (liveReaderStyle) {
    if (minimapDelivery && html.includes("reading-map-manifest"))
      html = html.replace(/<html\b/u, '<html data-native-minimap="4"');
  } else if (minimapDelivery && html.includes("reading-map-manifest")) {
    nativeCss = await readingRenderStyles(session, assets, sharedResources, navigationStyles, {
      inheritReaderFonts: true,
    });
    html = attachNativeReaderStyles(html, nativeCss);
  } else if (sharedResources && !html.includes('id="reading-live-css"')) {
    const css = await readingRenderStyles(session, assets, sharedResources, navigationStyles, {
      inheritReaderFonts: true,
    });
    html = html.replace("</body>", rawReaderCssTag(css) + "</body>");
  }
  signal?.throwIfAborted();
  const payloadOutputs = { ...packedContent.outputs };
  if (materialize)
    for (const [name, key] of Object.entries(payloadOutputs))
      if (!restored.has(name)) {
        const bytes = await session.store.get(key);
        if (!bytes) throw Error("Missing physical article payload " + key);
        restored.set(name, bytes);
      }
  const currentName = path.posix.basename(pageRelative ?? output) + ".current.json";
  const usedAssets = templateParts
    .filter((part) => typeof part !== "string" && assetNames.includes(part.asset))
    .map((part) => part.asset);
  if (sharedResources && usedAssets.includes("clientJS"))
    html = preloadReaderEntry(
      html,
      path.posix.relative(path.posix.dirname(pageRelative), sharedResources.clientJS),
    );
  const runtime = pageRuntimeIdentity(
    assets,
    sharedResources,
    navigationRuntime,
    navigationStyles,
    usedAssets,
  );
  html = html.replace(
    /<html\b/u,
    '<html data-page-current="' + currentName + '" data-page-runtime="' + runtime + '"',
  );
  // The demand owns the final root attributes too; its later verification
  // must see the same body that is actually delivered.
  if (nativeCss !== undefined) {
    if (!["live", "prebuilt"].includes(mapDelivery)) throw Error("Invalid map delivery mode");
    // Live pages carry no sidecar loader; the reader draws the map from the
    // delivered body, as development pages already do after a style change.
    html = attachNativeMinimapRequest({
      html,
      css: nativeCss,
      implementation: minimapImplementation,
      external: mapDelivery === "prebuilt",
      layouts: assets.minimapLayouts,
      pageName: path.posix.basename(pageRelative ?? output),
      assetBase: pageRelative ? "../".repeat(pageRelative.split("/").length - 1) : "",
    }).html;
  }
  // Navigation, styles and minimap are now final. The CAS digest of the
  // empty-slot snapshot also versions the reader HTML and its recovery pointer.
  if (input.collection && sharedResources && !review) {
    const readPack = async (file, hash) => {
      signal?.throwIfAborted();
      const bytes = restored.get(file) ?? (await session.store.get(hash));
      if (bytes) return bytes;
      // Incremental builds may reuse a committed physical pack after CAS eviction.
      if (!committedOutputRoot || path.isAbsolute(contentPackPage)) return null;
      return readFile(
        outputPath(committedOutputRoot, path.posix.join(path.posix.dirname(contentPackPage), file)),
      );
    };
    const storeShell = async (bytes) => {
      const hash = await session.store.put(bytes);
      const file = articleShellFile(hash);
      payloadOutputs[file] = hash;
      if (materialize) restored.set(file, bytes);
      return hash;
    };
    html = await compactArticleShell(html, readPack, liveReaderStyle ? storeShell : undefined);
  }
  const snapshot = canonicalPageHtml(html);
  const snapshotHash = await session.store.put(snapshot);
  html = snapshot.replace(' data-page-version=""', ` data-page-version="${snapshotHash}"`);
  const snapshotFile = "content-shards/" + snapshotHash + ".bin";
  payloadOutputs[snapshotFile] = snapshotHash;
  // Native media requests are independent of the reader's atomic update.
  const deliveryResources = Object.fromEntries(
    Object.entries(payloadOutputs).filter(([file]) => !mediaPayload.test(file) && !isInlineAppOutput(file)),
  );
  if (sharedResources)
    for (const name of [
      ...usedAssets,
      ...(usedAssets.includes("clientJS")
        ? Object.keys(readerCompanions).filter((name) => sharedResources[name])
        : []),
    ]) {
      const file = sharedResources[name];
      // The live style belongs to the reader runtime, not a frozen page version.
      if (name === "css" && liveReaderStyle) continue;
      const relative = path.posix.relative(path.posix.dirname(pageRelative), file);
      deliveryResources[relative] = path.posix.basename(file).split(".")[0];
    }
  if (navigationRuntime) {
    const file = "symbol-assets/" + navigationRuntime + ".js";
    deliveryResources[
      path.posix.relative(
        path.posix.dirname(pageRelative ?? path.posix.join(input.collection, input.id + ".html")),
        file,
      )
    ] = navigationRuntime;
  }
  const descriptor = {
    version: 1,
    pageVersion: snapshotHash,
    runtime,
    snapshot: { file: snapshotFile, digest: snapshotHash },
    resources: deliveryResources,
    // Optional typed closure keeps older recovery clients forward compatible:
    // they can still prepare their known resources and reload the new runtime.
    ...(sharedResources?.fonts
      ? {
          fonts: {
            file: path.posix.relative(path.posix.dirname(pageRelative), sharedResources.fonts),
            digest: path.posix.basename(sharedResources.fonts).split(".")[0],
          },
        }
      : {}),
  };
  // A browser rebind can replace the same resource names in a different order.
  const descriptorHash = await session.store.put(canonical(descriptor));
  const descriptorFile = "content-shards/" + descriptorHash + ".bin";
  payloadOutputs[descriptorFile] = descriptorHash;
  const currentHash = await session.store.put(
    JSON.stringify({
      version: 1,
      pageVersion: descriptor.pageVersion,
      delivery: { file: descriptorFile, digest: descriptorHash },
    }),
  );
  payloadOutputs[currentName] = currentHash;
  if (materialize)
    for (const [name, hash] of [
      [snapshotFile, snapshotHash],
      [descriptorFile, descriptorHash],
      [currentName, currentHash],
    ])
      restored.set(name, await session.store.get(hash));

  if (materialize)
    for (const [relative, bytes] of restored)
      if (Object.hasOwn(payloadOutputs, relative))
        await atomicWrite(path.join(path.dirname(output), relative), bytes, { signal });

  if (materialize) await atomicWrite(output, html, { signal });
  timers.phases.pageMaterializeMs = performance.now() - materializeStarted;
  const projection = result.value.projection && { ...result.value.projection };
  // Freshness depends on the final executable/style bytes; text projection does not.
  if (projection) projection.version = snapshotHash;
  const outputStoreStarted = performance.now();
  const outputHash = await session.store.put(html);
  timers.phases.pageOutputStoreMs = performance.now() - outputStoreStarted;
  if (built && nextProof) onPageProof?.(nextProof);
  return {
    outputs: { ...payloadOutputs, [path.basename(output)]: outputHash },
    patched: result.value.patched,
    search: projection,
    articleDelivery: result.value.articleDelivery ?? null,
    ...(content ? { nativeContent: result.value.nativeContent } : {}),
    pageTemplate: {
      version: 1,
      usedAssets,
      body: result.digest,
      contentPacks: packedContent.state,
      ...(content ? { kind: "native-content", content: contentDigest } : { compiled: contentDigest }),
      identity,
      parameters,
      algorithmKey,
      articleKey,
      stableInputKey,
      articleDeliveryIdentity,
    },
    pageTemplatesBuilt: Number(built),
    pageTemplatesReused: Number(!built),
    pageOutputMaterializations: Number(materialize),
    pageTimings: {
      ...timers.phases,
      ...Object.fromEntries(
        Object.entries(timers.syncs).map(([key, value]) => [
          key.startsWith("page") ? key : `page${key[0].toUpperCase()}${key.slice(1)}Ms`,
          value,
        ]),
      ),
    },
  };
}

/** Resolve the same immutable stylesheet used by the delivered page. Shared
 * pages carry resource names, not assets.css; Monaco styles are descriptors. */
export async function readingRenderStyles(
  session,
  assets,
  sharedResources,
  navigationStyles,
  { inheritReaderFonts = false } = {},
) {
  let css = assets.css;
  if (sharedResources) {
    const match = /^_assets\/([a-f0-9]{64})\.css$/.exec(sharedResources.css ?? "");
    if (!match) throw Error("Invalid reading renderer stylesheet reference");
    const bytes = await session.store.get(match[1]);
    if (!bytes) throw Error("Missing reading renderer stylesheet");
    css = inheritReaderFonts
      ? bytes.toString("utf8")
      : await inlineSharedReaderFonts(session.store, bytes.toString("utf8"));
  }
  if (typeof css !== "string" || !css.trim()) throw Error("Missing reading renderer CSS");
  return css + "\n";
}
