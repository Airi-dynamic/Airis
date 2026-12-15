/** Exact module/platform variants for source-window projects, without pretending other languages are compiled. */
import { canonical } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import { prebuiltClosureReport } from "../acceptance/prebuilt-closure-report.mjs";
import { relativePath, projectRequestKey } from "../symbols-contract.mjs";
import { isTestSource } from "../symbols-scope.mjs";
import { NavigationGraph } from "../symbols-graph.mjs";
import { navigationVariantCoverage } from "../../navigation/navigation-variant-coverage.mjs";
import { goVariantAvailability } from "../go/go-variant-availability.mjs";
import { materializeSnapshot, auditSnapshot } from "../symbols-snapshot.mjs";
import { validateNavigationIndex } from "../reader/symbols-consumer.mjs";
import path from "node:path";
import { resolveProviderVariant } from "./symbols-provider-contexts.mjs";

export function partialGoVariantPlan(configuration, snapshot) {
  if (configuration.providers?.length) throw Error("partial Go variants cannot replace full providers");
  const all = configuration.partialProviders ?? [],
    specialized = all.filter((item) => item.variants !== undefined);
  if (
    !specialized.length ||
    specialized.some((item) => item.backend !== "go" || item.protocol !== "lsp") ||
    all.some((item) => item.backend === "go" && item.variants === undefined)
  )
    throw Error("partial Go contexts require native, explicit variants for every Go provider");
  if (configuration.goContextMode !== "module-platform")
    throw Error("partial Go variants need exact module-platform identity");
  const platforms = Object.keys(specialized[0].variants ?? {}).sort(),
    targets = [],
    modules = new Set();
  if (canonical(platforms) !== canonical(["darwin", "linux"]))
    throw Error("partial Go contexts require Linux and Darwin");
  for (const provider of specialized) {
    const module = provider.module ?? ".";
    if (module !== ".") relativePath(module, "partial Go module");
    if (
      modules.has(module) ||
      canonical(Object.keys(provider.variants ?? {}).sort()) !== canonical(platforms)
    )
      throw Error("duplicate module or inconsistent partial Go platforms");
    modules.add(module);
    const slug = module === "." ? "root" : module.toLowerCase().replace(/[^a-z0-9]+/gu, "-");
    if (!/^[a-z][a-z0-9-]*$/u.test(slug)) throw Error("unsafe partial Go module slug");
    for (const platform of platforms) {
      const choice = provider.variants[platform];
      if (
        !choice ||
        choice.environment?.GOOS !== platform ||
        choice.environment?.GOARCH !== "amd64" ||
        choice.environment?.CGO_ENABLED !== "0" ||
        !choice.scope?.seeds?.length ||
        !choice.options?.readerFeatures?.files?.length ||
        choice.scope.seeds.some((name) => snapshot.files[name]?.role === "generated")
      )
        throw Error("partial Go platform lacks its exact authored scope or compiler environment");
      const providers = all
        .filter((item) => item.backend !== "go" || item === provider)
        .map((item) => {
          return resolveProviderVariant(item, platform);
        });
      targets.push({ name: platform + "-" + slug, module, platform, providers });
    }
  }
  if (new Set(targets.map((item) => item.name)).size !== targets.length)
    throw Error("colliding partial Go variant names");
  const inModule = (name) => [...modules].some((module) => module === "." || name.startsWith(module + "/"));
  const expected = Object.entries(snapshot.files)
    .filter(
      ([name, file]) =>
        inModule(name) && file.language === "go" && file.role !== "dependency" && !isTestSource(name, file),
    )
    .map(([name]) => name)
    .sort();
  if (!expected.length) throw Error("partial Go variants have no frozen module source");
  return { targets: targets.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)), expected };
}

export async function prebuildPartialGoVariants({
  cache,
  id,
  project,
  snapshot,
  implementation,
  started,
  projectionAbi,
  buildVariant,
  verifyClosure,
}) {
  const plan = partialGoVariantPlan(project.configuration, snapshot),
    request = projectRequestKey(id, project);
  const workspace = await materializeSnapshot(snapshot, cache),
    graph = new NavigationGraph(cache);
  const children = {},
    compiled = new Set(),
    failedUnits = [];
  for (const target of plan.targets) {
    const configuration = { ...project.configuration, partialProviders: target.providers };
    const child = await buildVariant({
      project: { ...project, configuration },
      snapshot,
      workspace,
      graph,
      request,
      variant: target.name,
    });
    children[target.name] = child;
    failedUnits.push(...(child.failedUnits ?? []).map((unit) => ({ ...unit, variant: target.name })));
    for (const name of child.variantCompiled) compiled.add(name);
  }
  if (!failedUnits.length && canonical([...compiled].sort()) !== canonical(plan.expected)) {
    const error = Error("partial Go variant union differs from frozen compiled module source");
    error.compilationDifference = {
      project: id,
      snapshot: snapshot.digest,
      missing: plan.expected.filter((name) => !compiled.has(name)),
      extra: [...compiled].filter((name) => !plan.expected.includes(name)),
    };
    throw error;
  }
  await auditSnapshot(snapshot, workspace);
  const coverage = navigationVariantCoverage(
    Object.fromEntries(plan.targets.map((target) => [target.name, children[target.name].coverage])),
    { go: plan.expected.length },
    { degraded: Boolean(failedUnits.length) },
  );
  const ref = await graph.variantIndex(
    Object.fromEntries(plan.targets.map((target) => [target.name, children[target.name].ref])),
    { coverage, availability: goVariantAvailability(children) },
  );
  const resources = await verifyClosure(graph, ref);
  const closureReport = prebuiltClosureReport(resources);
  validateNavigationIndex(await graph.read(ref), { id, request });
  const receipt = {
    version: 1,
    projectionAbi,
    implementation,
    project: id,
    request,
    ...(failedUnits.length ? { failedUnits } : {}),
    index: ref.hash,
    ref,
    snapshot: snapshot.digest,
    replacements: snapshot.replacements,
    coverage,
    compilationScope:
      "only explicitly configured modules/platforms; other historical source remains source-only",
    variants: Object.fromEntries(
      plan.targets.map((target) => [
        target.name,
        {
          index: children[target.name].index,
          compiled: children[target.name].variantCompiled.length,
          module: target.module,
          platform: target.platform,
        },
      ]),
    ),
    readerAudits: plan.targets.flatMap((target) =>
      (children[target.name].readerAudits ?? []).map((item) => ({ variant: target.name, ...item })),
    ),
    omissions: {
      unconfiguredGo: Object.entries(snapshot.files)
        .filter(
          ([name, file]) =>
            file.language === "go" &&
            file.role !== "dependency" &&
            !plan.expected.includes(name) &&
            !isTestSource(name, file),
        )
        .map(([name]) => name)
        .sort(),
      unrelatedLanguages: "not authorized by this native Go module recovery",
    },
    ...(closureReport.closureProof ? { closureProof: closureReport.closureProof } : {}),
    counters: {
      sourceFiles: Object.keys(snapshot.files).length,
      snapshotMaterializations: 1,
      ...closureReport.counters,
      encoded: graph.counters.encoded,
    },
    timings: { totalMs: performance.now() - started },
  };
  if (!failedUnits.length)
    await atomicWrite(path.join(cache, "receipts", request + ".json"), canonical(receipt));
  return receipt;
}
