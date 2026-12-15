import path from "node:path";
import { readFile, mkdir, lstat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseManifest } from "../../scripts/review/manifest.mjs";

const execute = promisify(execFile);

/** This two-commit resource is local, immutable Git input. Its old Mac checkout
 * is not a dependency of inspection builds on a different host. */
export async function preparePlaygroundReview(root, signal) {
  const resource = path.join(root, "srcs/playground/dsl"),
    manifest = parseManifest(await readFile(path.join(resource, "review.md"), "utf8")),
    repository = path.resolve(root, manifest.repo);
  if (
    !(await lstat(repository).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    }))
  ) {
    await mkdir(path.dirname(repository), { recursive: true });
    await execute("git", ["clone", "--bare", path.join(resource, "review-source.bundle"), repository], {
      signal,
    });
  }
  for (const revision of [manifest.before, manifest.after])
    await execute("git", ["-C", repository, "cat-file", "-e", revision + "^{commit}"], { signal });
  return { repository, before: manifest.before, after: manifest.after };
}
