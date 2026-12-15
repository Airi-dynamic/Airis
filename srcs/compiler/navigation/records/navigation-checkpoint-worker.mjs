import { parentPort, workerData } from "node:worker_threads";
import { ContentStore } from "../../storage/store.mjs";
import { verifyCheckpointFiles } from "./navigation-checkpoint-verification.mjs";

const { root, trees, packs, concurrency } = workerData;
const store = new ContentStore(root);
const objects = new Set();
const valid = await verifyCheckpointFiles(
  store,
  { trees, packs },
  { concurrency, onObject: (hash) => objects.add(hash) },
);
parentPort.postMessage({ valid, objects: [...objects], readMetrics: store.readMetrics });
