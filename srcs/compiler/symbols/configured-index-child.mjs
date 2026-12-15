/** One configured project's native collection in its own process.
 * Projects collected by one build no longer share a single JS main thread for
 * replay, normalization and packing. Progress events return on fd 3; the result
 * or a serialized failure is written to the given file. */
import { createWriteStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { withObservationContext } from "../../platform/task-progress.mjs";
import { serializeError } from "../execution/diagnostics.mjs";

const [requestPath, resultPath] = process.argv.slice(2);
if (!requestPath || !resultPath) throw Error("usage: configured-index-child.mjs REQUEST RESULT");
// An orphaned collector would keep language servers and leases alive.
const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent) process.exit(1);
}, 5000).unref();
const request = JSON.parse(await readFile(requestPath, "utf8"));
const channel = createWriteStream(null, { fd: 3 });
channel.on("error", () => {});
const sink = (event) => {
  channel.write(JSON.stringify(event) + "\n");
};
let result;
try {
  const { prebuildProject } = await import("./acceptance/symbols-prebuild.mjs");
  const value = await withObservationContext(sink, request.parent, () =>
    prebuildProject({
      root: request.root,
      cache: request.cache,
      id: request.id,
      project: request.project,
      tolerateFailures: false,
      refreshAdapters: request.refreshAdapters,
    }),
  );
  result = { value };
} catch (error) {
  result = { error: serializeError(error) };
}
await writeFile(resultPath, JSON.stringify(result));
await new Promise((resolve) => channel.end(resolve));
process.exit(0);
