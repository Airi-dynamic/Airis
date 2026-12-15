import path from "node:path";
import { fileURLToPath } from "node:url";
import { runNativeSourceBuild } from "./native-build-runner.mjs";
import { acquireLlvmSource } from "./acquire-llvm-source.mjs";
import { nativeBuildEnvironment } from "../../compiler/execution/native/native-build-environment.mjs";
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const directory = path.join(workspace, ".cache/toolchains/libclang1706-local");
const environment = await nativeBuildEnvironment(workspace);
await acquireLlvmSource(workspace, "lexical");
const report = await runNativeSourceBuild({
  workspace,
  directory,
  script: fileURLToPath(new URL("./build-lexical.py", import.meta.url)),
  reportFile: path.join(directory, "build-report.json"),
  purpose: "libclang-original-source-build",
  requestedBytes: 13 * 2 ** 30,
  minimumBytes: 5 * 2 ** 30,
  maxJobs: 6,
  bytesPerJob: 2 * 2 ** 30,
  environment,
});
console.log(
  JSON.stringify({
    status: report.status,
    librarySha256: report.librarySha256,
    bindingsSha256: report.bindingsSha256,
    directory: report.directory,
    accepted: false,
  }),
);
