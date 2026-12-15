import path from "node:path";
import { fileURLToPath } from "node:url";
import { runNativeSourceBuild } from "./native-build-runner.mjs";
import { acquireOriginalSource } from "../../compiler/source/inputs/original-source-acquisition.mjs";
import { prepareGoSdkInstallation } from "../../compiler/index/go/index-go-sdk-installation.mjs";
import { downloadEnvironment } from "../../platform/download-environment.mjs";
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
await acquireOriginalSource(workspace, {
  name: "go1.23.4.src.tar.gz",
  url: "https://go.dev/dl/go1.23.4.src.tar.gz",
  sha256: "ad345ac421e90814293a9699cca19dd5238251c3f687980bbcae28495b263531",
});
const directory = path.join(workspace, ".cache/toolchains/go1234-local");
const bootstrap = await prepareGoSdkInstallation(workspace);
const report = await runNativeSourceBuild({
  workspace,
  directory,
  script: fileURLToPath(new URL("./build-go-service.py", import.meta.url)),
  reportFile: path.join(directory, "build-report.json"),
  purpose: "go-service-original-source-build",
  requestedBytes: 7 * 2 ** 30,
  minimumBytes: 3 * 2 ** 30,
  maxJobs: 4,
  bytesPerJob: Math.floor(1.5 * 2 ** 30),
  environment: {
    ...(await downloadEnvironment()),
    PATH: path.dirname(bootstrap.command) + path.delimiter + process.env.PATH,
  },
});
console.log(
  JSON.stringify({ status: report.status, sdkRoot: report.sdkRoot, server: report.server, accepted: false }),
);
