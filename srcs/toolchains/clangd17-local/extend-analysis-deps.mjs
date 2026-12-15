import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireNativeSdkSources } from "../../compiler/index/native-sdk-source-acquisition.mjs";
import { nativeBuildEnvironment } from "../../compiler/execution/native/native-build-environment.mjs";
import { preparePythonRuntime } from "../../compiler/index/python/index-python-installation.mjs";
import { runNativeSourceBuild } from "./native-build-runner.mjs";
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const directory = path.join(workspace, ".cache/toolchains/analysis-deps-local");
// Extension and base installation share the same prefix and producer lock.
await acquireNativeSdkSources(workspace, "extra");
const environment = await nativeBuildEnvironment(workspace, { pinnedCmake: true });
const python = await preparePythonRuntime(workspace);
environment.PATH = path.dirname(python.command) + path.delimiter + environment.PATH;
const report = await runNativeSourceBuild({
  environment,
  workspace,
  directory,
  script: fileURLToPath(new URL("./extend-analysis-deps.py", import.meta.url)),
  reportFile: path.join(directory, "extra-report.json"),
  purpose: "native-analysis-extra-source-build",
  requestedBytes: 7 * 2 ** 30,
  minimumBytes: 3 * 2 ** 30,
  maxJobs: 4,
  bytesPerJob: Math.floor(1.5 * 2 ** 30),
});
console.log(JSON.stringify({ status: report.status, prefix: report.prefix, accepted: false }));
