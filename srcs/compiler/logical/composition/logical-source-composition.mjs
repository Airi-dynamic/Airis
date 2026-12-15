import { gunzipSync, gzipSync } from "node:zlib";
import { withTask } from "../../../platform/task-progress.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { prepareCompositionPageContent } from "../../document/page/composition-page-content.mjs";
import { LogicalRangeWriter } from "../storage/logical-range-writer.mjs";
import {
  LogicalOutputCatalog,
  logicalOutputEntries,
  applicationOutputEntries,
} from "../storage/logical-output-catalog.mjs";
import { logicalRecordRows } from "../storage/logical-record-store.mjs";
import { visitSearchProjectionResources } from "../../search/projection/search-projection-resources.mjs";
import {
  readStoredLogicalRange,
  storeLogicalRangeEntries,
  storeLogicalRangeRoots,
} from "../storage/logical-range-store.mjs";
import { publishContentBatch } from "../../content/content-publication-buffer.mjs";
import {
  storeComposedSearchSeed,
  withoutSourceSearchOutputs,
} from "../../article/search/composed-search-seed.mjs";
import { mergeLogicalAddressIndexes } from "./logical-address-composition.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { logicalNodeAddress } from "../../../src/shared/logical/logical-document.mjs";
import { wrapPayload, unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { openClosedContributionProducts } from "../../article/catalog/closed-contribution-product.mjs";
import { visitClosedContributionProducts } from "../../article/catalog/closed-contribution-directory.mjs";
import { visitLogicalMountGroupResources } from "./logical-mount-groups.mjs";
import { readNativeSourceProgram } from "../source/logical-native-source-reader.mjs";

/** The next source composition diffs only these address directories. Keep the
 * complete manifests in their original contribution products, rather than
 * copying their inline content and layout ranges into the placed source. */
function placedSourceContent(content) {
  const composition = content.document.composition;
  if (!composition) return content;
  return {
    ...content,
    document: {
      ...content.document,
      composition: {
        ...composition,
        grafts: composition.grafts.map(({ key, manifest }) => ({
          key,
          manifest: {
            index: manifest.index,
            bodies: manifest.bodies,
            flowPositions: {
              anchors: manifest.flowPositions.anchors,
              pages: manifest.flowPositions.pages,
            },
            shardPositions: {
              anchors: manifest.shardPositions.anchors,
              pages: manifest.shardPositions.pages,
            },
          },
        })),
      },
    },
  };
}

/** Ordinary pages and inspection placement both consume the admitted native
 * source through this producer. A source change replaces its wrapper, while
 * completed export leaves keep content/occurrence identities of their own. */
export async function preparePlacedLogicalSource(options, source, old, onChecked) {
  const { store, session, signal, page, title } = options;
  const unitViewFactory = source.projection.nativeImplementation
    ? options.unitViewFactory
    : (options.unitViewFactory ?? (await options.getUnitViewFactory?.()));
  const identity = keyOf(
    "placed-logical-source/4",
    source.projection.identity,
    options.implementation,
    options.compositionImplementation ?? options.implementation,
    options.closedImplementation ?? options.compositionImplementation ?? options.implementation,
    options.rendererIdentity,
    options.analysisKey,
    page,
    options.searchRelative ?? page,
    title,
    Boolean(options.memberPresentation),
    Boolean(options.ordinary),
    source.projection.nativeInput ?? null,
    source.projection.nativeImplementation ?? null,
    unitViewFactory?.implementation ?? null,
  );
  let previous = null;
  if (old?.body) {
    const bytes = await store.get(old.body);
    if (bytes) {
      const value = JSON.parse(bytes);
      if (value.version === 2 && value.placement.source === source.key && value.placement.page === page)
        previous = value;
    }
  }
  let product,
    prepared = false,
    restoredBody;
  const restore = async ({ body }, complete = true) => {
    if (body === restoredBody) return true;
    const bytes = await store.get(body);
    if (!bytes) return false;
    const value = JSON.parse(bytes);
    if (
      value.version !== 2 ||
      value.kind !== "placed-logical-source" ||
      value.identity !== identity ||
      value.placement?.source !== source.key ||
      value.placement.page !== page ||
      !(await store.has(value.content.document.manifest))
    )
      return false;
    if (!complete) {
      product = value;
      restoredBody = body;
      return true;
    }
    // A retained source can spend most of its time walking references
    // without building a single contribution. Report that work in batches.
    let checked = 0;
    const report = () => {
      if (checked) onChecked?.(checked);
      checked = 0;
    };
    const visited = () => {
      if (++checked === 256) report();
    };
    try {
      for await (const [, hash] of logicalOutputEntries(store, value.content.outputs, signal)) {
        if (!(await store.has(hash))) return false;
        visited();
      }
      for await (const [, hash] of applicationOutputEntries(
        store,
        value.content.applicationOutputs,
        signal,
      )) {
        if (!(await store.has(hash))) return false;
        visited();
      }
      await visitSearchProjectionResources(store, value.content.projection, { signal });
      await visitLogicalMountGroupResources(store, value.content.document.mountGroups, {
        signal,
        onOutput: visited,
      });
      if (value.content.document.nativeSources)
        for await (const { value: native } of logicalRangeRows(
          value.content.document.nativeSources,
          (ref) => readStoredLogicalRange(store, ref, signal),
          { signal },
        ))
          // The completed logical products below are this reader's inputs.
          // Native IR keeps its typed owner, but its actual producer verifies
          // private resources when a later source preparation consumes it.
          await readNativeSourceProgram(store, native, signal);
      await visitClosedContributionProducts(
        store,
        value.contributions,
        async (product) => {
          if (product.kind === "closed-contribution-product") {
            if (!(await store.has(product.content.document.manifest)))
              throw Object.assign(Error("Closed contribution manifest is unavailable"), {
                code: "CLOSED_CONTRIBUTION_UNAVAILABLE",
              });
            await visitSearchProjectionResources(store, product.content.search.projection, { signal });
            await visitLogicalMountGroupResources(store, product.content.document.mountGroups, {
              signal,
              onOutput: visited,
            });
            visited();
          }
        },
        signal,
      );
      for (const root of [
        value.content.palette,
        value.content.document.searchProducts,
        value.content.document.memberOutline,
      ].filter(Boolean))
        for await (const _ of logicalRangeRows(root, (ref) => readStoredLogicalRange(store, ref, signal), {
          signal,
        })) {
          visited();
        }
    } catch (error) {
      if (
        [
          "LOGICAL_OUTPUTS_UNAVAILABLE",
          "SEARCH_PROJECTION_UNAVAILABLE",
          "LOGICAL_RANGE_UNAVAILABLE",
          "CLOSED_CONTRIBUTION_UNAVAILABLE",
          "NATIVE_SOURCE_PROGRAM_UNAVAILABLE",
          "NATIVE_LOGICAL_PROGRAM_UNAVAILABLE",
        ].includes(error.code)
      )
        return false;
      throw error;
    } finally {
      report();
    }
    product = value;
    restoredBody = body;
    return true;
  };
  const previousOwned = Boolean(
    !session.force &&
    old?.body &&
    previous &&
    (await options.ownsSource?.({
      store,
      page,
      source: source.key,
      body: old.body,
      identity: previous.identity,
    })),
  );
  const retained = Boolean(previousOwned && previous.identity === identity && (await restore(old, false)));
  // A shell-only consumer may reuse a completed source, but cannot turn a
  // miss into source preparation before the ordinary native page admission.
  if (options.reuseOnly && (session.force || !old?.body || (!retained && !(await restore(old))))) return null;
  const result = await session.node(
    "placed-logical-source",
    2,
    { identity },
    [],
    async () => {
      // The accepted output still owns this exact completed source. Its memo
      // head may be evicted independently of the typed resource closure.
      if (retained || options.reuseOnly) return { body: old.body };
      prepared = true;
      const completed = (entries) =>
        options.completedSource?.(page, source.key, {
          kind: "closed-contribution-products",
          identity,
          implementation:
            options.closedImplementation ?? options.compositionImplementation ?? options.implementation,
          analysisKey: options.analysisKey,
          entries,
        });
      await completed([]);
      const contributions = await openClosedContributionProducts({
        store,
        session,
        implementation:
          options.closedImplementation ?? options.compositionImplementation ?? options.implementation,
        analysisKey: options.analysisKey,
        previous: previous?.contributions,
        previousOwned,
        signal,
        onWork: options.onWork,
        completed,
      });
      let content;
      try {
        content = await source.prepare((preparedSource) =>
          prepareCompositionPageContent({
            ...options,
            implementation: options.compositionImplementation ?? options.implementation,
            sources: [preparedSource],
            coordinateVersion: 2,
            rootIdentity: keyOf("placed-source-root/1", source.key, page),
            contributionProducts: contributions,
            unitViewFactory,
            ...(source.projection.nativeInput && source.projection.nativeImplementation
              ? {
                  nativeSource: {
                    input: source.projection.nativeInput,
                    source: source.key,
                    implementation: source.projection.nativeImplementation,
                    session,
                    ...(previousOwned ? { previous: previous.content.document.nativeSources } : {}),
                    completed: (node) => options.completedSource?.(page, source.key, node),
                  },
                }
              : {}),
            previous: previous?.content,
            previousOwned,
          }),
        );
      } finally {
        await contributions.flush();
      }
      product = {
        version: 2,
        kind: "placed-logical-source",
        identity,
        source: source.projection.body,
        placement: { source: source.key, page },
        contributions: content.document.contributions,
        content: placedSourceContent(content),
      };
      return { body: await store.put(JSON.stringify(product)) };
    },
    {
      signal,
      verify: (value) => /^[a-f0-9]{64}$/u.test(value?.body),
      restore: (value) => (retained && value.body === old.body ? true : restore(value)),
    },
  );
  await options.completedSource?.(page, source.key, { key: result.key, result: result.digest });
  return {
    key: source.key,
    identity,
    body: result.value.body,
    product,
    manifest: JSON.parse(await store.get(product.content.document.manifest)),
    prepared,
  };
}

/** A placed source owns its complete logical, navigation and search products.
 * Its admitted source identity is available before opening syntax, so changing
 * a neighbour cannot replay this source through the composition SQLite spool. */
export async function prepareIncrementalCompositionPageContent(options) {
  if (!options.contributionProjections && !options.unitViewFactory)
    options = { ...options, unitViewFactory: await options.getUnitViewFactory?.() };
  const { store, session, signal, onWork, previous, page, title, sources } = options;
  const priorContent = previous?.placedSources ? previous : null,
    prior = new Map(),
    current = [];
  if (priorContent)
    for await (const { value } of logicalRangeRows(
      priorContent.placedSources,
      (ref) => readStoredLogicalRange(store, ref, signal),
      { signal },
    ))
      prior.set(value.key, value);
  let checked = 0,
    reused = 0,
    built = 0;
  const onChecked = (count) => {
    checked += count;
    onWork?.({ logicalSourceResourcesChecked: checked });
  };
  for await (const source of sources) {
    signal?.throwIfAborted();
    if (!source.projection || typeof source.prepare !== "function")
      throw Error("Incremental composition needs an admitted source projection");
    if (options.contributionProjections) {
      const placed = await preparePlacedLogicalSource(options, source, prior.get(source.key), onChecked);
      current.push(placed);
      if (placed.prepared) built++;
      else reused++;
      onWork?.({ compositionSourcesBuilt: built, compositionSourcesReused: reused });
      continue;
    }
    const identity = keyOf(
        "placed-logical-source/1",
        source.projection.identity,
        options.implementation,
        options.rendererIdentity,
        options.analysisKey,
        page,
        title,
        Boolean(options.memberPresentation),
        options.unitViewFactory?.implementation ?? null,
      ),
      old = prior.get(source.key);
    let product;
    const restore = async (reference, complete = true) => {
      const bytes = reference?.body && (await store.get(reference.body));
      if (!bytes) return false;
      const value = JSON.parse(bytes);
      if (
        value.version !== 1 ||
        value.kind !== "placed-logical-source" ||
        value.identity !== identity ||
        !(await store.has(value.content.document.manifest))
      )
        return false;
      if (complete) {
        try {
          for await (const [, body] of logicalOutputEntries(store, value.content.outputs, signal))
            if (!(await store.has(body))) return false;
          for await (const [, body] of applicationOutputEntries(
            store,
            value.content.applicationOutputs,
            signal,
          ))
            if (!(await store.has(body))) return false;
          const read = (ref) => readStoredLogicalRange(store, ref, signal);
          for (const root of [value.content.palette, value.content.document.members].filter(Boolean))
            for await (const _ of logicalRangeRows(root, read, { signal })) {
              /* verify private roots */
            }
          if (value.content.document.projections)
            for await (const _ of logicalRecordRows(store, value.content.document.projections, { signal })) {
              /* verify fields */
            }
          await visitSearchProjectionResources(store, value.content.projection, { signal });
        } catch (error) {
          if (
            [
              "LOGICAL_OUTPUTS_UNAVAILABLE",
              "LOGICAL_RANGE_UNAVAILABLE",
              "LOGICAL_RECORD_UNAVAILABLE",
              "SEARCH_PROJECTION_UNAVAILABLE",
            ].includes(error.code)
          )
            return false;
          throw error;
        }
      }
      product = value;
      return true;
    };
    const retained = old?.identity === identity && (await restore(old, false));
    let prepared = false;
    const result = await session.node(
      "placed-logical-source",
      1,
      { identity },
      [],
      async () => {
        // Rebuild an evicted memo locator from the exact product still owned
        // by the accepted page, without reopening its source or SQL spool.
        if (retained) return { body: old.body };
        prepared = true;
        const content = await source.prepare((preparedSource) =>
          prepareCompositionPageContent({
            ...options,
            sources: [preparedSource],
            coordinateVersion: 2,
            rootIdentity: keyOf("placed-source-root/1", source.key, page),
          }),
        );
        product = {
          version: 1,
          kind: "placed-logical-source",
          identity,
          source: source.projection.body,
          placement: { source: source.key, page },
          content: placedSourceContent(content),
        };
        return { body: await store.put(JSON.stringify(product)) };
      },
      {
        signal,
        verify: (value) => /^[a-f0-9]{64}$/u.test(value?.body),
        restore: (value) => (retained && value.body === old.body ? true : restore(value)),
      },
    );
    const body = result.value.body;
    if (!product && !(await restore(result.value, false))) throw Error("Placed source disappeared");
    if (prepared) built++;
    else reused++;
    await options.completedSource?.(page, source.key, { key: result.key, result: result.digest });
    current.push({
      key: source.key,
      identity,
      body,
      product,
      manifest: JSON.parse(await store.get(product.content.document.manifest)),
    });
    onWork?.({ compositionSourcesBuilt: built, compositionSourcesReused: reused });
  }
  if (!current.length) return prepareCompositionPageContent({ ...options, sources: [] });
  const oldSources = [];
  for (const row of prior.values()) {
    const bytes = await store.get(row.body);
    if (!bytes) continue;
    const product = JSON.parse(bytes);
    oldSources.push({
      ...row,
      product,
      manifest: JSON.parse(await store.get(product.content.document.manifest)),
    });
  }
  return composePlacedSources({ ...options, previous: priorContent, current, oldSources });
}

async function composePlacedSources({ store, session, signal, current, oldSources, previous, page, title }) {
  const catalog = await LogicalOutputCatalog.open(store, signal),
    pending = new Map(),
    indexOutputs = {};
  const emit = (bytes, hash) => {
      pending.set(hash, bytes);
      catalog.include(hash);
      return logicalAddressFile(hash);
    },
    drain = async () => {
      await publishContentBatch(store, pending, signal);
      pending.clear();
    },
    join = (references) => {
      const writer = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
      for (const reference of references) if (reference) writer.appendRange(reference);
      return writer.finish();
    },
    oldByKey = new Map(oldSources.map((source) => [source.key, source])),
    currentByKey = new Map(current.map((source) => [source.key, source])),
    keys = new Set([...oldByKey.keys(), ...currentByKey.keys()]);
  const changes = (select) =>
    [...keys].flatMap((key) => {
      const before = oldByKey.get(key),
        after = currentByKey.get(key);
      if (before?.body === after?.body) return [];
      return [{ before: before ? select(before) : null, after: after ? select(after) : null }];
    });
  const index = (name, kind, prior, select, overrides = [], rawKeys = false) =>
    withTask(
      "合并跨文档地址",
      (progress) =>
        mergeLogicalAddressIndexes({
          store,
          kind,
          progress: { meter: progress.meter, action: (label) => progress.current(name, label) },
          previous: prior ?? null,
          previousOutputs: previous?.indexOutputs?.[name],
          onOutputs: (value) => (indexOutputs[name] = value),
          changes: prior
            ? changes(select)
            : current.map((source) => ({ before: null, after: select(source) })),
          overrides,
          rawKeys,
          signal,
          catalog,
        }),
      { object: name, kind: "phase" },
    );
  const positions = async (name, root, prior, select, extraAnchors = []) => {
    await drain();
    const pageOverrides = [];
    const visit = async (
      reference,
      roots,
      parent = null,
      slot = 0,
      beforeCount = 0,
      beforeExtent = 0,
      remove = false,
      parents = [],
    ) => {
      pageOverrides.push([
        reference.digest,
        remove
          ? null
          : {
              reference,
              parent,
              slot,
              beforeCount,
              beforeExtent,
              ...(parents.length ? { parents } : {}),
            },
      ]);
      if (roots.has(reference.digest)) return;
      const value = await readStoredLogicalRange(store, reference, signal);
      if (value.children) {
        let count = 0,
          extent = 0;
        for (const [index, child] of value.children.entries()) {
          await visit(
            child,
            roots,
            reference.digest,
            index,
            count,
            extent,
            remove,
            parent === null ? [] : [[reference.digest, parent, beforeCount, beforeExtent]],
          );
          count += child.count;
          extent += child.extent;
        }
      }
    };
    if (prior)
      await visit(
        prior.root,
        new Set(
          oldSources
            .map(select)
            .filter(Boolean)
            .map((value) => value.root.digest),
        ),
        null,
        0,
        0,
        0,
        true,
      );
    await visit(
      root,
      new Set(
        current
          .map(select)
          .filter(Boolean)
          .map((value) => value.root.digest),
      ),
    );
    return {
      version: 1,
      root,
      anchors: await index(
        name + ".anchors",
        "range-anchor",
        prior?.anchors,
        (source) => select(source)?.anchors ?? null,
        extraAnchors,
      ),
      pages: await index(
        name + ".pages",
        "range-page",
        prior?.pages,
        (source) => select(source)?.pages ?? null,
        pageOverrides,
      ),
    };
  };
  try {
    const priorManifest = previous?.document?.manifest
      ? JSON.parse(await store.get(previous.document.manifest))
      : null;
    const ranges = Object.fromEntries(
      ["flow", "layout", "textLayout", "geometry", "content"].map((field) => [
        field,
        join(current.map(({ manifest }) => manifest[field])),
      ]),
    );
    const rootKey = keyOf("logical-composition-root/1", page),
      children = new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
      addressOverrides = [],
      bodyOverrides = (previous?.compositionBodies ?? []).map((body) => [body, null]),
      compositionBodies = [];
    let nodes = 1,
      shards = 0;
    const publishNode = async (node) => {
      const bytes = wrapPayload(gzipSync(Buffer.from(JSON.stringify(node)), { level: 6, mtime: 0 })),
        body = await store.put(bytes);
      catalog.include(body);
      addressOverrides.push([logicalNodeAddress("node", node.key), body]);
      bodyOverrides.push([body, body]);
      compositionBodies.push(body);
      return body;
    };
    for (const source of current) {
      const original = JSON.parse(gunzipSync(unwrapPayload(await store.get(source.manifest.root)))),
        { tag: _tag, namespace: _namespace, attributes: _attributes, ...fields } = original,
        fragment = { ...fields, type: "fragment", parent: rootKey };
      await publishNode(fragment);
      children.append({ key: fragment.key, node: fragment }, fragment.span.count);
      nodes += source.manifest.nodes;
      shards += source.manifest.shards;
    }
    const empty = join([]),
      attributes = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
    const attributeText = '[{"name":"class","value":"content"}]';
    attributes.append(attributeText, attributeText.length);
    const rootNode = {
        version: 1,
        kind: "logical-node",
        key: rootKey,
        parent: null,
        type: "element",
        tag: "article",
        namespace: "http://www.w3.org/1999/xhtml",
        attributes: attributes.finish(),
        children: children.finish(),
        aliases: empty,
        span: { count: ranges.flow.count },
        shards,
      },
      root = await publishNode(rootNode);
    await drain();
    let first = ranges.flow;
    for (;;) {
      const value = await readStoredLogicalRange(store, first, signal);
      if (!value.children) break;
      first = value.children[0];
    }
    const flowPositions = await positions(
        "flowPositions",
        ranges.flow,
        priorManifest?.flowPositions,
        ({ manifest }) => manifest.flowPositions,
        ranges.flow.count ? [[logicalNodeAddress("node", rootKey), [first.digest, 0]]] : [],
      ),
      shardPositions = await positions(
        "shardPositions",
        ranges.content,
        priorManifest?.shardPositions,
        ({ manifest }) => manifest.shardPositions,
      ),
      manifest = {
        version: 2,
        root,
        index: await index(
          "index",
          "reference",
          priorManifest?.index,
          ({ manifest }) => manifest.index,
          addressOverrides,
        ),
        bodies: await index(
          "bodies",
          "node",
          priorManifest?.bodies,
          ({ manifest }) => manifest.bodies,
          bodyOverrides,
        ),
        layoutCoordinates: "range/1",
        flowPositions,
        shardPositions,
        ...ranges,
        nodes,
        shards,
        nativeWindow: 1,
        presentationText: 1,
        ...(current.every(({ manifest }) => manifest.nativeText === 1) ? { nativeText: 1 } : {}),
      };
    const outline = {
      ...(await composeOutline(current, previous?.outline, join, (...args) =>
        positions("outline.positions", ...args),
      )),
      documentRoot: manifest.root,
    };
    const members = current.filter(({ manifest }) => manifest.sourceMembers);
    if (members.length) {
      const root = join(members.map(({ manifest }) => manifest.sourceMembers.root));
      await drain();
      const select = ({ manifest }) => manifest.sourceMembers?.positions;
      const sourceMembers = {
        version: 2,
        document: manifest.root,
        layout: manifest.layout.digest,
        root,
        positions: await positions(
          "sourceMembers.positions",
          root,
          priorManifest?.sourceMembers?.positions,
          select,
        ),
      };
      if (members.every(({ manifest }) => manifest.sourceMembers.coverageLayout)) {
        const coverage = (source, key) => {
          const owned = source.manifest.sourceMembers;
          if (key && owned?.selections) return (owned.selections[key] ?? owned.selections.none)?.root;
          if (!key && owned?.coverageLayout) return owned.coverageLayout;
          const writer = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
          writer.appendRange(source.manifest.layout, "source-without-members:" + source.key);
          return writer.finish();
        };
        sourceMembers.coverageLayout = join(current.map((source) => coverage(source)));
        if (
          members.every(({ manifest }) => {
            const owned = manifest.sourceMembers,
              value = owned.coverageGeometry;
            return value?.base === manifest.geometry.digest && value.mask === owned.coverageLayout.digest;
          })
        ) {
          const roots = current.map(({ manifest }) => {
            if (manifest.sourceMembers) return manifest.sourceMembers.coverageGeometry.root;
            const writer = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
            writer.appendRange(manifest.geometry, "reading-projection");
            return writer.finish();
          });
          sourceMembers.coverageGeometry = {
            base: manifest.geometry.digest,
            mask: sourceMembers.coverageLayout.digest,
            root: join(roots),
          };
        }
        if (members.every(({ manifest }) => manifest.sourceMembers.selections)) {
          sourceMembers.selections = {};
          const selectionKeys = new Set(
            members.flatMap(({ manifest }) => Object.keys(manifest.sourceMembers.selections)),
          );
          for (const key of selectionKeys) {
            const select = ({ manifest }) => {
              const selections = manifest.sourceMembers?.selections;
              return selections ? ((selections[key] ?? selections.none)?.outline ?? null) : null;
            };
            sourceMembers.selections[key] = {
              root: join(current.map((source) => coverage(source, key))),
              outline: await index(
                "sourceMembers.selections." + key,
                null,
                priorManifest?.sourceMembers?.selections?.[key]?.outline,
                select,
                [],
                true,
              ),
            };
            const ordinal = current.map((source) => {
              const outline = source.product.content.outline.root,
                selections = source.manifest.sourceMembers?.selections,
                value = (selections?.[key] ?? selections?.none)?.outlineVisibility;
              if (!outline.count) return new LogicalRangeWriter(emit, { inlineBytes: 4096 }).finish();
              return value?.rows === outline.digest && value.root.count === outline.count ? value.root : null;
            });
            if (ordinal.every(Boolean))
              sourceMembers.selections[key].outlineVisibility = {
                rows: outline.root.digest,
                root: join(ordinal),
              };
            const geometry = current.map(({ manifest }) => {
              const selections = manifest.sourceMembers?.selections;
              if (!manifest.sourceMembers) {
                const writer = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
                writer.appendRange(manifest.geometry, "reading-projection");
                return writer.finish();
              }
              const selected = selections[key] ?? selections.none,
                value = selected.coverageGeometry;
              return value?.base === manifest.geometry.digest &&
                value.mask === selected.root.digest &&
                value.root.count === manifest.geometry.count
                ? value.root
                : null;
            });
            if (geometry.every(Boolean))
              sourceMembers.selections[key].coverageGeometry = {
                base: manifest.geometry.digest,
                mask: sourceMembers.selections[key].root.digest,
                root: join(geometry),
              };
          }
        }
      }
      manifest.sourceMembers = sourceMembers;
    }
    await drain();
    const search = await withTask(
      "装配跨文档检索",
      (progress) =>
        storeComposedSearchSeed({
          store,
          progress,
          manifest,
          outline,
          session,
          signal,
          previous: previous?.seed,
          previousPolicy: previous?.seedPolicy,
          previousIndexOutputs: previous?.routerIndexOutputs,
          sources: current.map(({ key, product }) => ({
            source: key,
            seed: product.content.seed,
            count: product.content.projection.blockCount,
          })),
        }),
      { object: page, kind: "phase" },
    );
    // Inspection pages explicitly opt out of site-wide indexing. Their page
    // search consumes the source directory above; no second corpus is rebuilt.
    const projectionBody = await store.put(
      JSON.stringify({
        format: 2,
        relative: page,
        n: null,
        t: title,
        includeInSite: false,
        metadataOk: true,
        sections: [],
        count: 0,
        root: null,
      }),
    );
    const document = { manifest: await store.put(JSON.stringify(manifest)) },
      outputs = await storeLogicalRangeRoots(
        store,
        [
          await withoutSourceSearchOutputs(
            store,
            [
              ...current.map(({ product }) => product.content.outputs),
              await catalog.finish(),
              ...Object.values(indexOutputs).flatMap((value) => (value ? [value.outputs] : [])),
            ],
            signal,
          ),
          search.outputs,
        ],
        signal,
      ),
      evidence = { contexts: 0, errors: false, code: false, diagram: false };
    for (const { product } of current) {
      evidence.contexts += product.content.contentEvidence.contexts;
      for (const key of ["errors", "code", "diagram"]) evidence[key] ||= product.content.contentEvidence[key];
    }
    document.outputs = outputs;
    const mountGroups = current.map(({ product }) => product.content.document.mountGroups).filter(Boolean);
    if (mountGroups.length) document.mountGroups = await storeLogicalRangeRoots(store, mountGroups, signal);
    return {
      document,
      outline,
      compositionBodies,
      indexOutputs,
      palette: await storeLogicalRangeRoots(
        store,
        current.map(({ product }) => product.content.palette),
        signal,
      ),
      applicationOutputs: await storeLogicalRangeRoots(
        store,
        current.map(({ product }) => product.content.applicationOutputs),
        signal,
      ),
      placedSources: await storeLogicalRangeEntries(
        store,
        current.map(({ key, identity, body }) => ({ key, identity, body })),
        signal,
      ),
      seed: search.seed,
      seedPolicy: search.policy,
      ...(search.routerIndexOutputs ? { routerIndexOutputs: search.routerIndexOutputs } : {}),
      outputs,
      contentEvidence: evidence,
      projection: {
        relative: page,
        body: projectionBody,
        storage: 2,
        title: null,
        indexed: false,
        blockCount: 0,
        sources: [],
      },
    };
  } finally {
    await catalog.dispose();
  }
}

async function composeOutline(sources, previous, join, positions) {
  const select = ({ product }) => product.content.outline,
    outlines = sources.map(select),
    root = join(outlines.map((value) => value.root));
  const rows = outlines.map((value) => value.depths.all).filter((value) => value.count);
  const depth = {
    count: rows.reduce((count, row) => count + row.count, 0),
    min: rows.length ? Math.min(...rows.map((row) => row.min)) : null,
    max: rows.length ? Math.max(...rows.map((row) => row.max)) : null,
  };
  return {
    version: 3,
    root,
    geometry: join(outlines.map((value) => value.geometry)),
    depths: { all: depth },
    search: join(outlines.map((value) => value.search)),
    positions: await positions(root, previous?.positions, (source) => select(source).positions),
  };
}
