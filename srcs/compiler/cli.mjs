#!/usr/bin/env node
// Keep bootstrap independent of project configuration and third-party dependencies.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCompilerCli } from "./execution/diagnostics.mjs";

const root = resolve(fileURLToPath(new URL("../../", import.meta.url)));
await runCompilerCli(async () => {
  const { ensureProgress } = await import("../platform/task-progress.mjs").catch(() => ({
    ensureProgress: async () => {},
  }));
  await ensureProgress(import.meta.url, "构建");
  const argv = process.argv.slice(2);
  if (argv[0] === "dev") {
    await (await import("./authoring/authoring-maintenance.mjs")).maintainAuthoring({ root });
    const { mainDev } = await import("./development/dev-server.mjs");
    await mainDev(argv.slice(1));
  } else {
    const { parseBuildOptions, requireBuildScope } = await import("./execution/build-options.mjs");
    const options = parseBuildOptions(argv);
    requireBuildScope(options);
    if (process.env.AIRI_COMMAND_INPUT_SNAPSHOT) {
      const { mainBuild, closeCompiler } = await import("./build.mjs");
      const { runOneShotBuild } = await import("./command/host/one-shot-build.mjs");
      await runOneShotBuild(mainBuild, closeCompiler, argv);
    } else {
      const { runCommandBuild } = await import("./command/command-build.mjs");
      const { prepareCommandEnvironment, prepareCommandVersion } =
        await import("./command/command-build-version.mjs");
      await runCommandBuild(argv, {
        prepare: argv.includes("--verify-only")
          ? undefined
          : async () => {
              prepareCommandEnvironment(root);
              await prepareCommandVersion(root, { authority: options.versionAuthority });
            },
      });
    }
  }
});
