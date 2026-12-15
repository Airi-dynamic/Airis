import { parentPort, workerData } from "node:worker_threads";
import { loadSourceSafety } from "../../source/verification/source-safety.mjs";
import { NavigationCodecGraph } from "../records/navigation-codec.mjs";
import { computeNavigationSourceProjection } from "./navigation-source-safety.mjs";

const { cache, root, ref, project, policyProjects, policyKey } = workerData;
const policy = loadSourceSafety(root, { lock: { projects: policyProjects } });
if (policy?.key !== policyKey) throw Error("publication source safety policy changed during projection");
const graph = new NavigationCodecGraph(cache, { dedicatedReader: true });
parentPort.postMessage(await computeNavigationSourceProjection(graph, { ref, value: { project } }, policy));
