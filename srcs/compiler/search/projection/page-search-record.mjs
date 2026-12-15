import {
  SEARCH_PROJECTION_VERSION,
  hasSearchMetadata,
} from "../../../src/shared/search/search-projection.mjs";
import { inheritSearchProjectionPlan, nativeSearchProjectionPlan } from "./search-projection-plan.mjs";
export const compactSearchBlock = (block) =>
  Object.freeze({
    txt: block.txt,
    id: block.id,
    folded: Boolean(block.folded),
    kind: block.kind,
    source: block.source ?? null,
    ...(block.role ? { role: block.role } : {}),
    s: block.s,
  });

/** Compact page search metadata from the same canonical article projection.
 * The HTML adapter supplies title/version facts at the delivery boundary;
 * demand consumers supply their accepted input generation, never a fake page. */
export function projectStructuredSearchPage(snapshot, { relative, title, version, includeInSite }) {
  const native = nativeSearchProjectionPlan(snapshot);
  if (
    snapshot?.projection !== SEARCH_PROJECTION_VERSION ||
    !Array.isArray(snapshot.sections) ||
    (!native && !Array.isArray(snapshot.b)) ||
    typeof relative !== "string" ||
    typeof title !== "string" ||
    typeof includeInSite !== "boolean" ||
    !/^[a-f0-9]{64}$/u.test(version ?? "")
  )
    throw Error("invalid structured page search input");
  const metadataOk = hasSearchMetadata(snapshot.projection);
  const count = native ? (native.root?.indexRows ?? 0) : snapshot.b.length;
  if (!count) return { includeInSite, metadataOk, blocks: [] };
  let blocks;
  return inheritSearchProjectionPlan(
    Object.freeze({
      relative,
      n: /^(\d{2})-/u.exec(relative.split("/").at(-1))?.[1] ?? null,
      t: title.replace(/\s+/gu, " ").trim(),
      version,
      includeInSite,
      metadataOk,
      format: 1,
      sections: Object.freeze(
        snapshot.sections.map(({ slug, d, crumb, title }) =>
          Object.freeze({
            slug,
            d,
            crumb: Array.isArray(crumb) ? Object.freeze([...crumb]) : crumb,
            ...(title !== undefined ? { title } : {}),
          }),
        ),
      ),
      get blocks() {
        return (blocks ??= Object.freeze(snapshot.b.map(compactSearchBlock)));
      },
    }),
    snapshot,
  );
}
