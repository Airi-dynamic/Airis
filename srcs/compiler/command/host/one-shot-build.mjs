/** A CLI owns one compiler lifetime. Resident hosts call mainBuild/buildProject
 * directly and keep their deferred audits; a one-shot must join cancellation
 * before exit so PRE never waits for successful background quality completion. */
import { finishWithCleanup } from "../../execution/diagnostics.mjs";
export async function runOneShotBuild(mainBuild, closeCompiler, argv) {
  let primary;
  try {
    return await mainBuild(argv);
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    await finishWithCleanup(primary, [() => closeCompiler()]);
  }
}
