import path from "node:path";
import { taskLog } from "../../platform/task-progress.mjs";
import { collectionConfig } from "../../scripts/authoring/source/source-collections.mjs";
import { VERSION_STAMP_NAME } from "../../scripts/config-runtime.mjs";
import { loadClientArtifacts } from "../../scripts/page/browser/client-artifacts.mjs";
import { readerCompanions } from "../../scripts/page/browser/reader-companions.mjs";
import { stampPageVersion } from "../../scripts/page/page-version.mjs";
import { clientScripts } from "../../scripts/page/postbuild-page.mjs";
import { semanticConfig } from "../content/content-cache-config.mjs";
import { collectionAlgorithmFields, collectionInputKey } from "../document/title/collection-invalidation.mjs";
import { readPublishedCommand } from "../output/derived-command-publication.mjs";
import { composeOutputManifests, removeOutputManifestContribution } from "../output/output-manifest.mjs";
import { portalProfile } from "../../scripts/portal/portal-profile.mjs";
import { PORTAL_CLIENT_TARGETS, preparePortalResources } from "../portal/portal-publish.mjs";
import { compileReaderStyles } from "../reader/reader-styles.mjs";
import {
  liveReaderStylePattern,
  saveLiveReaderStyle,
  rawReaderCssTag,
  saveSharedResources,
} from "../renderer/assets/shared-resources.mjs";
import { searchFileMirrors } from "../search/index/search-file-mirrors.mjs";
import { canonical, digest, keyOf } from "../storage/content-identity.mjs";
import { acceptedInputDelta } from "../storage/dependencies/accepted-input-delta.mjs";
import { CompilerSession, ContentStore } from "../storage/store.mjs";
import { readImmutableCommandManifest } from "../command/inputs/command-acquisition-record.mjs";
import {
  commandExternalInputs,
  commandExternalInputsValid,
} from "../command/inputs/command-external-inputs.mjs";
import { indexPreparationReusable } from "../index/index-environment.mjs";
import { navigationMonacoAssets, navigationRuntime } from "../symbols/acceptance/symbols-delivery.mjs";
import { readSymbolLock } from "../symbols/symbols-projects.mjs";
import { committedContextCoverageAllowed } from "./inputs/publication-committed-inputs.mjs";

import { browserPublicationBaseUnavailable, bytes, unavailable } from "./browser-page-rebind.mjs";
import { rebindBrowserPages } from "./browser-page-rebind-batch.mjs";

export { browserPublicationBaseUnavailable };

const address = "[a-f0-9]{64}";
const navigationFile = (hash) => `symbol-assets/${hash}.js`;
const replaceableFields = new Set([
  "algorithm.clients",
  "algorithm.config",
  "algorithm.document.page",
  "algorithm.search",
  "algorithm.styleInputs",
]);

function publicationConfig(config, collections) {
  const normalized = semanticConfig(config);
  const portal = normalized.site.portal;
  delete portal.version;
  delete portal.release;
  // Full live collections have their own pinned identities. The fallback
  // repository HEAD only appears on an authored intro, which this path excludes.
  delete portal.identity;
  portal.identities = Object.fromEntries(collections.map((id) => [id, portal.identities?.[id]]));
  return normalized;
}

// These handbooks are outside the ordinary document, example and asset roots.
// Local source declarations and symlinks can still make their bytes an input.
const referenceManual = /^srcs\/reference\/[a-z][a-z0-9-]*\.md$/u;
async function isolatedTextEdits(
  changes,
  { frozen, snapshot, previous, collections, config, standardLayout },
  documentOwners,
) {
  const root = frozen.inventory.root;
  if (!standardLayout || !Object.hasOwn(previous.inputs ?? {}, path.join(root, "README.md"))) return false;
  const files = changes.map(({ path: name }) => path.join(root, name));
  if (
    changes.some(
      ({ event, before, after }) =>
        event !== "change" ||
        !before ||
        !after ||
        before[0] === "link" ||
        after[0] === "link" ||
        before[1] !== after[1],
    ) ||
    files.some(
      (file) =>
        (!documentOwners && Object.hasOwn(previous.inputs, file)) ||
        Object.hasOwn(snapshot.records, file) ||
        snapshot.dependencies.files.has(file),
    )
  )
    return false;
  const containsEdit = (dir) => files.some((file) => file === dir || file.startsWith(dir + path.sep));
  if (
    frozen.inventory.manifest.files.some(
      (entry) =>
        entry.link !== undefined && containsEdit(path.resolve(root, path.dirname(entry.name), entry.link)),
    )
  )
    return false;
  // Git sources (including the self-explaining collection) read pinned Git
  // objects. Local sources and their dependencies can instead read this checkout.
  const localSourceUsesEdit = (sources) =>
    sources?.some(
      (source) =>
        (source.kind === "local" && containsEdit(path.resolve(root, source.path))) ||
        localSourceUsesEdit(source.dependencies),
    );
  const docs = path.join(root, config.site.srcRoot);
  for (const id of collections) {
    const owner = collectionConfig(docs, id);
    if (
      localSourceUsesEdit(owner.projectSources) ||
      (owner.exampleRoot && containsEdit(path.resolve(root, owner.exampleRoot)))
    )
      return false;
  }
  const lock = await readSymbolLock(root, { hostRuntime: false, snapshot });
  return !Object.values(lock.projects).some(
    (project) => project.kind === "local" && containsEdit(path.resolve(root, project.root)),
  );
}

export async function browserPublicationPlan({
  local = false,
  previous,
  frozen,
  snapshot,
  standardLayout,
  root,
  output,
  collections,
  partial,
  config,
  keys,
  env,
  preContextCompatibility,
}) {
  const skip = (reason, details) => {
    taskLog(`[compiler] browser-only skipped ${JSON.stringify({ reason, ...details })}`);
    return null;
  };
  const input = previous?.commandInputs;
  if (!input) return skip("missing-command-baseline");
  if (!frozen.inventory || !env.AIRI_COMMAND_BUILD_REQUEST_KEY) return skip("missing-frozen-request");
  if (config.site.portal.intro || previous.documentScope || previous.root.introInput)
    return skip("intro-or-document-scope");
  if (!committedContextCoverageAllowed(previous, { preview: preContextCompatibility }))
    return skip("context-coverage");
  if (!partial && Object.keys(previous.collections).length !== collections.length)
    return skip("collection-count-changed");
  for (const id of collections) {
    const owner = previous.collections[id];
    if (owner?.mapDelivery !== "live" || !owner.inputFields || !config.site.portal.identities?.[id])
      return skip("incompatible-collection-baseline", { collection: id });
  }
  if (
    canonical(publicationConfig(previous.publication.config, collections)) !==
    canonical(publicationConfig(config, collections))
  )
    return skip("publication-config-changed");

  let delta = frozen.delta;
  if (!delta) {
    try {
      const baseline = readImmutableCommandManifest(input.manifest, { root, identity: input.snapshot });
      delta = acceptedInputDelta(baseline, frozen.inventory.manifest);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "INVALID_ACQUISITION_PROOF"].includes(error.code)) throw error;
      return skip("unavailable-input-manifest", { code: error.code });
    }
  }
  // A local version tick retains the exact page, search, index and collection
  // release bytes. Only the portal and root controls consume the new stamp.
  const versionOnly = local && delta.changes.length === 1 && delta.changes[0].path === VERSION_STAMP_NAME;
  const kinds = new Set();
  const references = [];
  const documents = [];
  const documentOwners = new Set();
  for (const change of delta.changes) {
    if (change.path === VERSION_STAMP_NAME) continue;
    if (local && change.path.startsWith("docs/") && change.path.endsWith(".md")) {
      // Only edits to previously admitted documents are local to one owner.
      // Additions, moves and removals can change the collection catalog.
      const id = path.posix.dirname(change.path).slice("docs/".length);
      const page = path.posix.basename(change.path, ".md");
      if (
        !collections.includes(id) ||
        !change.before ||
        previous.collections[id].docs?.[page]?.sourceHash !== change.before[0]
      )
        return null;
      documents.push(change);
      documentOwners.add(id);
      continue;
    }
    if (!local && referenceManual.test(change.path)) {
      references.push(change);
      continue;
    }
    // Browser roots are derived from their real input closures. A file used
    // by a document, search or server renderer still requires the ordinary path.
    const file = path.join(frozen.inventory.root, change.path);
    if (
      !change.path.startsWith("srcs/src/") ||
      keys.browserInputs.blocked.has(file) ||
      change.after?.[0] === "link" ||
      change.before?.[0] === "link"
    )
      return skip("input-outside-browser-path", { path: change.path, event: change.event });
    const owners = Object.entries(keys.browserInputs).filter(
      ([kind, files]) => kind !== "blocked" && files.has(file),
    );
    if (!owners.length) return skip("unowned-browser-input", { path: change.path, event: change.event });
    for (const [kind] of owners) kinds.add(kind);
  }
  if (documents.length && (kinds.size || documentOwners.size === collections.length)) return null;
  const text = documents.length ? documents : references;
  if (
    text.length &&
    !(await isolatedTextEdits(
      text,
      {
        frozen,
        snapshot,
        previous,
        collections,
        config,
        standardLayout,
      },
      documents.length ? documentOwners : null,
    ))
  )
    return skip("text-edits-have-other-consumers", { count: text.length });
  if (!delta.changes.length) return null;

  const algorithms = collectionAlgorithmFields(keys.collectionInputs);
  // Shared sheets can also enter the terminal and its embedded editor.
  // Handle those consumers independently of reader page bindings.
  const rebuildPortal = kinds.delete("portal");
  if (rebuildPortal && !keys.portal) return skip("portal-not-selected");
  const liveStyleOnly =
    kinds.size === 1 &&
    kinds.has("styles") &&
    collections.every((id) =>
      liveReaderStylePattern.test(previous.collections[id].browserBindings?.files.css),
    );
  if (
    !liveStyleOnly &&
    (kinds.has("styles") || kinds.has("reader")) &&
    collections.some((id) => liveReaderStylePattern.test(previous.collections[id].browserBindings?.files.css))
  )
    return skip("live-style-binding-change", { kinds: [...kinds] });
  for (const id of collections) {
    const changed = Object.keys(algorithms).find(
      (name) =>
        (versionOnly || documents.length || !replaceableFields.has(name)) &&
        previous.collections[id].inputFields[name] !== algorithms[name],
    );
    if (changed) return skip("non-browser-algorithm-changed", { collection: id, field: changed });
  }

  // Bind the already admitted source, search and document products to the
  // private command receipt. A public output edited by hand cannot admit reuse.
  let receipt;
  try {
    ({ receipt } = await readPublishedCommand({ root, output, state: previous }));
  } catch (error) {
    if (error.code && !["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
    return skip("unavailable-publication-receipt", { code: error.code });
  }
  if (receipt.qualityPending) return skip("publication-quality-pending");
  if (receipt.requestKey !== env.AIRI_COMMAND_BUILD_REQUEST_KEY) return skip("publication-request-changed");
  if (local) {
    if (!(await indexPreparationReusable(receipt.indexPreparation))) return skip("index-retry-due");
    if (
      !env.AIRI_COMMAND_INPUT_ROOT ||
      !env.AIRI_COMMAND_CACHE_RELATIVE ||
      !commandExternalInputsValid(commandExternalInputs(previous.inputs, frozen.inventory.manifest, env))
    )
      return skip("external-input-changed");
  }
  if (documents.length) return { documentOwners };
  return { kinds, algorithms, collections, liveStyleOnly, versionOnly, rebuildPortal };
}

function replaceContribution(outputs, removed, updates) {
  return composeOutputManifests(
    removeOutputManifestContribution(
      outputs,
      Object.fromEntries([...removed].map((file) => [file, outputs[file]])),
    ),
    Object.freeze(updates),
  );
}

async function prepareNavigation(store, cache, runtime) {
  const source = new ContentStore(cache);
  const assets = await navigationMonacoAssets(cache);
  const next = await navigationRuntime(cache, { monacoAssets: assets });
  const priorScript = (await bytes(store, runtime, "源码阅读脚本")).toString("utf8");
  const monaco = new RegExp(`monaco-blob-(${address})`, "u").exec(priorScript)?.[1];
  if (!monaco) throw unavailable("缺少已提交的 Monaco 脚本身份");
  const outputs = {};
  for (const hash of new Set([next, assets.hash])) {
    if ((await store.put(await bytes(source, hash, navigationFile(hash)))) !== hash)
      throw Error("前端发布脚本与其摘要不符");
    outputs[navigationFile(hash)] = hash;
  }
  return {
    previous: runtime,
    previousMonaco: monaco,
    runtime: next,
    styles: assets.styles?.hash ?? null,
    outputs,
  };
}

async function rebindCollection({
  store,
  id,
  owner,
  reader,
  navigation,
  config,
  algorithms,
  searchKey,
  signal,
  stylesheets,
}) {
  const delta = {};
  const removed = new Set();
  const before = owner.browserBindings;
  // The immutable recovery descriptor names a shared font manifest. A change
  // to that closure uses the full producer, which updates the font ownership.
  if (reader?.includesStyles && (!before || before.files.fonts !== reader.fonts))
    throw unavailable("阅读器字体清单已变化 " + id);
  const after = before && {
    ...before,
    files: { ...before.files, ...reader?.files },
    navigation: navigation?.runtime ?? before.navigation,
    navigationStyles: navigation ? navigation.styles : before.navigationStyles,
  };
  const changes = await rebindBrowserPages(
    Object.entries(owner.docs),
    { store, collection: id, reader, navigation, stylesheets, before, after },
    signal,
  );
  const docs = {},
    versions = new Map();
  for (const [name, result] of changes) {
    const before = owner.docs[name];
    for (const file of result.retired) removed.add(file);
    if (!result.outputs) {
      docs[name] = before.key === result.key ? before : { ...before, key: result.key };
      continue;
    }
    const after = (docs[name] = {
      ...before,
      key: result.key,
      outputs: replaceContribution(
        before.outputs,
        new Set([...result.removed, ...Object.keys(result.outputs)]),
        result.outputs,
      ),
      search: { ...before.search, version: result.version },
    });
    for (const file of Object.keys(before.outputs))
      if (!Object.hasOwn(after.outputs, file)) removed.add(file);
    for (const [file, hash] of Object.entries(after.outputs))
      if (before.outputs[file] !== hash) {
        removed.add(file);
        delta[file] = hash;
      }
    if (!before.search?.version) throw unavailable("缺少已提交的搜索文档版本 " + name);
    versions.set(name, [before.search.version, after.search.version]);
  }

  const { indexFile, releaseFile, portal } = config.site;
  const index = `${id}/${indexFile}`;
  const search = JSON.parse(await bytes(store, owner.outputs[index], index));
  if (search.v !== 8 || search.collection !== id || !search.versions)
    throw unavailable("搜索索引需要按当前格式构建 " + id);
  for (const [name, [before, after]] of versions) {
    if (search.versions[name] !== before) throw unavailable("搜索文档版本不匹配 " + name);
    search.versions[name] = after;
  }
  if (versions.size) {
    delete search.version;
    search.version = digest(JSON.stringify(search));
    delta[index] = await store.put(JSON.stringify(search));
    const mirrors = await searchFileMirrors({ [indexFile]: delta[index] }, indexFile, store.root, signal);
    for (const [file, hash] of Object.entries(mirrors)) delta[`${id}/${file}`] = hash;
  }

  let symbolRootOutputs = owner.symbolRootOutputs;
  if (navigation && navigation.runtime !== navigation.previous) {
    const oldFiles = [navigationFile(navigation.previous), navigationFile(navigation.previousMonaco)];
    oldFiles.forEach((file) => removed.add(file));
    const replaceRuntimeOutputs = (outputs) =>
      replaceContribution(outputs, new Set(oldFiles), navigation.outputs);
    symbolRootOutputs = replaceRuntimeOutputs(symbolRootOutputs ?? {});
    Object.assign(delta, navigation.outputs);
    const file = `${id}/symbol-resources.json`;
    if (owner.outputs[file]) {
      const symbolResources = JSON.parse(await bytes(store, owner.outputs[file], file));
      if (symbolResources.runtime !== navigation.previous)
        throw unavailable("源码资源入口与集合回执不一致 " + id);
      symbolResources.runtime = navigation.runtime;
      symbolResources.resources = [
        ...new Set([
          ...symbolResources.resources.filter((name) => !oldFiles.includes(name)),
          ...Object.keys(navigation.outputs),
        ]),
      ].sort();
      delta[file] = await store.put(canonical(symbolResources));
    }
  }

  const nextShared = reader
    ? replaceContribution(owner.sharedOutputs, removed, reader.outputs)
    : owner.sharedOutputs;
  Object.assign(delta, reader?.outputs);
  const versionFile = `${id}/${releaseFile}`;
  const withoutVersion = replaceContribution(
    owner.outputs,
    new Set([...removed, ...Object.keys(delta), versionFile]),
    delta,
  );
  const published = {
    version: portal.version,
    release: portal.release,
    contentDigest: keyOf(
      "browser-publication-collection/1",
      id,
      owner.input,
      Object.entries(delta).sort(),
      [...removed].sort(),
    ),
  };
  const outputs = composeOutputManifests(withoutVersion, {
    [versionFile]: await store.put(JSON.stringify(published) + "\n"),
  });
  const inputFields = { ...owner.inputFields, ...algorithms };
  const { publicationKey: _publicationKey, ...semantic } = owner;
  return {
    owner: {
      ...semantic,
      docs,
      outputs,
      inputFields,
      input: collectionInputKey(inputFields),
      sharedOutputs: nextShared,
      searchAlgorithmKey: searchKey,
      ...(after ? { browserBindings: after } : {}),
      symbolRootOutputs,
      symbolRuntime: navigation?.runtime ?? owner.symbolRuntime,
    },
    searchVersion: search.version,
    rebound: versions.size,
  };
}

async function rebindPortal(store, owner, config, rebuild) {
  const { output, version } = config.site.portal;
  const html = (await bytes(store, owner[output], output)).toString("utf8");
  const manifestTag = /(<script id="portal-manifest" type="application\/json">)([^<]+)(<\/script>)/u;
  const versionTag = /(<span class="ansi-pink" id="portal-version">)([^<]+)(<\/span>)/u;
  if (!manifestTag.test(html) || !versionTag.test(html) || !/^\d[0-9A-Za-z.-]*$/u.test(version))
    throw unavailable("缺少可更新的门户版本标记");
  if (rebuild) {
    // The admitted manifest owns the same systems and chapter tree as the
    // last full render. Rebuild every portal client through its ordinary
    // cache, including optional clients which may also import a reader CSS.
    const resources = html.match(
      /<script type="application\/json" id="portal-optional-assets">([^<]+)<\/script>/u,
    );
    if (!resources) throw unavailable("缺少已发布的门户资源");
    const manifest = JSON.parse(html.match(manifestTag)[2]);
    const previous = JSON.parse(resources[1]);
    if (manifest.schema !== 1 || !Array.isArray(manifest.systems) || previous.v !== 1)
      throw unavailable("门户清单需要重新生成");
    const { site, snapshot, prepareRenderer } = rebuild;
    const artifacts = await loadClientArtifacts(undefined, { targets: PORTAL_CLIENT_TARGETS, snapshot });
    const { css, js, optional, outputs } = await preparePortalResources({ site, store, artifacts });
    if (portalProfile.catalog) {
      const hash = owner[previous.tree];
      if (!hash || previous.tree !== `_assets/${hash}.js`) throw unavailable("门户目录资源与回执不匹配");
      optional.tree = previous.tree;
      outputs[previous.tree] = hash;
    }
    const { renderPortal } = await prepareRenderer();
    outputs[output] = await store.put(
      renderPortal({
        systems: manifest.systems,
        intro: manifest.intro,
        css,
        js,
        optional,
        version,
      }),
    );
    return outputs;
  }
  const updated = html
    .replace(
      manifestTag,
      (_, prefix, body, suffix) =>
        prefix + JSON.stringify({ ...JSON.parse(body), version }).replace(/</gu, "\\u003c") + suffix,
    )
    .replace(versionTag, (_, prefix, _old, suffix) => prefix + version + suffix);
  return { ...owner, [output]: await store.put(stampPageVersion(updated)) };
}

export async function prepareBrowserPublication({
  plan,
  site,
  prepareRenderer,
  store,
  symbolCache,
  snapshot,
  previous,
  config,
  keys,
  signal,
}) {
  const portalResources = () =>
    rebindPortal(
      store,
      previous.root.producerOutputs.portal,
      config,
      plan.rebuildPortal ? { site, snapshot, prepareRenderer } : null,
    );
  if (plan.versionOnly || plan.liveStyleOnly || (plan.rebuildPortal && !plan.kinds.size)) {
    const collections = { ...previous.collections };
    let readerStyles;
    if (plan.liveStyleOnly) {
      const styles = await compileReaderStyles(
        new CompilerSession(store.root),
        snapshot,
        keys.styleInputs,
        keys.styles,
      );
      const { files } = await saveSharedResources(store, { fontOutputs: styles.fontOutputs }, []);
      readerStyles = {};
      for (const id of plan.collections) {
        const owner = collections[id];
        if (owner.browserBindings.files.fonts !== files.fonts)
          throw unavailable("阅读器字体清单已变化 " + id);
        const binding = owner.browserBindings.files.css;
        if (!Object.hasOwn(readerStyles, binding))
          Object.assign(readerStyles, await saveLiveReaderStyle(store, binding, styles.css));
        const inputFields = { ...owner.inputFields, ...plan.algorithms };
        collections[id] = { ...owner, inputFields, input: collectionInputKey(inputFields) };
      }
    }
    const { indexFile, releaseFile, portal } = config.site;
    const publication = { ...previous.publication, config };
    return {
      collections,
      publication,
      readerStyles,
      portalOutputs: await portalResources(),
      metadata: {
        [indexFile]: previous.root.outputs[indexFile],
        [indexFile + ".js"]: previous.root.outputs[indexFile + ".js"],
        [releaseFile]: await store.put(
          JSON.stringify({ version: portal.version, release: portal.release }) + "\n",
        ),
        ".publication.json": await store.put(canonical(publication)),
      },
      rebound: 0,
    };
  }
  let reader;
  if (plan.kinds.has("reader") || plan.kinds.has("styles")) {
    const assets = {},
      names = [];
    if (plan.kinds.has("reader")) {
      const scripts = clientScripts(
        await loadClientArtifacts(undefined, {
          targets: ["appJS", "diagramJS", ...Object.keys(readerCompanions)],
          snapshot,
        }),
      );
      Object.assign(assets, {
        clientJS: scripts.app,
        diagramJS: scripts.diagram,
        ...scripts.companions,
      });
      names.push("clientJS", "diagramJS", ...Object.keys(readerCompanions));
    }
    let styles;
    if (plan.kinds.has("styles")) {
      styles = await compileReaderStyles(
        new CompilerSession(store.root),
        snapshot,
        keys.styleInputs,
        keys.styles,
      );
      Object.assign(assets, { css: styles.css, fontOutputs: styles.fontOutputs });
      names.push("css");
    }
    reader = await saveSharedResources(store, assets, names);
    if (styles) {
      await styles.ensureOutputs(reader.outputs, { signal });
      reader.liveCss = rawReaderCssTag(styles.css + "\n");
      reader.includesStyles = true;
      reader.fonts = reader.files.fonts;
    }
    // Static CSS edits do not change the managed font inventory.
    delete reader.files.fonts;
  }
  const navigation = new Map();
  if (plan.kinds.has("navigation"))
    for (const id of plan.collections) {
      const { symbolRuntime } = previous.collections[id];
      if (symbolRuntime && !navigation.has(symbolRuntime))
        navigation.set(symbolRuntime, await prepareNavigation(store, symbolCache, symbolRuntime));
    }

  const collections = { ...previous.collections };
  const stylesheets = new Map();
  const { indexFile, releaseFile, portal } = config.site;
  const catalog = JSON.parse(await bytes(store, previous.root.outputs[indexFile], indexFile));
  if (catalog.v !== 5 || catalog.collection !== "site" || !Array.isArray(catalog.collections))
    throw unavailable("缺少已提交的全站搜索集合目录");
  const catalogVersions = new Map();
  let rebound = 0;
  for (const id of plan.collections) {
    const owner = previous.collections[id];
    const result = await rebindCollection({
      store,
      id,
      owner,
      reader,
      navigation: navigation.get(owner.symbolRuntime),
      config,
      algorithms: plan.algorithms,
      searchKey: keys.search,
      signal,
      stylesheets,
    });
    collections[id] = result.owner;
    rebound += result.rebound;
    if (owner.includeInSite) catalogVersions.set(id, result.searchVersion);
  }
  for (const row of catalog.collections) {
    if (!catalogVersions.has(row.name)) continue;
    row.version = catalogVersions.get(row.name);
    catalogVersions.delete(row.name);
  }
  if (catalogVersions.size) throw unavailable("全站搜索目录缺少已发布的集合");
  const publication = { ...previous.publication, config };
  const portalOutputs = await portalResources();
  const indexHash = await store.put(JSON.stringify(catalog));
  const metadata = {
    [indexFile]: indexHash,
    ...(await searchFileMirrors({ [indexFile]: indexHash }, indexFile, store.root, signal)),
    [releaseFile]: await store.put(
      JSON.stringify({ version: portal.version, release: portal.release }) + "\n",
    ),
    ".publication.json": await store.put(canonical(publication)),
  };
  return { collections, portalOutputs, publication, metadata, rebound };
}
