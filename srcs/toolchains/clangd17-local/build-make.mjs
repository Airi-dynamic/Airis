import path from "node:path";
import { fileURLToPath } from "node:url";
import { runNativeSourceBuild } from "./native-build-runner.mjs";
import { acquireOriginalSource } from "../../compiler/source/inputs/original-source-acquisition.mjs";
import { preparePythonRuntime } from "../../compiler/index/python/index-python-installation.mjs";
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
await acquireOriginalSource(workspace, {
  name: "make-4.1-original.tar.gz",
  url: "https://ftp.gnu.org/gnu/make/make-4.1.tar.gz",
  sha256: "9fc7a9783d3d2ea002aa1348f851875a2636116c433677453cc1d1acc3fc4d55",
});
const directory = path.join(workspace, ".cache/toolchains/make41-local");
const python = await preparePythonRuntime(workspace);
const report = await runNativeSourceBuild({
  environment: { ...process.env, PATH: path.dirname(python.command) + path.delimiter + process.env.PATH },
  workspace,
  directory,
  script: fileURLToPath(new URL("./build-make.py", import.meta.url)),
  reportFile: path.join(directory, "build-report.json"),
  purpose: "make-original-source-build",
  requestedBytes: 2 * 2 ** 30,
  minimumBytes: 2 ** 30,
  maxJobs: 2,
  bytesPerJob: 2 ** 29,
});
console.log(
  JSON.stringify({ status: report.status, command: report.command, sha256: report.sha256, accepted: false }),
);
