/** Prepare the human framework review document from docs-owned source text.
 * C's framework entry can call this producer; no old src/test sample is used. */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { prepareManifest } from "../../../scripts/review/manifest-prepare.mjs";
import { digest } from "../../../scripts/review/manifest.mjs";

const resource = path.dirname(fileURLToPath(import.meta.url));

export async function prepareFrameworkReview(cacheDirectory, documentPath) {
  const cache = path.resolve(cacheDirectory),
    repo = path.join(cache, "repository.git");
  await fs.mkdir(cache, { recursive: true });
  execFileSync("git", ["init", "--bare", "--object-format=sha1", repo], {
    stdio: "ignore",
  });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Airi docs fixture",
    GIT_AUTHOR_EMAIL: "docs-fixture@localhost",
    GIT_COMMITTER_NAME: "Airi docs fixture",
    GIT_COMMITTER_EMAIL: "docs-fixture@localhost",
    GIT_AUTHOR_DATE: "2026-10-28T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-10-28T00:00:00Z",
  };
  const git = (args, input) =>
    execFileSync("git", ["--git-dir=" + repo, ...args], { input, env })
      .toString()
      .trim();
  const beforeText = await fs.readFile(
      path.join(resource, "review-before.cpp"),
      "utf8",
    ),
    afterText = await fs.readFile(
      path.join(resource, "review-after.cpp"),
      "utf8",
    );
  const commit = (text, parent, label) => {
    const blob = git(["hash-object", "-w", "--stdin"], text),
      tree = git(["mktree"], `100644 blob ${blob}\tinspection.cpp\n`),
      ref = git(
        ["commit-tree", tree, ...(parent ? ["-p", parent] : [])],
        label + "\n",
      );
    git(["update-ref", `refs/heads/${label}`, ref]);
    return ref;
  };
  const before = commit(beforeText, null, "before"),
    after = commit(afterText, before, "after");
  const manifestPath = path.join(
    cache,
    `manifest-${digest(repo + before + after)}.json`,
  );
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    manifest = prepareManifest({
      repo,
      before,
      after,
      paths: ["inspection.cpp"],
      context: ["inspection.cpp"],
    });
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
  }
  const template = await fs.readFile(
    path.join(resource, "review.md.in"),
    "utf8",
  );
  const markdown = template
    .replace(
      "@@AIRIREVIEW@@",
      `<!-- airi-review: ${JSON.stringify(manifest)} -->`,
    )
    .replace("@@BEFORE@@", beforeText.replace(/\n$/u, ""))
    .replace("@@AFTER@@", afterText.replace(/\n$/u, ""))
    .replace("@@AFTER_SOURCE@@", afterText.replace(/\n$/u, ""));
  await fs.mkdir(path.dirname(documentPath), { recursive: true });
  await fs.writeFile(documentPath, markdown);
  return { documentPath, repo, before, after };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  process.stdout.write(
    JSON.stringify(
      await prepareFrameworkReview(process.argv[2], process.argv[3]),
    ) + "\n",
  );
