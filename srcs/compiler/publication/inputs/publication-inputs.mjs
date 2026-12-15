/** Publication observes the compiler's authenticated inputs and live module
 * closure, not unrelated tools or mutable checkouts of frozen projects. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { digest } from "../../storage/content-identity.mjs";
import { publicationClosure } from "../../storage/dependencies/algorithm-keys.mjs";
import { projectConfig, projectRootPath } from "../../../scripts/project-config.mjs";
import { readReceipt } from "../../output/transaction.mjs";

export async function publicationInputFiles(root, { cache = ".cache/site", dist = "dist" } = {}) {
  const identity = digest(path.resolve(root, dist)).slice(0, 16);
  let state;
  try {
    state = await readReceipt(path.join(root, cache, "compiler", identity, "state.json"), {
      ownershipOnly: "inputs",
    });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!state) return null;
  if (
    !/^[a-f0-9]{64}$/u.test(state.generation ?? "") ||
    !state.inputs ||
    typeof state.inputs !== "object" ||
    Array.isArray(state.inputs)
  )
    throw Error("publication input receipt is malformed");
  const files = new Set(Object.keys(state.inputs));
  const closure = await publicationClosure(root, {
    capture: async (file) => ({ bytes: await readFile(file) }),
  });
  for (const file of closure.keys()) files.add(file);
  files.add(fileURLToPath(import.meta.url));
  for (const name of ["build_stamp.py", "config.py", "upload_to_s3.py", "run_build_step.py", "version.py"])
    files.add(path.join(root, "srcs/ops", name));
  return [...files].filter((file) => path.isAbsolute(file) && file.startsWith(root + path.sep)).sort();
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(
    JSON.stringify(
      await publicationInputFiles(projectRootPath, {
        cache: projectConfig.site.buildCacheDir,
        dist: projectConfig.site.distRoot,
      }),
    ),
  );
}
