/** Rebuild the native Go service required by the Paladin documentation. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runNativeSourceBuild } from "../clangd17-local/native-build-runner.mjs";

const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const directory = path.join(workspace, ".cache/toolchains/gopls-native12");
const report = await runNativeSourceBuild({
  workspace,
  directory,
  script: fileURLToPath(new URL("./build-source.mjs", import.meta.url)),
  reportFile: path.join(directory, "build-report.json"),
  purpose: "gopls-native12-source-build",
  requestedBytes: 7 * 2 ** 30,
  minimumBytes: 3 * 2 ** 30,
  maxJobs: 4,
  bytesPerJob: Math.floor(1.5 * 2 ** 30),
});
console.log(JSON.stringify({ status: report.status, server: report.server, accepted: false }));
