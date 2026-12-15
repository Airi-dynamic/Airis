import { parentPort, workerData } from "node:worker_threads";
import { readSymbolBatch } from "./symbol-object-trace.mjs";

parentPort.postMessage(await readSymbolBatch(workerData));
