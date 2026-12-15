/** Add one native platform/module without recollecting unrelated providers.
 * The base is an explicit immutable root or an independently cached project;
 * every alternate owns a separate Go compilation context and navigation DAG. */
import path from "node:path";
import { prebuiltClosureReport } from "../acceptance/prebuilt-closure-report.mjs";
import { readFile } from "node:fs/promises";
import { canonical, keyOf, digest } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import { relativePath, hash, projectRequestKey } from "../symbols-contract.mjs";
import { resolveProviderVariant, providerVariantName } from "../providers/symbols-provider-contexts.mjs";
import { NavigationGraph } from "../symbols-graph.mjs";
import { validateNavigationIndex } from "../reader/symbols-consumer.mjs";
import { verifySemanticEvidence } from "../symbols-validation.mjs";
import { isTestSource } from "../symbols-scope.mjs";
import { validateGoProjectBuildFiles } from "./go-project-build-files.mjs";

export function independentGoContextPlan(configuration, snapshot) {
  if (
    configuration.goContextMode !== "independent-module-platform" ||
    !["linux", "darwin"].includes(configuration.goDefaultPlatform) ||
    configuration.providers?.length
  )
    throw Error("independent Go contexts require an explicit default platform and partial providers");
  const all = configuration.partialProviders;
  if (!Array.isArray(all) || !all.some((provider) => provider.variants))
    throw Error("independent Go contexts require at least one specialized module");
  const modules = new Set(),
    alternatives = [];
  const validate = (provider, platform) => {
    if (
      provider.backend !== "go" ||
      provider.protocol !== "lsp" ||
      provider.environment?.GOOS !== platform ||
      provider.environment?.GOARCH !== "amd64" ||
      provider.environment?.CGO_ENABLED !== "0"
    )
      throw Error("independent Go provider lacks an exact compiler environment");
    const module = provider.module ?? ".";
    if (module !== ".") relativePath(module, "independent Go module");
    const seeds = provider.scope?.seeds,
      readers = provider.options?.readerFeatures?.files;
    if (
      !Array.isArray(seeds) ||
      !seeds.length ||
      new Set(seeds).size !== seeds.length ||
      !Array.isArray(readers) ||
      !readers.length ||
      new Set(readers).size !== readers.length ||
      readers.some((name) => !seeds.includes(name))
    )
      throw Error("independent Go context lacks an exact authored semantic domain");
    for (const name of seeds) {
      relativePath(name, "independent Go seed");
      const file = snapshot.files[name];
      if (
        !file ||
        file.role !== "project" ||
        file.language !== "go" ||
        isTestSource(name, file) ||
        (module !== "." && !name.startsWith(module + "/"))
      )
        throw Error("independent Go seed is outside its frozen authored module: " + name);
    }
    return provider;
  };
  const baseProviders = all.map((provider) => {
    if (provider.backend !== "go") {
      if (provider.variants) throw Error("independent variants are restricted to native Go modules");
      return provider;
    }
    const module = provider.module ?? ".";
    if (modules.has(module)) throw Error("duplicate independent Go module");
    modules.add(module);
    if (!provider.variants) return validate(provider, configuration.goDefaultPlatform);
    if (canonical(Object.keys(provider.variants).sort()) !== canonical(["darwin", "linux"]))
      throw Error("independent Go contexts require explicit Linux and Darwin choices");
    for (const platform of Object.keys(provider.variants).sort()) {
      const effective = validate(resolveProviderVariant(provider, platform), platform);
      if (platform !== configuration.goDefaultPlatform)
        alternatives.push({
          name: providerVariantName(configuration, effective, platform),
          module,
          platform,
          provider: effective,
        });
    }
    return validate(
      resolveProviderVariant(provider, configuration.goDefaultPlatform),
      configuration.goDefaultPlatform,
    );
  });
  if (new Set(alternatives.map((target) => target.name)).size !== alternatives.length)
    throw Error("colliding independent Go context names");
  const { goContextMode, goDefaultPlatform, goContextBase, ...base } = configuration;
  if (goContextBase !== undefined) {
    if (canonical(Object.keys(goContextBase)) !== canonical(["index"]))
      throw Error("independent base must name exactly one immutable root");
    hash(goContextBase.index, "independent base index");
  }
  const targets = [
    {
      name: "base",
      platform: goDefaultPlatform,
      configuration: { ...base, partialProviders: baseProviders },
      ...(goContextBase ? { index: goContextBase.index } : {}),
    },
  ];
  for (const target of alternatives.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    const { clangd, ...partial } = base;
    targets.push({
      ...target,
      configuration: {
        ...partial,
        sourceFiles: [...target.provider.scope.seeds].sort(),
        partialProviders: [target.provider],
      },
    });
  }
  return {
    targets,
    boundary:
      "Each alternate contains only its explicitly selected Go module/platform; other providers are retained once in the base root.",
  };
}

/** Read compiler-selected project files from authenticated native evidence,
 * never from filenames, complete source delivery or SDK target membership. */
export async function independentProjectCompilations(configuration, snapshot, root = process.cwd()) {
  const proofs = [];
  for (const provider of configuration.partialProviders ?? []) {
    if (provider.backend !== "go" || provider.protocol !== "lsp") continue;
    const asset = provider.server?.sourceAsset;
    if (!asset) continue; // Legacy roots retain their narrower native capture evidence.
    relativePath(asset.path, "native source inventory");
    hash(asset.sha256, "native source inventory");
    const bytes = await readFile(path.join(root, asset.path));
    if (digest(bytes) !== asset.sha256) throw Error("independent native source inventory changed");
    const manifest = JSON.parse(bytes),
      proof = manifest.context?.projectBuildFiles;
    if (
      !proof ||
      manifest.binarySha256 !== provider.server.sha256 ||
      manifest.version !== provider.server.version ||
      manifest.context?.module !== provider.module ||
      manifest.context?.platform !== provider.environment?.GOOS
    )
      throw Error("independent native compilation manifest disagrees with provider");
    validateGoProjectBuildFiles(proof, snapshot, provider);
    proofs.push({ provider, proof, sourceAsset: asset });
  }
  return proofs;
}

export async function compiledGoContextAvailability(graph, children, snapshot) {
  const availability = Object.create(null);
  for (const [name, child] of Object.entries(children)) {
    const value = await graph.read(child.ref),
      compiled = new Set();
    for (const evidence of value.validation?.evidence ?? []) {
      if (!evidence.backend.startsWith("go-lsp/")) continue;
      const bytes = await graph.store.get(evidence.report);
      if (!bytes) throw Error("independent Go compiled evidence is missing");
      const report = JSON.parse(bytes);
      if (
        report.request !== value.request ||
        report.snapshot !== snapshot.digest ||
        report.buildContext !== evidence.buildContext ||
        report.output?.backend !== evidence.backend ||
        report.failures?.length !== 0 ||
        !Array.isArray(report.output?.compiled)
      )
        throw Error("independent Go compiled evidence has a different identity");
      for (const file of report.output.compiled) {
        const frozen = snapshot.files[file];
        if (!frozen || frozen.language !== "go" || frozen.role === "dependency" || isTestSource(file, frozen))
          throw Error("independent Go compilation named a non-project source: " + file);
        const ref = await graph.lookup(value.files, file);
        if (!ref || (await graph.read(ref)).hash !== frozen.hash)
          throw Error("independent Go compiled source differs from delivered bytes: " + file);
        compiled.add(file);
      }
    }
    for (const seed of child.seeds ?? [])
      if (!compiled.has(seed)) throw Error("independent Go semantic seed was not compiled: " + seed);
    // Native position collection is intentionally narrower than package
    // compilation. Its valid source-only navigation targets must still open in
    // their original context; admitting only collected positions would force
    // them into another platform or reject the jump entirely.
    for (const { provider, proof } of child.projectCompilations ?? []) {
      for (const file of validateGoProjectBuildFiles(proof, snapshot, provider)) {
        const ref = await graph.lookup(value.files, file);
        if (!ref || (await graph.read(ref)).hash !== snapshot.files[file].hash)
          throw Error("native compiled source target is not fully delivered: " + file);
        compiled.add(file);
      }
    }
    for (const file of [...compiled].sort()) (availability[file] ??= []).push(name);
    child.compiled = [...compiled].sort();
  }
  return availability;
}

export async function prebuildIndependentGoContexts({
  cache,
  id,
  project,
  snapshot,
  implementation,
  started,
  projectionAbi,
  buildContext,
  verifyClosure,
}) {
  const plan = independentGoContextPlan(project.configuration, snapshot);
  const graph = new NavigationGraph(cache),
    request = projectRequestKey(id, project);
  const children = {},
    requests = {},
    readerAudits = [];
  for (const target of plan.targets) {
    const childProject = { ...project, configuration: target.configuration };
    delete childProject.index;
    const childRequest = projectRequestKey(id, childProject);
    let child;
    if (target.index) {
      const pinned = await graph.root(target.index);
      validateNavigationIndex(pinned.value, { id, request: childRequest });
      if (
        pinned.value.variants ||
        pinned.value.snapshot !== snapshot.digest ||
        pinned.value.inventory !== keyOf(snapshot.files)
      )
        throw Error("independent base root does not match its exact source and provider configuration");
      await verifySemanticEvidence(cache, pinned.value);
      await verifyClosure(graph, pinned.ref);
      // Optional exact sidecars, never a latest-cache fallback or root selection.
      const receipt = await readFile(path.join(cache, "receipts", childRequest + ".json"), "utf8")
        .then(JSON.parse)
        .catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
      child = {
        ref: pinned.ref,
        index: pinned.ref.hash,
        request: childRequest,
        coverage: pinned.value.coverage,
        reusedPinnedRoot: true,
        readerAudits: receipt?.index === target.index ? (receipt.readerAudits ?? []) : [],
      };
    } else child = await buildContext({ project: childProject, snapshot, request: childRequest });
    if (child.failedUnits?.length)
      throw Error("independent context collection has failed units: " + target.name);
    const value = await graph.read(child.ref);
    validateNavigationIndex(value, { id, request: childRequest });
    if (value.snapshot !== snapshot.digest || value.inventory !== keyOf(snapshot.files) || value.variants)
      throw Error("independent context source identity changed");
    await verifySemanticEvidence(cache, value);
    requests[target.name] = childRequest;
    children[target.name] = {
      ...child,
      seeds: target.provider?.scope.seeds ?? [],
      projectCompilations: await independentProjectCompilations(target.configuration, snapshot),
    };
    readerAudits.push(...(child.readerAudits ?? []).map((audit) => ({ variant: target.name, ...audit })));
  }
  const availability = await compiledGoContextAvailability(graph, children, snapshot);
  const ref = await graph.variantIndex(
    Object.fromEntries(Object.entries(children).map(([name, child]) => [name, child.ref])),
    { availability, independent: { request, requests } },
  );
  const value = await graph.read(ref);
  validateNavigationIndex(value, { id, request });
  await verifySemanticEvidence(cache, value);
  const resources = await verifyClosure(graph, ref);
  const closureReport = prebuiltClosureReport(resources);
  const receipt = {
    version: 1,
    projectionAbi,
    implementation,
    project: id,
    request,
    index: ref.hash,
    ref,
    snapshot: snapshot.digest,
    replacements: snapshot.replacements,
    coverage: value.coverage,
    contextContract: value.contextContract,
    variants: Object.fromEntries(
      Object.entries(children).map(([name, child]) => [
        name,
        {
          index: child.index,
          request: child.request,
          compiled: child.compiled.length,
          reusedPinnedRoot: Boolean(child.reusedPinnedRoot),
        },
      ]),
    ),
    readerAudits,
    compilationScope: plan.boundary,
    ...(closureReport.closureProof ? { closureProof: closureReport.closureProof } : {}),
    counters: {
      ...closureReport.counters,
      encoded: graph.counters.encoded,
      reusedBaseRoots: children.base.reusedPinnedRoot ? 1 : 0,
    },
    timings: { totalMs: performance.now() - started },
  };
  await atomicWrite(path.join(cache, "receipts", request + ".json"), canonical(receipt));
  return receipt;
}
