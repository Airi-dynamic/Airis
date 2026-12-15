/** Exact strings plus fixed Git object IDs need no whole-docs-tree snapshot.
 * Local trees cannot use this lease: edits may retire their original bytes. */
import path from "node:path";
import { realpath } from "node:fs/promises";
import { parseSourceMetadata, resolveSourceMetadata } from "../../source/metadata/source-metadata.mjs";
import { resolveSymbolSource } from "../../source/bindings/source-bindings.mjs";
import { bindingProjects } from "../../symbols/symbols-contract.mjs";

const pinnedGitProject = (project) =>
  project && project.kind !== "local" && /^[a-f0-9]{40}$/u.test(project.revision ?? "");

export function classifyLiveSourceAudit({ root, document, markdown, metadataText, lockText }) {
  if (typeof markdown !== "string" || typeof metadataText !== "string" || typeof lockText !== "string")
    throw Error("live source audit requires captured Markdown, metadata and lock bytes");
  const lock = JSON.parse(lockText),
    relative = path.relative(path.join(root, "docs"), document);
  if (relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
    throw Error("live audit document escapes docs/");
  const collection = path.dirname(relative).split(path.sep).join("/");
  const binding = lock.collections?.[collection]?.documents?.[path.basename(document)];
  if (!binding) return { status: "pending", reason: "missing-captured-source-binding", projects: [] };
  // Source routing can only choose from these declarations. If all of them
  // name fixed Git objects, the worker can validate concrete paths, ranges
  // and excerpts from the retained inputs. Mixed bindings still need the
  // exact target set here so an unused local project does not block the audit.
  const bound = bindingProjects(binding).sort();
  if (
    binding.kind !== "example" &&
    bound.length &&
    bound.every((id) => pinnedGitProject(lock.projects?.[id]))
  )
    return { status: "ready", projects: bound };
  const metadata = parseSourceMetadata(metadataText, { root });
  const units = resolveSourceMetadata(markdown, metadata, { allowUnverified: true }).units;
  const targets = [
    ...Object.values(metadata.references).flatMap((reference) => reference.targets ?? []),
    ...units.filter((unit) => unit.source).map((unit) => ({ source: unit.source, lines: unit.lines })),
  ];
  const ids = new Set();
  for (const target of targets) {
    try {
      ids.add(resolveSymbolSource(binding, target.source, target.lines).project);
    } catch {
      return { status: "pending", reason: "unresolved-captured-source-binding", projects: [...ids].sort() };
    }
  }
  const projects = [...ids].sort();
  if (projects.some((id) => lock.projects?.[id]?.kind === "local"))
    return { status: "pending", reason: "local-source-input-not-pinned", projects };
  if (projects.some((id) => !/^([a-f0-9]{40})$/u.test(lock.projects?.[id]?.revision ?? "")))
    return { status: "pending", reason: "source-object-identity-not-fixed", projects };
  return { status: "ready", projects };
}
export function createLiveSourceAuditRetainer({ root, lockText } = {}) {
  if (!path.isAbsolute(root ?? "")) throw Error("live audit root must be absolute");
  const physical = realpath(root);
  return async (input) => {
    input.signal?.throwIfAborted();
    if (lockText !== undefined && input.lockText !== lockText)
      throw Error("live audit lock differs from captured build lock");
    if (path.resolve(input.root) !== path.resolve(root))
      throw Error("live audit root differs from admitted workspace");
    const classification = classifyLiveSourceAudit(input);
    if (classification.status === "pending") return classification;
    const directory = await physical;
    input.signal?.throwIfAborted();
    return { root: directory, release() {}, projects: classification.projects };
  };
}
