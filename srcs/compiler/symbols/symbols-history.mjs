/** The existing document configuration is authoritative; a symbol lock may not contradict it. */
import path from "node:path";

export function validateHistoricalBinding({ root, directory, config, document, project }) {
  if ((config.contextRevisions ?? []).length)
    throw Error(
      `${document}: mixed context revisions are prohibited; repair excerpts against one collection baseline`,
    );
  if (project?.kind === "local") return; // Docs-managed examples are content-addressed by treeDigest, not Git history.
  if (!config?.sourceRoot) return; // Standalone explicitly locked fixtures/examples have no collection baseline.
  const source = path.resolve(directory, config.sourceRoot),
    wanted = path.resolve(root, project.root);
  let versions;
  if (Array.isArray(config.repositories)) {
    const repository = config.repositories.find((item) => path.resolve(source, item.path) === wanted);
    if (!repository) throw Error(`${document}: locked project is absent from historical repositories`);
    const entry = config.revisions?.find((item) => item.entry === document);
    if (!entry) throw Error(`${document}: historical configuration has no per-document revision binding`);
    if (!entry.repositories?.includes(repository.id))
      throw Error(`${document}: project is absent from its historical revision binding`);
    versions = [
      config.documentSettings?.[document]?.preSourceRevisions?.[repository.id] ?? repository.commit,
    ];
  } else {
    if (source !== wanted) throw Error(`${document}: sourceRoot differs from the locked project`);
    versions = (config.revisions ?? []).filter((item) => item.entry === document).map((item) => item.commit);
  }
  const unique = [...new Set(versions)];
  if (!unique.length || unique.some((item) => !item) || unique.length !== 1)
    throw Error(
      `${document}: historical configuration has no unambiguous source revision; HEAD is not a fallback`,
    );
  if (!unique.includes(project.revision))
    throw Error(
      `${document}: symbol revision ${project.revision} contradicts historical configuration ${unique.join(", ")}`,
    );
}

/** Every mixed-version context must bind exactly the declared project snapshot. */
export function validateHistoricalContextProjects({ config, document, binding, projects }) {
  if ((config.contextRevisions ?? []).length || (binding.contextProjects ?? []).length)
    throw Error(
      `${document}: mixed context revisions are prohibited; repair excerpts against one collection baseline`,
    );
  // The lock explicitly supports ordinary, unbound examples/entry pages.
  // They have no project to compare to a historical revision. A bound example
  // or any additional source fields must still pass the original checks.
  if (binding.kind === "example" && Object.keys(binding).length === 1) return;
  const boundProjects = (binding.sources ?? [binding]).map((source) => projects[source.project]);
  if (boundProjects.length && boundProjects.every((project) => project?.kind === "local")) {
    // Local snapshots have no Git revision. This is not an exemption for an
    // arbitrary path: the collection must declare this exact docs resource.
    for (const project of boundProjects) {
      const declared = config.projectSources?.find(
        (source) => source.kind === "local" && source.path === project.root,
      );
      if (!declared) throw Error(`${document}: local symbol project is absent from declared docs resources`);
    }
    if (boundProjects.some((project) => project.revision !== undefined) || (config.revisions ?? []).length)
      throw Error(`${document}: local symbol snapshot cannot use a historical Git baseline`);
    return;
  }
  const defaultRevision = config.revisions?.find((item) => item.entry === document)?.commit;
  const defaultProject =
    binding.project ?? (binding.sources?.length === 1 ? binding.sources[0].project : undefined);
  if (!defaultRevision || !defaultProject || projects[defaultProject]?.revision !== defaultRevision)
    throw Error(
      `${document}: default symbol project contradicts historical document revision (expected ${defaultRevision ?? "missing"}, ${defaultProject ?? "missing"}=${projects[defaultProject]?.revision ?? "missing"})`,
    );
  const expected = (config.contextRevisions ?? []).filter((item) => item.entry === document);
  const actual = binding.contextProjects ?? [];
  if (actual.length !== expected.length)
    throw Error(`${document}: context project count contradicts historical configuration`);
  for (const item of expected) {
    const target = actual.find(
      (candidate) => candidate.source === item.source && candidate.range === item.range,
    );
    if (!target || projects[target.project]?.revision !== item.commit)
      throw Error(`${document}: context ${item.source}:${item.range} contradicts historical revision`);
  }
}
