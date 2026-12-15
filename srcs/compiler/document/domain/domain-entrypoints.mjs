/** Parser entry points are also the roots of their implementation identities.
 * Registry wiring is authenticated separately; changing one parser does not
 * discard models produced by other dialects. */
export const domainEntrypoints = Object.freeze({
  gantt: "figures/time/gantt-domain",
  quadrant: "figures/metrics/quadrant-domain",
  eventmodel: "figures/time/eventmodel-domain",
  intervals: "figures/time/timing-domain",
  fishbone: "figures/relations/fishbone-domain",
  structure: "figures/structure/structure-domain",
  context: "sections/context-domain",
  "inline-app": "inline-app/inline-app-domain",
  table: "figures/structure/matrix-domain",
  ownership: "figures/relations/ownership-domain",
  scale: "figures/metrics/gauge-domain",
  mathmatrix: "figures/structure/gmatrix-domain",
  calltree: "figures/relations/callchain-domain",
  filetree: "figures/structure/filetree-domain",
  diagram: "figures/relations/diagram-domain",
  flow: "figures/relations/chain-domain",
  bytelayout: "figures/structure/bytelayout-domain",
  chronology: "figures/time/timeline-domain",
  sequence: "figures/relations/swimlane-domain",
});
