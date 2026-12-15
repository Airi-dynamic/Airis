import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireNativeSdkSources } from "../../compiler/index/native-sdk-source-acquisition.mjs";
import { nativeBuildEnvironment } from "../../compiler/execution/native/native-build-environment.mjs";
import { preparePythonRuntime } from "../../compiler/index/python/index-python-installation.mjs";
import { runNativeSourceBuild } from "./native-build-runner.mjs";
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const directory = path.join(workspace, ".cache/toolchains/analysis-deps-local");
await acquireNativeSdkSources(workspace, "public");
const environment = await nativeBuildEnvironment(workspace, { pinnedCmake: true });
const python = await preparePythonRuntime(workspace);
environment.PATH = path.dirname(python.command) + path.delimiter + environment.PATH;
const report = await runNativeSourceBuild({
  environment,
  workspace,
  directory,
  script: fileURLToPath(new URL("./rebuild-public-sdk-headers.py", import.meta.url)),
  reportFile: path.join(directory, "public-headers-report.json"),
  purpose: "native-public-sdk-source-headers",
  requestedBytes: 2 * 2 ** 30,
  minimumBytes: 2 ** 30,
  maxJobs: 2,
  bytesPerJob: 512 * 2 ** 20,
});
console.log(JSON.stringify({ status: report.status, prefix: report.prefix, accepted: false }));
