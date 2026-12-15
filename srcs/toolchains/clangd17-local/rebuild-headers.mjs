/** Restore the original archives and build only the locked installed headers. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireNativeSdkSources } from "../../compiler/index/native-sdk-source-acquisition.mjs";
import { nativeBuildEnvironment } from "../../compiler/execution/native/native-build-environment.mjs";
import { preparePythonRuntime } from "../../compiler/index/python/index-python-installation.mjs";
import { runNativeSourceBuild } from "./native-build-runner.mjs";
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const directory = path.join(workspace, ".cache/toolchains/native-inputs");
await acquireNativeSdkSources(workspace, "headers");
const environment = await nativeBuildEnvironment(workspace, { pinnedCmake: true });
const python = await preparePythonRuntime(workspace);
environment.PATH = path.dirname(python.command) + path.delimiter + environment.PATH;
const report = await runNativeSourceBuild({
  environment,
  workspace,
  directory,
  script: fileURLToPath(new URL("./regenerate-headers.py", import.meta.url)),
  reportFile: path.join(directory, "headers-report.json"),
  purpose: "native-header-source-rebuild",
  requestedBytes: 5 * 2 ** 30,
  minimumBytes: 2 * 2 ** 30,
});
console.log(
  JSON.stringify({
    status: report.status,
    files: report.files,
    bytes: report.bytes,
    directory: report.directory,
    accepted: false,
  }),
);
