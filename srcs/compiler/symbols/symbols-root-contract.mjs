/** Configured outputs match fixed source/compilation requests. Explicit locked
 * builds additionally require the selected historical root. */
import { projectRequestKey } from "./symbols-contract.mjs";

export function assessSemanticRoot({ id, project, request, root, admission = "locked" }) {
  if (!project) return { status: "rejected", reason: "unknown-project" };
  if (request !== projectRequestKey(id, project)) return { status: "rejected", reason: "request-mismatch" };
  if (admission === "configured")
    return /^[a-f0-9]{64}$/u.test(root ?? "")
      ? { status: "accepted", reason: "configured-request" }
      : { status: "rejected", reason: "invalid-root" };
  if (!project.index) return { status: "rejected", reason: "unpromoted-root" };
  if (project.index !== root) return { status: "rejected", reason: "semantic-root-mismatch" };
  return { status: "accepted", reason: "locked-root" };
}

export function requirePromotedRoot(id, project, { development = false } = {}) {
  if (typeof development !== "boolean") throw Error("development index admission must be explicit boolean");
  if (project.index) return project.index;
  if (development) return null;
  const error = Error(
    `${id}: accepted semantic root is missing (unpromoted-root); verify and promote the candidate before production build`,
  );
  error.code = "SYMBOL_ROOT_UNPROMOTED";
  error.diagnostic = {
    project: id,
    stage: "semantic-root-admission",
    reason: "unpromoted-root",
    request: projectRequestKey(id, project),
  };
  throw error;
}
