import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireNativeSdkSources } from "../../compiler/index/native-sdk-source-acquisition.mjs";
import { nativeBuildEnvironment } from "../../compiler/execution/native/native-build-environment.mjs";
import { preparePythonRuntime } from "../../compiler/index/python/index-python-installation.mjs";
import { runNativeSourceBuild } from "./native-build-runner.mjs";
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const directory = path.join(workspace, ".cache/toolchains/analysis-deps-local");
await acquireNativeSdkSources(workspace, "base");
const environment = await nativeBuildEnvironment(workspace, { pinnedCmake: true });
const python = await preparePythonRuntime(workspace);
environment.PATH = path.dirname(python.command) + path.delimiter + environment.PATH;
const report = await runNativeSourceBuild({
  environment,
  workspace,
  directory,
  script: fileURLToPath(new URL("./build-analysis-deps.py", import.meta.url)),
  reportFile: path.join(directory, "build-report.json"),
  purpose: "native-analysis-dependencies-source-build",
  requestedBytes: 13 * 2 ** 30,
  minimumBytes: 5 * 2 ** 30,
  maxJobs: 6,
  bytesPerJob: 2 * 2 ** 30,
});
console.log(JSON.stringify({ status: report.status, prefix: report.prefix, accepted: false }));
