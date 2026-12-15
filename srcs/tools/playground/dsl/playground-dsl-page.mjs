import path from "node:path";
import { readFile, mkdir, readdir } from "node:fs/promises";
import { deserialize } from "node:v8";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { InputSnapshot } from "../../../compiler/storage/dependencies/inputs.mjs";
import {
  semanticSnapshotClosure,
  closureKey,
} from "../../../compiler/storage/dependencies/algorithm-keys.mjs";
import { phasePackageKey } from "../../../compiler/storage/dependencies/phase-package-key.mjs";
import { CompilerSession, digest, keyOf } from "../../../compiler/storage/store.mjs";
import { readReceipt, commitOutputs, outputsValidEach } from "../../../compiler/output/transaction.mjs";
import { forkReceiptStats } from "../../../compiler/output/receipts/receipt-stats.mjs";
import { prepareDerivedCommandPublication } from "../../../compiler/output/derived-command-publication.mjs";
import {
  pinTransactionCommandInputs,
  pinOutputCommandInputs,
} from "../../../compiler/command/inputs/command-output-input-pins.mjs";
import {
  removeOutputManifestContribution,
  composeOutputManifests,
} from "../../../compiler/output/output-manifest.mjs";
import { diffOutputManifests } from "../../../compiler/output/manifest-delta.mjs";
import { retainMinimapOutputs } from "../../../compiler/minimap/delivery/minimap-prebuilt.mjs";
import { withPublicationOutputsIdentity } from "../../../compiler/publication/delivery/publication-output-identity.mjs";
import { applicationOutputEntries } from "../../../compiler/logical/storage/logical-output-catalog.mjs";
import { openDslSourceInventory } from "../../../compiler/dsl-inspection/inventory/dsl-source-inventory-reader.mjs";
import { createDslInspectionSourceHost } from "../../../compiler/dsl-inspection/dsl-inspection-source-host.mjs";
import { prepareDslInspectionSourcePlans } from "../../../compiler/dsl-inspection/dsl-inspection-source-plans.mjs";
import { renderLogicalDocumentPage } from "../../../compiler/logical/logical-document-page.mjs";
import { navigationRecordRoots } from "../../../compiler/navigation/records/navigation-record-markup.mjs";
import { navigationContexts } from "../../../compiler/navigation/navigation-markup.mjs";
import { loadProjectSettings } from "../../../scripts/config-runtime.mjs";
import { task } from "../../../platform/task-progress.mjs";
import { beginOutputPreparation } from "../../../compiler/output/completed-stage-retention.mjs";
import { contentPageTransport } from "../../../compiler/content/content-page-product.mjs";
import { sourceProductKeys } from "../../../compiler/source/composition/source-product-keys.mjs";
import { prepareDslInspectionReturns } from "../../../compiler/dsl-inspection/dsl-inspection-return.mjs";
import { prepareInspectionDisclosures } from "../../../compiler/dsl-inspection/dsl-inspection-disclosures.mjs";
import { storeLogicalRangeRoots } from "../../../compiler/logical/storage/logical-range-store.mjs";

export async function loadDslSourceSet(root, id) {
  if (!id) return null;
  if (!/^[a-z][a-z0-9-]*$/u.test(id)) throw Error("SOURCESET 需要已声明的来源集合名称");
  // 框架检查集合随框架发布；站点可以在自己的 playground 目录追加集合，同名即冲突。
  const declared = [];
  for (const directory of ["srcs/playground/dsl/source-sets", "assets/playground/dsl/source-sets"]) {
    const bytes = await readFile(path.join(root, directory, id + ".json")).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (bytes) declared.push([directory, bytes]);
  }
  if (!declared.length) throw Error("未声明的 DSL 来源集合：" + id);
  if (declared.length > 1) throw Error(`DSL 来源集合 ${id} 同时由框架与站点声明`);
  const value = JSON.parse(declared[0][1]);
  if (value.version !== 1 || !Array.isArray(value.sources) || !value.sources.length)
    throw Error("DSL 来源集合格式无效");
  // A versioned resource family declares its ordinary collection once. New
  // original Markdown members keep their inventory identity and exact bytes;
  // they must not disappear from the full page because another shard added
  // a resource without editing this entry's per-file placement table.
  const localPath = (value, pattern) =>
    typeof value === "string" &&
    pattern.test(value) &&
    value.split("/").every((part) => part && part !== "." && part !== "..");
  const includeResources = async (directory, collection) => {
    for (const entry of (await readdir(path.join(root, directory), { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name, "en"),
    )) {
      if (entry.name.startsWith(".")) continue;
      const source = path.posix.join(directory, entry.name);
      if (entry.isDirectory()) await includeResources(source, collection);
      else if (entry.isFile() && source.endsWith(".md")) {
        if (!value.sources.includes(source)) value.sources.push(source);
        const documents = (value.sourceDocuments ??= {});
        if (!documents[source]) {
          // Ordinary source maintenance mirrors the filename's topic into H1.
          // Preserve the resource's original title, otherwise preparation
          // changes its bytes after the inventory captured the source digest.
          const raw = await readFile(path.join(root, source), "utf8"),
            title = /^# ([^\r\n]+)\r?$/mu.exec(raw)?.[1] ?? path.posix.basename(source, ".md"),
            number = "90" + parseInt(digest(source).slice(0, 8), 16).toString().padStart(10, "0");
          documents[source] = path.posix.join(collection, number + "-" + title + ".md");
        }
      }
    }
  };
  for (const [directory, collection] of Object.entries(value.resourceDirectories ?? {})) {
    if (
      !localPath(directory, /^(?:srcs|assets)\/playground\/dsl\/.+$/u) ||
      !localPath(collection, /^docs\/playground\/dsl\/.+$/u)
    )
      throw Error("DSL 资源目录及普通集合位置无效");
    await includeResources(directory, collection);
  }
  for (const source of value.sources)
    if (!localPath(source, /^(?:docs|src|(?:srcs|assets)\/playground\/dsl)\/.+\.md$/u))
      throw Error("DSL 来源集合需要原始 Markdown 的仓库内路径");
  for (const [source, document] of Object.entries(value.sourceDocuments ?? {}))
    if (
      !value.sources.includes(source) ||
      typeof document !== "string" ||
      !/^docs\/playground\/dsl\/.+\.md$/u.test(document) ||
      document.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw Error("DSL 资源的普通编译位置需要位于 docs/playground/dsl");
  return { ...value, id };
}

/** Compile exactly the captured business inventory through ordinary source
 * policies. Explicit demo sets additionally declare their ordinary source
 * placement; those resources never expand the default business inventory. */
export async function* dslCompilationDocuments(generated, sourceInputs, signal) {
  const inventory = await openDslSourceInventory(generated.sourceInventory.root, {
    manifest: generated.sourceInventory.manifest,
  });
  try {
    for (const source of inventory.sources(signal)) {
      const document = sourceInputs?.sourceDocuments?.[source.identity] ?? source.identity;
      if (!document.startsWith("docs/")) throw Error("DSL 资源未声明普通编译位置：" + source.identity);
      yield document.slice("docs/".length);
    }
  } finally {
    inventory.close();
  }
}

/** This developer host publishes the native page product, not a second
 * renderer. All source tasks come from accepted ordinary build receipts. */
export async function buildDslInspectionPage({
  root,
  generated,
  selection,
  sourceInputs = selection,
  minimap = false,
  signal,
}) {
  // This operation advances an issued command, so its executing compiler must
  // be that command's real frozen program as well as consume its source tasks.
  if (
    !process.env.AIRI_COMMAND_INPUT_ROOT ||
    path.resolve(root) !== path.resolve(process.env.AIRI_COMMAND_INPUT_ROOT) ||
    path.resolve(root) !== fileURLToPath(new URL("../../../../", import.meta.url)).replace(/\/$/u, "")
  )
    throw Error("DSL 页面须由来源构建的冻结宿主生成，请使用 make author ACTION=playground KIND=dsl");
  const config = loadProjectSettings(root),
    cache = path.join(root, config.site.buildCacheDir, "compiler"),
    retainedOutput = path.resolve(root, sourceInputs?.retainedOutput ?? config.site.distRoot),
    sourceReceipt = await readReceipt(path.join(cache, digest(retainedOutput).slice(0, 16), "state.json")),
    references = new Map(
      Object.values(sourceReceipt?.developmentDocuments ?? {}).map((row) => [
        "docs/" + row.relative.replace(/\.html$/u, ".md"),
        row,
      ]),
    ),
    inventory = await openDslSourceInventory(generated.sourceInventory.root, {
      manifest: generated.sourceInventory.manifest,
    }),
    session = new CompilerSession(sourceReceipt.artifactRoot),
    store = session.store;
  let host;
  try {
    const referenceForSource = (source) =>
        references.get(sourceInputs?.sourceDocuments?.[source.identity] ?? source.identity),
      missing = [];
    for (const source of inventory.sources(signal))
      if (referenceForSource(source)?.sourceDigest !== source.digest) missing.push(source.identity);
    if (missing.length)
      throw Object.assign(
        Error(
          `缺少 ${missing.length} 份来源的匹配正式保留输入；尚未生成全量 DSL HTML。` +
            ` ${missing.slice(0, 3).join("；")}`,
        ),
        { code: "DSL_SOURCE_INPUTS_MISSING", sources: missing },
      );
    const identity = createHash("sha256"),
      variants = new Map();
    let data, firstKeys;
    const sourceKeys = [
      "frontKey",
      "syntaxKey",
      "domainKey",
      "webKey",
      "codeKey",
      "preparedKey",
      "analysisKey",
      "kit",
      "payloadKey",
      "minimapImplementation",
    ];
    for (const source of inventory.sources(signal)) {
      const reference = referenceForSource(source),
        header = deserialize(await store.get(reference.body)),
        keys = sourceKeys.map((name) => header[name]),
        collection = sourceReceipt.collections[header.task.collection],
        mode = collection?.symbolKey ? "symbols" : "plain",
        variant = keyOf(header.regionKey, header.pageKey);
      // The ordinary worker binds the region and shell algorithms per
      // collection. The other inputs are shared by the frozen compiler.
      if (
        (firstKeys && keyOf(keys) !== keyOf(firstKeys)) ||
        (variants.has(mode) && variants.get(mode) !== variant)
      )
        throw Error("来源保留输入不属于同一编译实现：" + source.identity + "，请沿正常构建刷新后重试");
      firstKeys ??= keys;
      variants.set(mode, variant);
      data ??= deserialize(await store.get(header.compilation));
      identity.update(
        // Resource-only changes (for example a DEMO bundle) leave Markdown and
        // compiler keys unchanged. Include the accepted body receipt as well.
        JSON.stringify([
          source.identity,
          source.digest,
          reference.body,
          header.baseline?.document,
          keys,
          mode,
          variant,
        ]) + "\n",
      );
    }
    const contentIdentity = identity.digest("hex"),
      captured = new InputSnapshot(),
      closure = await semanticSnapshotClosure(root, captured, [fileURLToPath(import.meta.url)]),
      lock = await captured.hash(path.join(root, "srcs/package-lock.json")),
      implementation = closureKey(
        root,
        closure,
        "dsl-inspection-page/1",
        await phasePackageKey(root, captured, closure, lock),
        process.version,
      ),
      sourceRecipeKeys = await sourceProductKeys(root, captured, { lock }),
      placementClosure = await semanticSnapshotClosure(root, captured, [
        path.join(root, "srcs/compiler/dsl-inspection/dsl-inspection-source-plans.mjs"),
        path.join(root, "srcs/compiler/dsl-inspection/inventory/dsl-source-placement.mjs"),
      ]),
      placementKey = closureKey(
        root,
        placementClosure,
        "dsl-source-placement/1",
        await phasePackageKey(root, captured, placementClosure, lock),
        process.version,
      ),
      catalogue = JSON.parse(await readFile(generated.catalogue.file)),
      manifest = JSON.parse(await store.get(catalogue.manifest)),
      collection = "playground/dsl",
      id = "00-【DSL检查】全部类型与原生交互",
      entry = `${collection}/${id}.html`,
      output = retainedOutput,
      coverage = {
        full: !selection,
        sources: inventory.manifest.documents,
        blocks: inventory.manifest.blocks,
        ...(selection ? { selection: selection.id } : {}),
      },
      recordRoots = new Map(),
      packContexts = new Map(),
      sourcePages = [],
      navigationRuntimes = new Set();
    let navigationRuntime, navigationStyles;
    host = createDslInspectionSourceHost({
      cacheRoot: store.root,
      memoryBytes: 512 * 2 ** 20,
      resourcePlan: { workers: 1, io: 1 },
      referenceForSource,
    });
    const sourceReturns = await prepareDslInspectionReturns({
      root,
      inventory,
      session,
      signal,
      sourceFor: async (source, signal) => {
        const origin = await host.returnSourceForSource(source, signal),
          collection = sourceReceipt.collections?.[origin.collection],
          page = collection?.docs?.[origin.id],
          pageDigest = collection?.outputs?.[origin.page];
        if (page?.sourceHash !== source.digest || !pageDigest || page.outputs?.[origin.page] !== pageDigest)
          throw Error("DSL 来源缺少同代已发布普通页面：" + source.identity);
        return { ...origin, pageDigest };
      },
    });
    for (const source of inventory.sources(signal)) {
      const navigation = await host.pageInputsForSource(source, signal);
      sourcePages.push([entry, source.identity]);
      navigationRuntime ??= navigation.navigationRuntime;
      navigationStyles ??= navigation.navigationStyles;
      if (navigation.navigationRuntime) navigationRuntimes.add(navigation.navigationRuntime);
      for (const row of navigationRecordRoots(navigation.navigationRecords ?? [])) {
        const previous = recordRoots.get(row.index.hash);
        // Preserve the normal producer's conflict semantics while retiring
        // duplicate per-source arrays before loading the next source header.
        if (previous) navigationRecordRoots([previous, row]);
        else recordRoots.set(row.index.hash, row);
      }
      for (const ref of navigationContexts(navigation.navigationContexts ?? [])) {
        const previous = packContexts.get(ref.hash);
        if (previous) navigationContexts([previous, ref]);
        else packContexts.set(ref.hash, ref);
      }
    }
    const preparation = await beginOutputPreparation({
      store,
      inputs: { ...sourceReceipt.commandInputs, output },
      request: { kind: "dsl-inspection", content: contentIdentity, implementation, minimap },
      pages: [entry],
      sourcePages,
      sharedOutputs: {},
      signal,
    });
    let reportSourceWork;
    const page = await renderLogicalDocumentPage({
      onWork: (work) => reportSourceWork?.(work),
      contentTransport: contentPageTransport,
      session,
      identity: contentIdentity,
      implementation,
      sourceImplementation: keyOf(sourceRecipeKeys.sourceProduct, placementKey),
      compositionImplementation: sourceRecipeKeys.composition,
      closedImplementation: sourceRecipeKeys.closedSource,
      nativeImplementation: sourceRecipeKeys.nativeSource,
      outlineImplementation: sourceRecipeKeys.outline,
      analysisKey: data.analysisKey,
      kit: data.kit,
      title: selection?.title ?? "DSL 检查 · 全部类型与原生交互",
      input: {
        id,
        collection,
        chapters: [],
        identity: { ...data.task.identity, brandName: "DSL 检查" },
        sourceDigest: contentIdentity,
        searchIncludeInSite: false,
        showRightPane: true,
        minimap,
      },
      assets: data.assets,
      sharedResources: data.sharedResources,
      sources: async function* (signal, { pageRelative, onWork }) {
        const observation = task("装配原始 DSL 文档"),
          meter = observation.meter("sources", { total: inventory.manifest.documents, unit: "原文" });
        const contributions = observation.meter("contributions", { unit: "项原文贡献" }),
          staged = observation.meter("staged", { unit: "项已装配贡献" }),
          nodes = observation.meter("nodes", { unit: "原生节点" }),
          addresses = observation.meter("addresses", { unit: "条正文地址" }),
          verified = observation.meter("verified", { unit: "个复用引用" }),
          prepared = observation.meter("prepared", { unit: "个检索单元" }),
          projected = observation.meter("projected", { unit: "个检索投影" });
        let complete = false,
          currentSource,
          totalVerified = 0,
          beforeSource = 0,
          localNodes = 0,
          localAddresses = 0;
        // Unit and range writers report once per finished product. Unlike the
        // current file's label, the open meters span the whole composition.
        reportSourceWork = (work) => {
          if (!currentSource) return;
          let action;
          if (work.logicalSourceResourcesChecked !== undefined) {
            totalVerified = work.logicalSourceResourcesChecked;
            verified.set(totalVerified);
            action = `核对复用原文 · ${totalVerified - beforeSource} 个引用`;
          } else if (work.logicalSourceContributionsStaged !== undefined) {
            staged.add(1);
            action = `装配原文 · 已处理 ${work.logicalSourceBlocksStaged} 块`;
          } else if (work.logicalContributionsBuilt !== undefined) {
            contributions.add(1);
            action = `准备原文 · 新建 ${work.logicalContributionsBuilt} 项，复用 ${work.logicalContributionsReused} 项`;
          } else if (work.logicalCompositionSearchUnits !== undefined) {
            projected.add(1);
            action = `写入检索 · ${work.logicalCompositionSearchUnits} 单元`;
          } else if (work.logicalCompositionSearchUnitsPrepared !== undefined) {
            prepared.add(1);
            action = `准备检索 · ${work.logicalCompositionSearchUnitsPrepared} 单元`;
          } else if (work.nativeLogicalProgramNodes !== undefined) {
            nodes.add(work.nativeLogicalProgramNodes);
            localNodes += work.nativeLogicalProgramNodes;
            action = `装配原生正文 · ${localNodes} 节点`;
          } else if (work.logicalAddressRecords !== undefined) {
            addresses.add(work.logicalAddressRecords);
            localAddresses += work.logicalAddressRecords;
            action = `生成正文地址 · ${localAddresses} 条`;
          }
          if (action) observation.current(currentSource, action);
        };
        try {
          yield* prepareDslInspectionSourcePlans({
            root,
            inventory,
            store,
            optionsForSource: host.optionsForSource,
            acceptedSourceFor: host.acceptedSourceFor,
            projectionForSource: host.projectionForSource,
            pageRelative,
            onWork,
            onProgress: ({ source, completed }) => {
              currentSource = source;
              beforeSource = totalVerified;
              localNodes = localAddresses = 0;
              meter.set(completed);
              observation.current(source, "准备原文贡献与原生范围");
            },
            signal,
          });
          meter.set(inventory.manifest.documents);
          complete = true;
        } finally {
          reportSourceWork = undefined;
          observation.end(complete ? "success" : signal?.aborted ? "cancelled" : "error");
        }
      },
      pageRelative: entry,
      output: entry,
      algorithmKey: keyOf([...variants].sort(), implementation),
      payloadKey: data.payloadKey,
      minimapDelivery: minimap,
      minimapImplementation: data.minimapImplementation,
      materialize: false,
      memberPresentation: true,
      sourceProjections: true,
      completedSource: preparation?.completedSource,
      previousPage: sourceReceipt.collections?.[collection]?.docs?.[id],
      async preparePageData({ markers, content, manifest, signal }) {
        const prepared = await prepareInspectionDisclosures({
          root,
          session,
          content,
          manifest,
          signal,
        });
        markers["airi-dsl-inspection"].disclosures = prepared.disclosures;
        if (prepared.pairs) manifest.sourceMembers.intersections = prepared.pairs;
        return prepared.outputs;
      },
      pageData: {
        "airi-dsl-inspection": {
          ...manifest,
          returns: {
            ...sourceReturns.reference,
            base: (path.posix.relative(path.posix.dirname(entry), ".") || ".") + "/",
          },
        },
        "airi-dsl-inspection-coverage": coverage,
      },
      additionalOutputs: await storeLogicalRangeRoots(
        store,
        [catalogue.outputs, sourceReturns.outputs],
        signal,
      ),
      navigationRuntime,
      navigationStyles,
      navigationRecords: navigationRecordRoots([...recordRoots.values()]),
      navigationContexts: navigationContexts([...packContexts.values()]),
      signal,
    });
    const updates = {},
      include = (file, body) => {
        if (updates[file] && updates[file] !== body) throw Error("原生检查页资源身份冲突：" + file);
        updates[file] = body;
      },
      publishedBody = (file) =>
        sourceReceipt.root?.outputs?.[file] ??
        Object.values(sourceReceipt.collections ?? {})
          .map((row) => row.sharedOutputs?.[file] ?? row.symbolRootOutputs?.[file] ?? row.outputs?.[file])
          .find(Boolean),
      includeApplicationFile = async (file, body = publishedBody(file)) => {
        signal?.throwIfAborted();
        if (!body) throw Error("正式来源缺少应用资源声明：" + file);
        if (
          !(await store.has(body)) &&
          (await store.put(await readFile(path.join(retainedOutput, file)))) !== body
        )
          throw Error("正式来源应用资源摘要不符：" + file);
        include(file, body);
      };
    for (const [file, body] of Object.entries(page.outputs)) include(path.posix.join(collection, file), body);
    for await (const [file, body] of applicationOutputEntries(store, page.applicationOutputs, signal))
      include(file, body);
    const nativeOutputs = { ...updates },
      sourceRoot = removeOutputManifestContribution(
        sourceReceipt.root.outputs,
        sourceReceipt.root.producerOutputs?.dslInspection ?? {},
      );
    // Source-relative navigation stays inside the accepted ordinary product.
    // Publish that product's declared closure as supporting pages/resources;
    // never substitute a filesystem crawl or an unrelated prior collection.
    for (const record of [
      { outputs: sourceRoot },
      ...Object.entries(sourceReceipt.collections ?? {})
        .filter(([id]) => id !== collection)
        .map(([, value]) => value),
    ])
      for (const file in record?.outputs ?? {}) await includeApplicationFile(file, record.outputs[file]);
    for (const file of Object.values(data.sharedResources)) await includeApplicationFile(file);
    const fonts = JSON.parse(await store.get(updates[data.sharedResources.fonts]));
    for (const [file, body] of Object.entries(fonts.resources))
      await includeApplicationFile("_assets/" + file, body);
    for (const runtime of navigationRuntimes) await includeApplicationFile(`symbol-assets/${runtime}.js`);
    // Monaco styles are incorporated by the normal page style producer. Its
    // hash is not a separate published file. Navigation record scripts keep
    // their ordinary application-root addresses and accepted receipt closure.
    const collections = new Set();
    for (const source of inventory.sources(signal))
      collections.add(path.posix.dirname(referenceForSource(source).relative));
    for (const collection of collections)
      for (const [file, body] of Object.entries(sourceReceipt.collections[collection].outputs))
        if (/^symbol-(?:assets|records|packs)\//u.test(file)) await includeApplicationFile(file, body);
    if (data.assets.symbolCommentsFile) {
      const sourceFile = path.posix.join(data.task.collection, data.assets.symbolCommentsFile),
        body = publishedBody(sourceFile);
      // A source collection without symbol contributions has no comments
      // product. The ordinary asset recipe can still carry its prospective
      // URL; only an actually published product belongs to this closure.
      if (body) {
        const file = path.posix.join(collection, data.assets.symbolCommentsFile),
          mirror = file.replace(/\.json$/u, ".js");
        await includeApplicationFile(file, body);
        await includeApplicationFile(mirror, publishedBody(sourceFile.replace(/\.json$/u, ".js")));
        nativeOutputs[file] = updates[file];
        nativeOutputs[mirror] = updates[mirror];
      }
    }
    await includeApplicationFile(data.assets.releaseFile);
    const namespace = path.join(cache, digest(output).slice(0, 16)),
      stateFile = path.join(namespace, "state.json"),
      previous = { ...sourceReceipt, stats: forkReceiptStats(sourceReceipt.stats ?? {}) },
      collectionsNext = {
        ...previous.collections,
        [collection]: {
          outputs: nativeOutputs,
          docs: {
            [id]: {
              sourceHash: contentIdentity,
              title: selection?.title ?? "DSL 检查",
              outputs: nativeOutputs,
              pageTemplate: page.pageTemplate,
              search: page.search,
            },
          },
        },
      },
      retainedMap = retainMinimapOutputs(updates, previous.minimap, collectionsNext),
      next = {
        ...previous,
        root: withPublicationOutputsIdentity(
          {
            ...previous.root,
            outputs: retainedMap.outputs,
            producerOutputs: {
              ...previous.root.producerOutputs,
              dslInspection: nativeOutputs,
              minimap: composeOutputManifests(
                ...Object.values(retainedMap.records).map((row) => row.outputs),
              ),
            },
          },
          previous.root,
        ),
        collections: collectionsNext,
        minimap: retainedMap.records,
      };
    if (minimap && previous.minimap?.[entry] && !next.minimap[entry])
      next.minimapFragmentPreviousProducts = {
        ...previous.minimapFragmentPreviousProducts,
        [entry]: { product: previous.minimap[entry].product },
      };
    const priorOutputs = composeOutputManifests(
        previous.root.outputs,
        ...Object.values(previous.collections).map((row) => row.outputs),
      ),
      candidates = Object.entries(nativeOutputs).filter(([file, body]) => priorOutputs[file] === body),
      valid = await outputsValidEach(output, candidates, previous.stats),
      damaged = new Set(candidates.filter((_, index) => !valid[index]).map(([file]) => file)),
      oldPage = previous.collections[collection]?.docs?.[id];
    if (
      !damaged.size &&
      oldPage?.sourceHash === contentIdentity &&
      oldPage.pageTemplate?.body === page.pageTemplate.body &&
      keyOf(next.root.outputs) === keyOf(previous.root.outputs)
    )
      return {
        entry,
        output,
        coverage,
        inspectionCounts: manifest.counts,
        generation: previous.generation,
        pageTimings: page.pageTimings,
        reused: true,
      };
    next.generation = keyOf(previous.generation, "dsl-inspection", contentIdentity, next.root.outputs);
    await pinTransactionCommandInputs({
      root: next.commandInputs.origin,
      directory: path.dirname(path.dirname(next.commandInputs.manifest)),
      receipt: { ...next.commandInputs, generation: next.generation },
    });
    const controls = await prepareDerivedCommandPublication({
        previous,
        next,
        output,
        store,
        kind: "dsl-inspection",
        key: keyOf(contentIdentity, implementation, nativeOutputs[entry]),
      }),
      liveOutputs = composeOutputManifests(
        next.root.outputs,
        ...Object.values(next.collections).map((row) => row.outputs),
      ),
      deletions = diffOutputManifests(previous.root.outputs, next.root.outputs).removed.filter(
        (file) => !Object.hasOwn(liveOutputs, file),
      );
    await mkdir(namespace, { recursive: true });
    await commitOutputs({
      root: output,
      stateFile,
      store,
      previous,
      next,
      updates: {
        ...Object.fromEntries(
          Object.entries(next.root.outputs).filter(
            ([file, body]) => priorOutputs[file] !== body || damaged.has(file),
          ),
        ),
        ...controls.updates,
      },
      previousOutputs: composeOutputManifests(priorOutputs, controls.previousOutputs),
      deletions,
      retiredOutputs: deletions,
      liveOutputs,
      outputReceipt: true,
      commitLast: controls.commitLast,
      signal,
    });
    await pinOutputCommandInputs({
      root: next.commandInputs.origin,
      directory: path.dirname(path.dirname(next.commandInputs.manifest)),
      receipt: controls.receipt,
    });
    return {
      entry,
      output,
      coverage,
      inspectionCounts: manifest.counts,
      generation: next.generation,
      pageTimings: page.pageTimings,
    };
  } finally {
    inventory.close();
    await host?.close();
  }
}
