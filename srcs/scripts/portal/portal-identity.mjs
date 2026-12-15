/**
 * portal-identity —— 「本文档讲的是哪个仓库的哪一版」这唯一一个判断的实现。
 *
 * 顶栏的品牌名、点开的 GitLab 地址、显示的提交号三者同源，是因为它们描述的是
 * 同一件事。分开写必然漂移：改了一个忘了另一个，产物就会出现「写着 A 仓库、链去
 * B 仓库」这种自相矛盾的页面，而这种错在页面上看不出来。
 *
 * 解析顺序，每一步都能被配置直接推翻：
 *   品牌   collection.yaml 的 portal.brand（必填，没有默认值——名字不该被猜）
 *   仓库   portal.repository；没写时取集合唯一的远程 source
 *   提交   portal.revision；没写时按仓库反查 config/resources/sources/*.yaml 的 checkout，
 *          再退到本项目仓库（site.portal.repository）的 projectHead
 *
 * 本模块只有纯函数、不碰 IO：读 sources 注册表与 projectHead 是 config-loader
 * 的事。它的输出会被渲染闭包（DocLayout.astro）消费，所以不许出现时钟、随机数、
 * git 调用或未登记的环境变量——projectHead 由 config-loader 在构建前从 Git 推导，
 * 写进被忽略的 config/version.local.json 随冻结输入走，渲染期只读文件。
 */

const DEFAULT_REPOSITORY_HOST = "https://github.com";

/** GitLab 仓库标识：scp 形式、http(s) 形式，或直接写 group/repo，都归一成 group/repo。 */
export function repositoryPath(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let text = value.trim();
  const scp = /^[^@\s/]+@[^:/\s]+:(.+)$/u.exec(text);
  if (scp) text = scp[1];
  else if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(text)) {
    try {
      text = new URL(text).pathname;
    } catch {
      return null;
    }
  }
  text = text
    .replace(/^\/+/u, "")
    .replace(/\/+$/u, "")
    .replace(/\.git$/u, "");
  if (!text) return null;
  const parts = text.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return parts.join("/");
}

/** 仓库的网页地址；解析不出仓库路径时返回 null。 */
export function repositoryWebUrl(value) {
  const path = repositoryPath(value);
  if (!path) return null;
  const scp = /^[^@\s/]+@([^:/\s]+):/u.exec(value);
  if (scp) return `https://${scp[1]}/${path}`;
  if (URL.canParse(value)) {
    const address = new URL(value);
    return `https://${address.hostname}/${path}`;
  }
  return `${DEFAULT_REPOSITORY_HOST}/${path}`;
}

/**
 * 解析一个集合（或站点根）的顶栏身份。
 *
 * registry 是 config/resources/sources/ 的查询表，每项形如 { repository, checkout }；
 * 传空数组表示「没有钉住的远程仓库」。返回 `{ identity, errors }` 而不是抛异常：
 * 调用方是配置加载器，它手上才有出错文件的路径，只有它能给出带行列号的报错。
 * identity 只在 errors 为空时可用。
 */
export function resolvePortalIdentity({
  brand,
  repository,
  revision,
  sources = [],
  registry = [],
  projectRepository,
  projectHead,
}) {
  const errors = [];
  const name = typeof brand === "string" ? brand.trim() : "";
  if (!name) errors.push("portal.brand 必须是非空字符串：顶栏显示的名字由集合自己声明，不设默认值");

  const remote = sources.filter((source) => source.kind !== "local" && source.url);
  let declared = typeof repository === "string" && repository.trim() ? repository.trim() : null;
  if (!declared) {
    if (remote.length === 1) declared = remote[0].url;
    else
      errors.push(`portal.repository 必须显式声明：该集合有 ${remote.length} 个候选仓库，自动选定必然是猜的`);
  }
  const repoPath = declared ? repositoryPath(declared) : null;
  if (declared && !repoPath) errors.push(`portal.repository 不是可解析的仓库地址: ${declared}`);

  const declaredRevision = typeof revision === "string" && revision.trim() ? revision.trim() : null;
  if (declaredRevision && !/^[0-9a-f]{7,64}$/u.test(declaredRevision))
    errors.push(`portal.revision 必须是提交号: ${declaredRevision}`);
  let commit = declaredRevision && /^[0-9a-f]{7,64}$/u.test(declaredRevision) ? declaredRevision : null;
  let live = false;
  if (!commit && repoPath) {
    const selected = remote.filter((source) => repositoryPath(source.url) === repoPath);
    const match = registry.find((entry) => entry.repository === repoPath);
    if (selected.length === 1 && (selected[0].revision ?? selected[0].checkout))
      commit = selected[0].revision ?? selected[0].checkout;
    else if (match?.checkout) commit = match.checkout;
    else if (projectRepository && repositoryPath(projectRepository) === repoPath) {
      // 本项目仓库没有钉住的 checkout —— 它正在被构建，HEAD 就是它的版本。
      // 源码树导出（没有 .git）时 projectHead 为空，此时宁可少显示一段，
      // 也不要编一个提交号出来。
      commit = projectHead || null;
      live = Boolean(projectHead);
    } else {
      errors.push(
        `无法为仓库 ${repoPath} 解析提交号：它既不在 config/resources/sources/ 的钉住列表里，也不是本项目仓库`,
      );
    }
  }

  return {
    identity: repoPath
      ? {
          brand: name,
          repository: repoPath,
          repositoryUrl: repositoryWebUrl(repoPath),
          revision: commit ?? "",
          ...(live ? { live: true } : {}),
        }
      : null,
    errors,
  };
}

/** 提交号在页面上的显示形式；长度按 collections.commitAbbrevLen 截断。 */
export function abbreviateRevision(revision, length = 8) {
  const text = typeof revision === "string" ? revision : "";
  return text.slice(0, length);
}

/**
 * 顶栏要渲染的三个字符串。
 *
 * 标签在配置期算好、随产物走，渲染期不再做拼接：Astro 与 React 两条渲染路径
 * 各自拼一次的话，「仓库@提交」这个格式就有了两个实现。
 *
 * 这里描述被解读的仓库。阅读器单独显示文档与集合的交付版本。
 */
export function identityLabels(identity, abbrevLen = 8) {
  const repository = identity?.repository ?? "";
  const url = identity?.repositoryUrl;
  const history = url ? url + (url.startsWith("https://github.com/") ? "/commits" : "/-/commits") : "";
  /* 本项目仓库的 HEAD 随每次提交改变。这类身份只渲染仓库部分，
     避免提交号进入逐页、搜索与 CLI 的缓存键。 */
  if (identity?.live)
    return {
      brandName: identity.brand ?? "",
      brandUrl: identity.repositoryUrl ?? "",
      historyUrl: history,
      originTag: repository,
      liveRevision: true,
    };
  const revision = abbreviateRevision(identity?.revision, abbrevLen);
  return {
    brandName: identity?.brand ?? "",
    brandUrl: identity?.repositoryUrl ?? "",
    historyUrl:
      history && identity?.revision ? history + "/" + encodeURIComponent(identity.revision) : history,
    /* 提交号可能解析不出（源码树导出的本项目仓库没有 HEAD）。少了它也要能读：
       宁可只显示仓库名，也不要显示一个编出来的提交号。 */
    originTag: revision ? `${repository}@${revision}` : repository,
  };
}
