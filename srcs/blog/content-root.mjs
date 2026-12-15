import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";

async function statIfPresent(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

export async function blogContentRoot(workspace, requested, { create = false } = {}) {
  const parent = await realpath(path.dirname(requested)).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    throw Error(`找不到博客目录的上一级：${path.dirname(requested)}。请检查博客配置中的 contentDir。`);
  });
  const root = path.join(parent, path.basename(requested));
  const repository = await realpath(workspace);
  if (
    root === repository ||
    root.startsWith(path.join(repository, path.sep)) ||
    repository.startsWith(path.join(root, path.sep))
  )
    throw Error("博客稿源必须位于 Docs 工作区之外的独立目录");

  if (create)
    await mkdir(root, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  const info = await statIfPresent(root);
  if (!info) throw Error(`找不到博客内容目录：${root}。请检查博客配置中的 contentDir。`);
  if (!info.isDirectory()) throw Error(`博客内容目录必须是实际目录：${root}`);
  for (const name of ["drafts", "posts", "archive", "assets"]) {
    const directory = path.join(root, name);
    const entry = await statIfPresent(directory);
    if (entry && !entry.isDirectory()) throw Error(`博客内容子目录必须是实际目录：${directory}`);
  }
  return root;
}
