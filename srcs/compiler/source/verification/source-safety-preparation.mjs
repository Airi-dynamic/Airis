/** Source redactions need their pinned Git evidence even for prose-only builds. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { loadSourceSafety, sourceSafetyInput } from "./source-safety.mjs";
import { prepareProjectSources } from "../inputs/project-source-preparation.mjs";
import { withDiagnosticContext } from "../../execution/diagnostics.mjs";

export async function prepareSourceSafety(root, options) {
  try {
    // The same loader validates the policy here and in the frozen compiler.
    // Its warm result is shared with the subsequent authoring preparation.
    loadSourceSafety(root);
    return;
  } catch (error) {
    if (error.code !== "SOURCE_SAFETY_INVALID" || !error.message.endsWith(": frozen Git file unavailable"))
      throw error;
  }
  const policy = JSON.parse(sourceSafetyInput(root)),
    lock = JSON.parse(await readFile(path.join(root, "symbols.lock.json"), "utf8")),
    selected = new Set();
  for (const row of policy.redactions) {
    const project = lock.projects?.[row.project];
    if (
      typeof row.project !== "string" ||
      !project ||
      project.kind === "local" ||
      project.revision !== row.revision ||
      !/^PROJECTS\/[^/\\.][^/\\]*$/u.test(project.root ?? "")
    )
      throw Error("source safety preparation requires a declared frozen Git project");
    selected.add(row.project);
  }
  for (const id of selected) {
    try {
      await prepareProjectSources(root, id, { ...options, directOnly: true });
    } catch (error) {
      options?.signal?.throwIfAborted();
      throw withDiagnosticContext(
        new Error(`无法准备全站来源脱敏需要的固定 Git 项目 ${id}`, { cause: error }),
        {
          stage: "capture",
          code: "SOURCE_SAFETY_INPUT_UNAVAILABLE",
          project: id,
          hint: "核对上方 Git 错误。内网仓库需要有读取权限的账号及网络连接，已获授权的 SSH 中转在宿主配置的 network.sshRelay 中设置。恢复访问后重跑原命令。",
        },
      );
    }
  }
  loadSourceSafety(root);
}
