import { bindingProjects } from "../../symbols/symbols-contract.mjs";
import { keyOf } from "../../storage/content-identity.mjs";

/** A page cannot depend on a neighboring page's unrelated language project.
 * Keep exact index identities, build variants, source coverage and bindings
 * of every declared context project. Do not strip a real semantic dependency. */
export function documentSymbolInput(symbols, document) {
  if (!symbols) return null;
  const binding = symbols.documents[document];
  if (!binding) return null;
  const projects = Object.create(null),
    available = symbols.documentProjects?.[document] ?? symbols.projects;
  const ids = bindingProjects(binding).sort();
  const unindexed = symbols.unindexed ? ids.filter((id) => symbols.unindexed.includes(id)) : [];
  if (ids.length && unindexed.length === ids.length) return null;
  for (const id of ids) {
    if (available[id]?.ref) projects[id] = available[id];
    const repository = symbols.repositories?.[id];
    if (repository && repository.ref.hash !== available[id]?.ref.hash)
      projects[`${id}:repository`] = { ref: repository.ref, value: repository.value };
  }
  return {
    cache: symbols.cache,
    binding,
    projects,
    ...(unindexed.length ? { unindexed } : {}),
    key: keyOf(
      "document-symbol-input/3",
      binding,
      Object.fromEntries(
        Object.entries(projects).map(([id, p]) => {
          const stable = { ...p };
          delete stable.gate;
          return [id, stable];
        }),
      ),
      ...(unindexed.length ? [unindexed] : []),
    ),
  };
}
