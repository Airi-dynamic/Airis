import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hasPlaceholderExplanation } from "./code-annotations.mjs";

// These are candidates for human review, not an automatic semantic verdict.
const COMMENT_CANDIDATE = /(?:\/\/|\/\*|\*\/|<!--|(?:^|\s)#|(?:^|\s)--\s)/u;
export function parseAddedComments(diff) {
  const changes = [];
  let file = null,
    line = 0,
    inHunk = false;
  for (const row of diff.split("\n")) {
    if (row.startsWith("diff --git ")) {
      file = null;
      inHunk = false;
      continue;
    }
    if (row.startsWith("+++ ")) {
      file = row.startsWith("+++ b/") ? row.slice(6).replace(/\t$/u, "") : null;
      continue;
    }
    if (row.startsWith("@@")) {
      line = Number(/\+(\d+)/u.exec(row)?.[1] ?? 0);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (row.startsWith("+")) {
      const text = row.slice(1);
      if (file && COMMENT_CANDIDATE.test(text))
        changes.push({ file, line, text, knownPlaceholder: hasPlaceholderExplanation(text) });
      line++;
    } else if (row.startsWith(" ")) line++;
  }
  return changes;
}

export function auditCommentChanges(root, { paths = [] } = {}) {
  const git = (args) =>
    execFileSync("git", ["-c", "core.quotepath=false", "--literal-pathspecs", ...args], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
  const surfaces = {};
  // Do not limit to src: staged annotation changes can also live in examples,
  // repository conventions, compiler modules, tests or maintenance skills.
  for (const [surface, flags] of [
    ["staged", ["--cached"]],
    ["unstaged", []],
  ])
    surfaces[surface] = parseAddedComments(
      git(["diff", ...flags, "--relative", "--no-ext-diff", "--unified=0", "--", ...paths]),
    );
  surfaces.untracked = [];
  for (const file of git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths])
    .split("\0")
    .filter(Boolean)) {
    if (
      !/\.(?:md|mdx|mjs|js|ts|tsx|jsx|py|go|c|cc|cpp|h|hpp|java|sh|yaml|yml|xml|jsonc|json5|properties|ini)$/iu.test(
        file,
      )
    )
      continue;
    if (file.startsWith("reports/")) continue; // generated evidence is not authored commentary
    const absolute = path.join(root, file);
    if (fs.statSync(absolute).size > 8 * 1024 * 1024) continue;
    fs.readFileSync(absolute, "utf8")
      .split("\n")
      .forEach((text, index) => {
        if (COMMENT_CANDIDATE.test(text))
          surfaces.untracked.push({
            file,
            line: index + 1,
            text,
            knownPlaceholder: hasPlaceholderExplanation(text),
          });
      });
  }
  return surfaces;
}
