import { documentDirectory } from "../../../scripts/project-location.mjs";
/** A Web navigation projection over declared source scopes and authored sections. */
import { taskDiagnostic } from "../../../platform/task-progress.mjs";
import { catalogDocuments } from "../../../scripts/page/document-catalog.mjs";
import { CompilerSession } from "../../storage/storage-access.mjs";
import fs from "node:fs";
import path from "node:path";
import { globRegex } from "../../../platform/relative-glob.mjs";
import { expandSources, sourceIncludePattern } from "../../../scripts/authoring/source/source-scope.mjs";
import { createCoverageSourceView } from "../../../scripts/authoring/coverage/coverage-source-view.mjs";
import { sourceMetadataPath } from "../../source/metadata/source-metadata.mjs";
import { captureNavigationOutline } from "./reader-navigation-outline-capture.mjs";
import { resolveSymbolSource } from "../../source/bindings/source-bindings.mjs";
import { collectionIndexesProject, documentUsesSymbols } from "../../symbols/symbols-contract.mjs";
import { sourceFileKey } from "../../../src/shared/navigation/reader-navigation.mjs";
import { ioConcurrency, mapPool } from "../../execution/execution-access.mjs";
import { navigationLookupGraph } from "../navigation-lookup-graph.mjs";

const slash = (value) => value.split(path.sep).join("/");
const matches = (patterns, value) => patterns.some((pattern) => globRegex(pattern).test(value));
const real = (file) => (fs.existsSync(file) ? fs.realpathSync(file) : path.resolve(file));

/** Aliases may share frozen bytes but not delivery roots or compilation
 * contexts. An unrelated alias's object insertion order is not a binding. */
export function selectNavigationProject(candidates, binding, source) {
  if (candidates.length < 2) return candidates[0];
  let exact;
  try {
    exact = resolveSymbolSource(binding, source, "L1").project;
  } catch {}
  const selected = candidates.find((project) => project.id === exact);
  if (selected) return selected;
  const bound = new Set([binding?.project, ...(binding?.sources ?? []).map((item) => item.project)]);
  const matches = candidates.filter((project) => bound.has(project.id));
  if (matches.length === 1) return matches[0];
  throw Error(
    `navigation: ambiguous frozen project binding for ${source}: ${candidates.map((project) => project.id).join(", ")}`,
  );
}

export function documentSourceScopes(config, name) {
  const explicit = (config.navigation?.documents ?? []).filter((rule) => matches(rule.match, name));
  if (explicit.length > 1) throw Error(`navigation: overlapping document rules for ${name}`);
  return explicit.length
    ? explicit[0].sourceScopes.map((scope) => {
        if (!scope.coverageTarget) return scope;
        const target = config.targets.find((row) => row.id === scope.coverageTarget);
        if (!target) throw Error(`navigation: unknown coverage target ${scope.coverageTarget}`);
        return { ...target, coverageTarget: target.id };
      })
    : config.targets
        .filter((target) => matches(target.documents, name))
        .map((target) => ({ ...target, coverageTarget: target.id }));
}

/** Build all file projections once. A foreign file declaration cuts off its
 * descendants, while an owned ancestor suppresses a second explanation root. */
export function explanationRootsByFile(sections) {
  const byId = new Map(sections.map((row, index) => [row.id, { row, index }]));
  const children = new Map(),
    owners = new Map();
  for (const row of sections) {
    const siblings = children.get(row.parent) ?? [];
    siblings.push(row);
    children.set(row.parent, siblings);
    for (const file of new Set(row.files ?? [])) {
      const rows = owners.get(file) ?? [];
      rows.push(row);
      owners.set(file, rows);
    }
  }
  const result = new Map();
  for (const [file, rows] of owners) {
    const owned = new Set(rows.map((row) => row.id));
    const roots = rows.filter((row) => {
      for (let parent = byId.get(row.parent)?.row; parent; parent = byId.get(parent.parent)?.row)
        if (owned.has(parent.id)) return false;
      return true;
    });
    result.set(
      file,
      roots.map((root) => {
        const included = [root],
          pending = [...(children.get(root.id) ?? [])];
        while (pending.length) {
          const row = pending.pop();
          if (row.files.length && !owned.has(row.id)) continue;
          included.push(row);
          pending.push(...(children.get(row.id) ?? []));
        }
        included.sort((a, b) => byId.get(a.id).index - byId.get(b.id).index);
        const includedIds = new Set(included.map((row) => row.id));
        return {
          root: root.id,
          sections: included.map((row) => ({
            id: row.id,
            parent: includedIds.has(row.parent) ? row.parent : null,
            depth: row.depth - root.depth,
            headingDepth: row.depth,
            title: row.title,
            presentation: row.presentation,
          })),
        };
      }),
    );
  }
  return result;
}

/** Capture once per collection, through the same generation snapshot as other inputs. */
export async function captureReaderNavigation({
  root,
  directory,
  config,
  symbols,
  names,
  documentSources,
  sourceMetadataStore,
  snapshot,
  settings,
  cache,
  algorithm,
  sourceInputs,
  runOutline,
  portalOutlineKey,
  audience = "local",
}) {
  const result = {};
  const plans = new Map(
    names
      .filter((name) => documentUsesSymbols(config, name))
      .map((name) => [name, documentSourceScopes(config, name)]),
  );
  if (![...plans.values()].some((scopes) => scopes.length)) return result;
  const lockFile = path.join(root, "symbols.lock.json");
  if (!fs.existsSync(lockFile)) return result;
  const lock = JSON.parse(await snapshot.text(lockFile));
  const collection = slash(path.relative(documentDirectory(root, directory), directory));
  const bindings = lock.collections?.[collection]?.documents ?? {};
  const sourceRoot = real(path.resolve(directory, config.sourceRoot ?? "."));
  const sourceView = createCoverageSourceView(sourceRoot, config);
  const projects = Object.entries(lock.projects ?? {}).map(([id, project]) => ({
    id,
    ...project,
    absolute: real(path.resolve(root, project.root)),
  }));
  const documents = catalogDocuments(directory, config, { audience, explicit: names });
  const outlines = await mapPool(
    documents,
    runOutline ? ioConcurrency(documents.length) : 1,
    async ({ name }) => {
      const file = path.join(directory, name);
      const metadataFile = sourceMetadataPath(file);
      const metadataInput = fs.existsSync(metadataFile) ? await snapshot.capture(metadataFile) : null;
      const metadataHash = metadataInput?.hash ?? null;
      const sourceInput = await snapshot.capture(file),
        sourceHash = sourceInput.hash;
      const documentIdentity = slash(path.relative(root, file));
      const reviewVersion = config.pipeline === "review";
      const compute = () =>
        captureNavigationOutline({
          root,
          file,
          sourceHash,
          markdownBytes: sourceInput.size,
          metadataFile,
          metadataHash,
          metadataBytes: metadataInput?.size ?? 0,
          snapshot,
          config,
          algorithm,
          sourceInputs,
          captured: documentSources?.get(name),
          sourceMetadataStore,
          runOutline,
          cache,
          portalOutlineKey,
        });
      const projection = cache
        ? (
            await new CompilerSession(cache).node(
              "reader-navigation-outline",
              2,
              { algorithm, documentIdentity, reviewVersion },
              [sourceHash, metadataHash],
              compute,
            )
          ).value
        : await compute();
      const outline = projection.sections;
      for (const row of outline)
        row.files = [
          ...new Set(
            row.files.flatMap((source) => {
              try {
                const target = resolveSymbolSource(bindings[name], source, "L1");
                const project = lock.projects[target.project];
                return [sourceFileKey(target.project, project.revision ?? project.treeDigest, target.source)];
              } catch {
                return [];
              }
            }),
          ),
        ];
      return { document: name.replace(/\.md$/u, ".html"), title: projection.title, sections: outline };
    },
  );
  const explanationsByFile = new Map();
  for (const outline of outlines) {
    const sections = outline.sections.some((section) => section.part === "code")
      ? outline.sections.filter((section) => section.part === "code")
      : outline.sections;
    for (const [key, explanations] of explanationRootsByFile(sections)) {
      const rows = explanationsByFile.get(key) ?? [];
      rows.push(
        ...explanations.map((explanation) => ({
          ...explanation,
          document: outline.document,
          title: outline.title,
        })),
      );
      explanationsByFile.set(key, rows);
    }
  }
  // All scopes for a declared source use this capture's same physical mount
  // and pinned tree. Commit revalidation creates its own views.
  const inventories = new Map(),
    declaredViews = new Map();
  for (const [name, scopes] of plans) {
    if (!scopes.length) continue;
    const documentProjects = symbols?.documentProjects?.[name] ?? symbols?.projects;
    const graph = symbols ? navigationLookupGraph(symbols.cache) : null;
    const files = new Map(),
      scopeRows = [],
      diagnostics = [];
    for (const scope of scopes) {
      const declared = scope.source ? config.projectSources?.find((row) => row.id === scope.source) : null;
      if (scope.source && !declared) throw Error(`navigation: undeclared source ${scope.source}`);
      if (declared && !declaredViews.has(declared)) {
        const localRoot = real(path.join(root, declared.kind === "local" ? "" : "PROJECTS", declared.path));
        const view =
          declared.kind === "local"
            ? null
            : createCoverageSourceView(localRoot, {
                revisions: [{ commit: declared.revision ?? declared.checkout }],
                _sourceMounts: config._sourceMounts,
              });
        declaredViews.set(declared, { localRoot, view });
      }
      const { localRoot, view } = declaredViews.get(declared) ?? { localRoot: sourceRoot, view: sourceView };
      const scopeId = scope.coverageTarget ?? scope.source;
      scopeRows.push({ id: scopeId, source: scope.source ?? null, title: scope.description ?? scopeId });
      const inventoryKey = JSON.stringify([scope.source ?? null, localRoot, scope.include, scope.exclude]);
      let inventory = inventories.get(inventoryKey);
      if (!inventory) {
        inventory = expandSources(localRoot, scope.include, settings, config._sourceMounts, view).filter(
          (file) =>
            (!declared?.include || matches(declared.include.map(sourceIncludePattern), file)) &&
            !(scope.exclude ?? []).some((exclusion) => matches(exclusion.match, file)) &&
            !matches(declared?.exclude ?? [], file),
        );
        inventories.set(inventoryKey, inventory);
      }
      for (const relative of inventory) {
        const absolute = path.join(localRoot, relative);
        const frozen = view?.describe(absolute);
        // A pinned submodule can be delivered by its parent's frozen project.
        // Keep the coverage view's exact Git-link ancestry proof and the file
        // coordinate belonging to the project that actually owns this route.
        const candidateFiles = new Map();
        const candidates = projects.filter((project) => {
          const file =
            frozen?.root === project.absolute
              ? frozen.file
              : slash(path.relative(project.absolute, absolute));
          const bound = frozen
            ? view.matchesBinding(absolute, project.absolute, project.revision, file)
            : absolute === project.absolute || absolute.startsWith(project.absolute + path.sep);
          if (bound) candidateFiles.set(project.id, file);
          return bound;
        });
        const project = selectNavigationProject(candidates, bindings[name], relative);
        // An unbound file only loses its sidebar entry; it never blocks the build.
        if (!project) {
          diagnostics.push({ code: "source-unbound", file: relative, source: scopeId });
          continue;
        }
        if (!collectionIndexesProject(config, project)) continue;
        const file = candidateFiles.get(project.id);
        const revision = project.revision ?? project.treeDigest;
        const key = sourceFileKey(project.id, revision, file);
        if (files.has(key)) continue;
        const explanations = explanationsByFile.get(key) ?? [];
        if (!explanations.length) diagnostics.push({ code: "unexplained-file", file, source: project.id });
        const delivered = documentProjects?.[project.id],
          repository = symbols?.repositories?.[project.id];
        const ref =
          delivered && (await graph.lookup(delivered.value.files, file))
            ? delivered.ref
            : repository?.files.includes(file) &&
                !repository.semanticFiles.includes(file) &&
                (await graph.lookup(repository.value.files, file))
              ? repository.ref
              : null;
        if (!ref) diagnostics.push({ code: "source-unavailable", file, source: project.id });
        files.set(key, {
          key,
          scope: scopeId,
          source: project.id,
          revision,
          path: file,
          displayPath: relative,
          explanations,
          ...(ref ? { binding: { index: ref, location: { file, start: 0, end: 0 } } } : {}),
        });
      }
    }
    for (const diagnostic of diagnostics)
      taskDiagnostic(
        diagnostic.code === "unexplained-file"
          ? `源码范围包含尚无讲解的文件：${diagnostic.source}/${diagnostic.file}`
          : diagnostic.code === "source-unbound"
            ? `源码范围文件没有冻结项目绑定，已从导航略去：${diagnostic.file}`
            : `源码范围缺少只读载荷：${diagnostic.source}/${diagnostic.file}`,
        {
          level: "warning",
          backend: "reader-navigation",
          code: diagnostic.code,
          location: `${collection}/${name}`,
          details: diagnostic,
        },
      );
    const repositories = [...new Set([...files.values()].map((file) => file.source))].flatMap((source) => {
      const repository = symbols?.repositories?.[source];
      if (!repository) return [];
      return [
        {
          source,
          revision: lock.projects[source].revision ?? lock.projects[source].treeDigest,
          files: repository.files,
          index: repository.ref,
          semanticIndex: documentProjects[source].ref,
          semanticFiles: repository.semanticFiles,
        },
      ];
    });
    result[name.replace(/\.md$/u, "")] = {
      scopes: scopeRows,
      files: [...files.values()],
      repositories,
      diagnostics,
    };
  }
  return result;
}
