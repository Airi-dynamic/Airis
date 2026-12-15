// Same-process provenance for canonical search projections. It is deliberately
// absent from JSON, CAS encodings and worker messages. A recovered projection
// must use the checked general comparator, never a transported "native" flag.
import { searchSectionIdentity } from "../../../src/shared/search/search-projection.mjs";
const plans = new WeakMap();
// root carries current owner/path placement for page seeds and delivery.
// compactRoot retains only the row-equality witness consumed by the compact
// index; its unchanged leaves may still contain an earlier owner/path.
export function captureSearchProjectionPlan(target, root, sections, compactRoot = root, metadata = {}) {
  if (!Object.isFrozen(target) || !Object.isFrozen(sections))
    throw Error("search plan requires immutable output");
  plans.set(
    target,
    Object.freeze({
      ...metadata,
      root,
      sections,
      compactRoot,
      sectionIdentities: Object.freeze(sections.map(searchSectionIdentity)),
    }),
  );
  return target;
}
export function inheritSearchProjectionPlan(target, source) {
  const plan = plans.get(source);
  if (plan) {
    if (!Object.isFrozen(target)) throw Error("search projection handoff requires immutable output");
    plans.set(target, plan);
  }
  return target;
}
export const nativeSearchProjectionPlan = (value) => plans.get(value);
