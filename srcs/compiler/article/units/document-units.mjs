import { canonical, digest } from "../../storage/content-identity.mjs";
import { domainExtensions } from "../../document/domain/domain-adapters.mjs";
import { isDocumentPlan } from "../../kernel/document-runtime.mjs";
import { syntaxRangeLookup } from "../../document/syntax/markdown-syntax.mjs";

// Invocation-owned AST bindings never enter the serializable DocumentPlan or CAS.
const executions = new WeakMap();

/** Index block members once, after review/cleanup have replaced their nodes.
 * Domain preparation, Web lowering and replacement share this inventory. Inline
 * children cannot own a fence and are deliberately not visited. */
export function createDocumentUnitExecution(tree, file = {}, options = {}) {
  const document = String(file.path ?? options.document ?? "<input>");
  const identityAt = syntaxRangeLookup(options.syntax);
  const plan = file.data?.documentPlan;
  if (plan !== undefined && !isDocumentPlan(plan)) throw Error("invalid document plan at unit binding");
  const byOccurrence = new Map();
  for (const unit of plan?.compilationUnits ?? [])
    for (const occurrence of unit.occurrences) byOccurrence.set(occurrence, unit);
  const ranges = (plan?.units ?? []).filter((unit) => unit.start !== null);
  const ownerAt = (position) => {
    if (!position) return null;
    let left = 0,
      right = ranges.length;
    while (left < right) {
      const middle = (left + right) >>> 1;
      if (ranges[middle].start <= position.start.offset) left = middle + 1;
      else right = middle;
    }
    const author = ranges[left - 1];
    return author && position.end.offset <= author.end ? (byOccurrence.get(author.occurrence) ?? null) : null;
  };
  const members = [],
    trail = [];
  let blocksVisited = 0;
  const visit = (node) => {
    blocksVisited++;
    if (node.type === "code" && domainExtensions.has(node.lang)) {
      const position = node.position;
      const syntaxIdentity = identityAt(position);
      const unit = ownerAt(position);
      if (plan?.version === 2 && !unit)
        throw Error("domain member is outside the accepted author plan: " + node.lang);
      members.push(
        Object.freeze({
          node,
          dialect: node.lang,
          unit,
          body: node.value,
          meta: node.meta,
          occurrence: digest(canonical([document, syntaxIdentity ?? [...trail]])),
        }),
      );
    }
    if (["paragraph", "heading", "table", "code"].includes(node.type)) return;
    for (const [index, child] of (node.children ?? []).entries()) {
      trail.push(index);
      visit(child);
      trail.pop();
    }
  };
  visit(tree);
  const token = Object.freeze({});
  executions.set(token, { tree, members: Object.freeze(members) });
  options.onWork?.({
    unitBlocksVisited: blocksVisited,
    unitDomainsIndexed: members.length,
    unitPlanGroups: plan?.compilationUnits?.length ?? 0,
  });
  return token;
}

export function documentUnitMembers(token, tree) {
  const execution = executions.get(token);
  if (!execution || execution.tree !== tree)
    throw Error("invalid, released or foreign document unit execution");
  for (const member of execution.members)
    if (
      member.node.type !== "code" ||
      member.node.lang !== member.dialect ||
      member.node.value !== member.body ||
      member.node.meta !== member.meta
    )
      throw Error("document unit changed after its accepted generation was indexed");
  return execution.members;
}

/** Release all mutable node references even when a query, lowering or observer fails. */
export function releaseDocumentUnitExecution(token) {
  executions.delete(token);
}
