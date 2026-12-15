import { minimapRowSummary } from "../../../shared/minimap/minimap-profile-table.mjs";
import {
  minimapPublicationIdentity,
  minimapPublicationEnvironment,
} from "../../../shared/minimap/minimap-publication-inputs.mjs";

const fontKeys = ["fontScale", "codeFontScale", "dslFontScale"];
const reusableRow = (row, changed) =>
  Boolean(row && (!changed || ((row.fontDependencies ?? 7) & changed) === 0));
/** Shared strict environment proof for dense and paged native products. */
export function minimapProfileChanges(p, target) {
  if (
    target.cssEnvironment === null ||
    p.cssEnvironment !== target.cssEnvironment ||
    target.stylesheet === null ||
    p.stylesheet !== target.stylesheet
  )
    return null;
  if (
    p.publicationAttributes?.length &&
    p.publicationBindings !== minimapPublicationIdentity(p.publicationAttributes, target.publicationBindings)
  )
    return null;
  if (
    ["width", "viewportWidth", "viewportHeight", "theme"].some((key) => p[key] !== target[key]) ||
    minimapPublicationEnvironment(p.authorEnvironment, p.publicationAttributes) !==
      minimapPublicationEnvironment(target.authorEnvironment, p.publicationAttributes) ||
    (p.dpr ?? 1) !== (target.dpr ?? 1) ||
    ["viewportCssWidth", "viewportCssHeight"].some((key) => p[key] !== undefined && p[key] !== target[key])
  )
    return null;
  const changed = fontKeys.reduce((mask, key, index) => mask | (p[key] === target[key] ? 0 : 1 << index), 0);
  if (
    !changed
      ? p.fontSignature !== target.fontSignature
      : !p.fontEnvironment || p.fontEnvironment !== target.fontEnvironment
  )
    return null;
  return changed;
}
/** A compatible image keeps its native width, theme and font environment.
 * Only controls proven absent from that block's style dependency graph vary. */
export function selectMinimapProfile(profiles, target) {
  let best = null,
    score = -1;
  const candidates = [];
  for (const candidate of profiles) {
    const p = candidate.profile;
    const changed = minimapProfileChanges(p, target);
    if (changed === null) continue;
    const summary = candidate.rowSummary ?? minimapRowSummary(candidate.rows),
      reusable = summary.fonts.reduce((count, rows, mask) => count + (mask & changed ? 0 : rows), 0);
    candidates.push({ candidate, changed, count: summary.count });
    if (reusable > score) {
      best = candidate;
      score = reusable;
    }
  }
  if (best && candidates.length > 1 && score < (best.rowSummary?.count ?? best.rows.length)) {
    // Row pixels retain their own immutable source atlas. Compose geometry only
    // across a boundary whose CSS dependencies also permit the target controls.
    // Equal heights at two sampled sizes alone are never an independence proof.
    const compatible = candidates.filter(
      ({ candidate, count }) =>
        count === best.rows.length && candidate.rows.every((row, i) => row.id === best.rows[i].id),
    );
    const rows = [];
    let reusableCount = 0;
    let end = 0;
    for (let i = 0; i < best.rows.length; i++) {
      const found = compatible.find(
        ({ candidate, changed }) =>
          reusableRow(candidate.rows[i], changed) &&
          (!changed || ((candidate.rows[i].gapFontDependencies ?? 7) & changed) === 0),
      );
      const source = found?.candidate ?? best,
        row = source.rows[i];
      let gap = row.gap;
      if (gap === undefined) {
        let previous = i - 1;
        while (previous >= 0 && source.rows[previous].visible === false) previous--;
        gap = row.top - (previous < 0 ? 0 : source.rows[previous].top + source.rows[previous].height);
      }
      const top = end + (row.visible === false ? 0 : gap);
      rows.push({
        ...row,
        top,
        gap,
        sourceTop: row.top,
        overviewVariant: compatible.findIndex((entry) => entry.candidate === source),
        reusable: Boolean(found),
      });
      if (row.visible !== false) end = top + row.height;
      if (found) reusableCount++;
    }
    if (reusableCount > score)
      return {
        prepared: {
          ...best,
          profile: { ...target },
          rows,
          total: end,
          variants: compatible.map(({ candidate }) => candidate),
        },
        reusableCount,
        reusable: (row) => row?.reusable === true,
      };
  }
  const selected = score > 0 ? best : null,
    changed = candidates.find(({ candidate }) => candidate === selected)?.changed ?? 0;
  return {
    prepared: selected,
    reusableCount: selected ? score : 0,
    reusable: (row) => Boolean(selected) && reusableRow(row, changed),
  };
}
