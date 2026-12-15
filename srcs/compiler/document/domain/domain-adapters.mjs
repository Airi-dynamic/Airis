import { parseGanttDomain, validateGanttIR } from "../../../plugins/figures/time/gantt-domain.mjs";
import {
  parseQuadrantDomain,
  validateQuadrantIR,
} from "../../../plugins/figures/metrics/quadrant-domain.mjs";
import {
  parseEventmodelDomain,
  validateEventmodelIR,
} from "../../../plugins/figures/time/eventmodel-domain.mjs";
import { parseTimingDomain, validateTimingIR } from "../../../plugins/figures/time/timing-domain.mjs";
import {
  parseFishboneDomain,
  validateFishboneIR,
} from "../../../plugins/figures/relations/fishbone-domain.mjs";
import {
  parseStructureDomain,
  validateStructureIR,
} from "../../../plugins/figures/structure/structure-domain.mjs";
import { parseInlineApp, validateInlineApp } from "../../../plugins/inline-app/inline-app-domain.mjs";
import { parseMatrixDomain, validateMatrixIR } from "../../../plugins/figures/structure/matrix-domain.mjs";
import {
  parseOwnershipDomain,
  validateOwnershipIR,
} from "../../../plugins/figures/relations/ownership-domain.mjs";
import { parseGaugeDomain, validateGaugeIR } from "../../../plugins/figures/metrics/gauge-domain.mjs";
import {
  parseContext,
  prepareContextIR,
  validateContextIR,
} from "../../../plugins/sections/context-domain.mjs";
import { parseGmatrixDomain, validateGmatrixIR } from "../../../plugins/figures/structure/gmatrix-domain.mjs";
import {
  parseCallchainDomain,
  validateCallchainIR,
} from "../../../plugins/figures/relations/callchain-domain.mjs";
import {
  parseFiletreeDomain,
  validateFiletreeIR,
} from "../../../plugins/figures/structure/filetree-domain.mjs";
import { parseDiagramDomain, validateDiagramIR } from "../../../plugins/figures/relations/diagram-domain.mjs";
import { parseChainDomain, validateChainIR } from "../../../plugins/figures/relations/chain-domain.mjs";
import {
  parseBytelayoutDomain,
  validateBytelayoutIR,
} from "../../../plugins/figures/structure/bytelayout-domain.mjs";
import { parseTimelineDomain, validateTimelineIR } from "../../../plugins/figures/time/timeline-domain.mjs";
import {
  parseSwimlaneDomain,
  validateSwimlaneIR,
} from "../../../plugins/figures/relations/swimlane-domain.mjs";
import { domainExtension as extension } from "./domain-extension.mjs";
import { domainEntrypoints } from "./domain-entrypoints.mjs";

/** Adapt legacy parsers at one boundary. Validation must not allocate layout IDs,
 * highlight code or render HTML. Optional legacy fields are normalized once into
 * the JSON record contract, as they already were at the existing CAS boundary. */
export const domainExtensions = new Map(
  [
    extension("gantt", parseGanttDomain, validateGanttIR, { canonicalModel: true }),
    extension("quadrant", parseQuadrantDomain, validateQuadrantIR, { canonicalModel: true }),
    extension("eventmodel", parseEventmodelDomain, validateEventmodelIR, { canonicalModel: true }),
    extension("intervals", parseTimingDomain, validateTimingIR, { canonicalModel: true }),
    extension("fishbone", parseFishboneDomain, validateFishboneIR, { canonicalModel: true }),
    extension("structure", parseStructureDomain, validateStructureIR, { canonicalModel: true }),
    extension("inline-app", parseInlineApp, validateInlineApp, { canonicalModel: true }),
    extension("context", parseContext, validateContextIR, {
      version: 2,
      canonicalModel: true,
      prepare: prepareContextIR,
    }),
    extension("table", parseMatrixDomain, validateMatrixIR, { version: 2, canonicalModel: true }),
    extension("ownership", parseOwnershipDomain, validateOwnershipIR, { version: 2, canonicalModel: true }),
    extension("scale", parseGaugeDomain, validateGaugeIR, { version: 2, canonicalModel: true }),
    extension("mathmatrix", parseGmatrixDomain, validateGmatrixIR, { version: 2, canonicalModel: true }),
    extension("calltree", parseCallchainDomain, validateCallchainIR, { version: 2, canonicalModel: true }),
    extension("filetree", parseFiletreeDomain, validateFiletreeIR, { version: 2, canonicalModel: true }),
    extension("diagram", parseDiagramDomain, validateDiagramIR, { version: 2, canonicalModel: true }),
    extension("flow", parseChainDomain, validateChainIR, { version: 2, canonicalModel: true }),
    extension("bytelayout", parseBytelayoutDomain, validateBytelayoutIR, {
      version: 2,
      canonicalModel: true,
    }),
    extension("chronology", parseTimelineDomain, validateTimelineIR, { version: 2, canonicalModel: true }),
    extension("sequence", parseSwimlaneDomain, validateSwimlaneIR, { version: 2, canonicalModel: true }),
  ].map((item) => [item.name, item]),
);
if (
  Object.keys(domainEntrypoints).some((name) => !domainExtensions.has(name)) ||
  domainExtensions.size !== Object.keys(domainEntrypoints).length
)
  throw Error("domain registry and implementation entry points differ");

export function validateDomainSyntax(dialect, body, meta, review = null) {
  const extension = domainExtensions.get(dialect);
  if (!extension) return false;
  extension.parse({ dialect, body, meta, review });
  return true;
}
