const GiB = 2 ** 30;
const names = {
  phaseIndex: "AIRI_COMPILER_PHASE_INDEX",
  elasticIndex: "AIRI_COMPILER_ELASTIC_INDEX",
  taskGraph: "AIRI_COMPILER_TASK_GRAPH",
  setupPipeline: "AIRI_COMPILER_SETUP_PIPELINE",
  blockFrontend: "AIRI_COMPILER_BLOCK_FRONTEND",
  blockAll: "AIRI_COMPILER_BLOCK_ALL",
  sharedHighlight: "AIRI_COMPILER_SHARED_HIGHLIGHT",
  blockPage: "AIRI_COMPILER_BLOCK_PAGE",
  semanticIR: "AIRI_COMPILER_SEMANTIC_IR",
  indexWorkers: "AIRI_COMPILER_INDEX_WORKERS",
  phaseHandoff: "AIRI_COMPILER_PHASE_HANDOFF",
  blockStream: "AIRI_COMPILER_BLOCK_STREAM",
};
/** Execution policy only. Explicit graph=0 selects the portable compatible
 * backend; semantic validation and public protocol checks cannot be disabled. */
export function executionPasses(plan, env = process.env) {
  // Admission follows the resources each path actually consumes, independently
  // of the user-facing profile. The shared graph enforces the remaining budget.
  const graph = plan.workers >= 2 && plan.memoryBytes >= 4 * GiB;
  const parallel = plan.workers >= 4 && plan.memoryBytes >= 8 * GiB;
  const defaults = {
    taskGraph: graph,
    setupPipeline: graph,
    sharedHighlight: graph,
    indexWorkers: parallel,
    elasticIndex: parallel,
    phaseIndex: parallel,
    blockFrontend: parallel,
    semanticIR: parallel,
    blockPage: parallel,
    // Handoff does not require overlapping isolates: a retired frontend can
    // transfer its CAS references to the page worker under the same lease.
    // Streaming separately proves each document's complete consumer/producer
    // package in graph-artifact-pool; its real admission owns those bytes.
    phaseHandoff: true,
    blockStream: true,
    blockAll: false,
  };
  const requested = {};
  for (const [name, key] of Object.entries(names)) {
    const value = env[key];
    if (value !== undefined && value !== "0" && value !== "1")
      throw Error("invalid execution switch: " + key);
    requested[name] = value === undefined ? defaults[name] : value === "1";
  }
  if (!requested.taskGraph)
    return Object.freeze(Object.fromEntries(Object.keys(names).map((name) => [name, false])));
  if (plan.workers < 2 || plan.memoryBytes < 4 * GiB)
    throw Error("task graph requires at least two slots and 4 GiB");
  if (requested.indexWorkers && plan.workers < 4) throw Error("parallel search requires at least four slots");
  requested.elasticIndex &&= requested.indexWorkers;
  requested.phaseIndex &&= requested.elasticIndex;
  requested.blockAll &&= requested.blockFrontend;
  requested.semanticIR &&= requested.blockFrontend;
  requested.blockPage &&= requested.blockFrontend;
  requested.phaseHandoff &&= requested.semanticIR && requested.blockPage;
  requested.blockStream &&= requested.phaseHandoff;
  return Object.freeze(requested);
}
