import { projectRootPath } from "./project-location.mjs";
import { runCompilerCli } from "../compiler/execution/diagnostics.mjs";
import { runPublicationProcess } from "../compiler/publication/delivery/publication-process.mjs";

await runCompilerCli(async () => {
  process.exitCode = await runPublicationProcess(
    ["srcs/ops/upload_to_s3.py", "--delete-target", ...process.argv.slice(2)],
    projectRootPath,
  );
});
