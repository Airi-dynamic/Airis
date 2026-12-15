import path from "node:path";

/** task-progress explicitly promises observation-only behavior. This single
 * module boundary excludes its own bytes and exclusively reached imports from
 * semantic recipes; independent business imports still traverse normally.
 * Runtime and publication closures must not use this boundary. */
export const semanticObservationModule = "srcs/platform/task-progress.mjs";
export const semanticClosureOmissions = (root) => [path.resolve(root, semanticObservationModule)];
