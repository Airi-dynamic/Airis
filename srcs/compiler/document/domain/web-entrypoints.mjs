/** Closed, position-independent lowering implementations. Stateful/HTML5
 * regions join this registry only after their identity boundary is explicit. */
export const webEntrypoints = Object.freeze({
  gantt: "figures/metrics/analytic-render",
  quadrant: "figures/metrics/analytic-render",
  eventmodel: "figures/metrics/analytic-render",
  intervals: "figures/metrics/analytic-render",
  fishbone: "figures/metrics/analytic-render",
  structure: "figures/metrics/analytic-render",
  "inline-app": "inline-app/inline-app-render",
  table: "figures/structure/matrix-render",
  ownership: "figures/relations/ownership-render",
  scale: "figures/metrics/gauge-render",
  mathmatrix: "figures/structure/gmatrix",
  calltree: "figures/relations/callchain-render",
  filetree: "figures/structure/filetree-render",
  chronology: "figures/time/timeline-render",
  sequence: "figures/relations/swimlane-render",
  flow: "figures/relations/chain",
  diagram: "figures/relations/diagram",
  bytelayout: "figures/structure/bytelayout-render",
});
