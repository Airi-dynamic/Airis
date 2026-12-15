import { drainResourceMaintenance, startWorker } from "../compiler/execution/resources/resource-queue.mjs";
try {
  if (process.argv[2] === "--wake") await startWorker();
  else console.log(JSON.stringify(await drainResourceMaintenance()));
} catch (error) {
  console.error(JSON.stringify({ at: new Date().toISOString(), error: error.message, code: error.code }));
  process.exitCode = 1;
}
