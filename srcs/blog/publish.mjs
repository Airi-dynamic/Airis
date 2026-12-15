import { execFile } from "node:child_process";
import { cp, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { registeredFramework } from "../scripts/config-runtime.mjs";
import { BlogPrivacyError } from "./privacy.mjs";

const run = promisify(execFile);
export function pagesRepository(value) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9_.-]+$/iu.test(value) || /\/\.{1,2}$/u.test(value))
    throw Error("请指定独立的 GitHub Pages 仓库，例如 PAGES_REPO=帐号/blog");
  return `https://github.com/${value}.git`;
}

export async function pagesDestination(workspace, config) {
  const repository = pagesRepository(config?.repository);
  const branch = config.branch ?? "gh-pages";
  if (typeof branch !== "string" || branch.startsWith("-")) throw Error("pages.branch 应为 Git 分支名");
  await run("git", ["check-ref-format", `refs/heads/${branch}`]).catch((cause) => {
    throw Error("pages.branch 应为 Git 分支名", { cause });
  });
  // A private projection has no Git directory. Both owners of a registered
  // site are source repositories, including when their remotes differ.
  const registration = registeredFramework(workspace);
  await checkPagesDestination(registration?.framework ?? workspace, repository);
  if (registration?.site) await checkPagesDestination(registration.site, repository);
  return { repository, branch };
}

function githubRepositoryId(value, secure = false) {
  const scp = /^[^@\s]+@(?:ssh\.)?github\.com:(.+)$/iu.exec(value);
  let name = scp?.[1];
  if (!name) {
    try {
      const url = new URL(value);
      if (secure && url.protocol !== "https:" && url.protocol !== "ssh:") return null;
      if (url.hostname === "github.com" || url.hostname === "ssh.github.com") name = url.pathname.slice(1);
    } catch {
      return null;
    }
  }
  return (
    name
      ?.replace(/\/$/u, "")
      .replace(/\.git$/iu, "")
      .toLowerCase() ?? null
  );
}

export async function checkPagesDestination(sourceRoot, repository) {
  const { stdout } = await run(
    "git",
    ["config", "--local", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"],
    {
      cwd: sourceRoot,
    },
  ).catch((error) => {
    if (error.code === 1) return { stdout: "" };
    throw error;
  });
  const intended = githubRepositoryId(repository);
  for (const line of stdout.trim().split("\n")) {
    const url = line.slice(line.indexOf(" ") + 1);
    if (intended === githubRepositoryId(url))
      throw new BlogPrivacyError("PAGES_REPO 指向 Docs 已配置的远程仓库");
  }
}

export async function publishBlog(site, checkout, { repository, branch: name }) {
  const branch = `refs/heads/${name}`;
  await cp(site, checkout, { recursive: true });
  const env = { ...process.env };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
  ])
    delete env[name];
  const git = async (...args) => {
    try {
      return await run("git", args, { cwd: checkout, env });
    } catch (error) {
      console.error(error.stderr?.trim() || error.message);
      throw error;
    }
  };

  await git("init", "--quiet", `--initial-branch=${name}`);
  await git("remote", "add", "pages", repository);
  const intended = githubRepositoryId(repository);
  for (const args of [[], ["--push"]]) {
    const { stdout } = await git("remote", "get-url", ...args, "pages");
    if (githubRepositoryId(stdout.trim(), true) !== intended)
      throw new BlogPrivacyError("Git URL 重写指向另一仓库");
  }
  const remote = await git("ls-remote", "--heads", "pages", branch);
  let previousTree;
  if (remote.stdout.trim()) {
    await git("fetch", "--quiet", "--depth=1", "--no-tags", "pages", branch);
    // Keep only the compiled site's files in the worktree. The parent commit
    // preserves Pages history, and staging records retired shards as deletions.
    await git("reset", "--soft", "FETCH_HEAD");
    previousTree = (await git("rev-parse", "HEAD^{tree}")).stdout;
    const entry = await git("ls-tree", "HEAD", "--", "CNAME");
    if (entry.stdout) {
      const { stdout } = await git("show", "HEAD:CNAME");
      const domain = stdout.trim();
      if (
        !/^(?=.{1,253}$)(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/iu.test(
          domain,
        )
      )
        throw Error(`${name} 的 CNAME 必须包含一个域名`);
      await writeFile(`${checkout}/CNAME`, `${domain}\n`, { flag: "wx" });
    }
  }
  await git("add", "--all", "--force");
  const { stdout: tree } = await git("write-tree");
  if (tree !== previousTree) {
    // Keep the public commit identity independent of the Docs checkout.
    const { stdout } = await run("gh", ["api", "--hostname", "github.com", "user"], {
      cwd: checkout,
      env,
    }).catch((error) => {
      throw Error("请先运行 gh auth login --hostname github.com，为博客发布取得 GitHub 提交身份", {
        cause: error,
      });
    });
    const { id, login } = JSON.parse(stdout);
    if (!Number.isSafeInteger(id) || id < 1 || !/^[a-z\d]+(?:-[a-z\d]+)*$/iu.test(login ?? ""))
      throw Error("GitHub 提交身份无效");
    await git(
      "-c",
      `user.name=${login}`,
      "-c",
      `user.email=${id}+${login}@users.noreply.github.com`,
      "commit",
      "--quiet",
      "-m",
      "Publish blog",
    );
    await git("push", "pages", `HEAD:${branch}`);
    console.log(`博客静态产物已推送到 GitHub Pages 的 ${name} 分支。`);
  } else console.log("GitHub Pages 上的博客产物与本次构建相同。");
}
