import { dslNames } from "../../../shared/dsl/dsl-names.mjs";
import {
  DslInspectionModel,
  dslInspectionScopeFromRoute,
  type DslInspectionRecord,
  type DslInspectionScope,
} from "./dsl-inspection-model";
import {
  DslInspectionProgress,
  forkPrivateDslInspection,
  type HiddenDslInspection,
} from "./dsl-inspection-progress";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import { activeReadingSurface } from "../../reader/reader-surface";
import { currentReadingProjection } from "../../reading/windows/reading-projection";

/** The public reader supplies its own prepare/commit and address navigation.
 * Controls never remove article nodes or build a separate scrolling surface. */
export type DslInspectionActions = {
  project(scope: DslInspectionScope, progress: DslInspectionProgress, signal: AbortSignal): Promise<void>;
  reveal(member: Pick<DslInspectionRecord, "source" | "key">, signal: AbortSignal): Promise<void>;
};

const button = (text: string) => {
  const value = document.createElement("button");
  value.type = "button";
  value.textContent = text;
  return value;
};
const option = (value: string, text: string) => new Option(text, value);
const label = (text: string, control: HTMLElement) => {
  const value = document.createElement("label");
  value.append(text, control);
  return value;
};

/** Call before the reader's initial transaction and abort with its lifetime.
 * The mount and current modal page are constant-sized; only the active native
 * window's inspection buttons are observed through one delegated listener. */
export function mountDslInspectionControls({
  model,
  progress,
  actions,
  signal,
}: {
  model: DslInspectionModel;
  progress: DslInspectionProgress;
  actions: DslInspectionActions;
  signal: AbortSignal;
}) {
  signal.throwIfAborted();
  const root = document.createElement("aside"),
    details = document.createElement("details"),
    summary = document.createElement("summary"),
    panel = document.createElement("div"),
    type = document.createElement("select"),
    lane = document.createElement("select"),
    name = document.createElement("input"),
    saveName = button("保存名称"),
    trash = button("回收站"),
    profiles = button("检查记录"),
    openScope = document.createElement("a"),
    status = document.createElement("output"),
    retry = button("重试显示"),
    modal = document.createElement("dialog"),
    modalTitle = document.createElement("h2"),
    modalClose = button("关闭"),
    modalRows = document.createElement("div"),
    modalNext = button("下一页"),
    modalStatus = document.createElement("output");
  root.className = "dsl-inspection-controls";
  root.setAttribute("aria-label", "DSL 集中检查");
  root.setAttribute("data-search-ignore", "");
  root.dataset.readerSurface = "document";
  summary.textContent = `DSL 检查 · ${model.manifest.root.count.toLocaleString()} 块`;
  panel.className = "dsl-inspection-panel";
  type.setAttribute("aria-label", "DSL 类型");
  lane.setAttribute("aria-label", "检查分工");
  type.append(option("", "全部类型"));
  for (const [key, count] of Object.entries(model.manifest.counts).sort(([a], [b]) => a.localeCompare(b)))
    type.append(option(key, `${dslNames[key] ?? key} · ${count.toLocaleString()}`));
  lane.append(option("", "全部分工"));
  for (let index = 0; index < 16; index++) lane.append(option(String(index), `分工 ${index + 1} / 16`));
  const readScopeControls = (route = location.href) => {
    const scope = dslInspectionScopeFromRoute(model.manifest, route);
    type.value = scope.types[0] ?? "";
    lane.value = scope.lanes.length ? String(scope.lanes[0]) : "";
    return scope;
  };
  const initialScope = readScopeControls();
  openScope.textContent = "此范围的新检查";
  openScope.target = "_blank";
  openScope.rel = "noopener";
  name.type = "text";
  name.maxLength = 120;
  name.setAttribute("aria-label", "本标签页的检查记录名称");
  name.placeholder = "本标签页的检查记录名称";
  status.setAttribute("role", "status");
  modalStatus.setAttribute("role", "status");
  retry.hidden = true;
  const profileLine = document.createElement("div"),
    scopeLine = document.createElement("div"),
    hint = document.createElement("p");
  profileLine.className = scopeLine.className = "dsl-inspection-line";
  profileLine.append(name, saveName, profiles);
  scopeLine.append(label("类型", type), label("分工", lane), trash, openScope);
  hint.textContent =
    "沿正文连续滚动检查。隐藏会保存到本标签页的检查记录，可从回收站恢复；其它标签页的记录独立。";
  panel.append(scopeLine, profileLine, hint, status, retry);
  details.append(summary, panel);
  modal.className = "dsl-inspection-dialog";
  const modalHead = document.createElement("div");
  modalHead.className = "dsl-inspection-line";
  modalHead.append(modalTitle, modalClose);
  modal.append(modalHead, modalStatus, modalRows, modalNext);
  root.append(details, modal);
  // Keep the scope picker and trash reachable before a long virtual article.
  const skip = document.querySelector(".reader-skip-to-content");
  if (skip) skip.after(root);
  else document.body.prepend(root);
  const updateSurface = () => {
    root.hidden = activeReadingSurface() !== "document";
    if (root.hidden && modal.open) modal.close();
  };
  addEventListener("airi:reader-surface", updateSurface, { signal });
  updateSurface();

  let scope: DslInspectionScope = initialScope,
    currentProgress = progress,
    projection: AbortController | undefined,
    committedScope: string | undefined,
    projectionFailure: string | undefined,
    modalRead: AbortController | undefined,
    mutation = Promise.resolve();
  const childSignal = () => {
    const next = new AbortController();
    const abort = () => next.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    next.signal.addEventListener("abort", () => signal.removeEventListener("abort", abort), { once: true });
    return next;
  };
  const downloads = new Map<string, number>();
  const releaseDownload = (url: string) => {
    const timer = downloads.get(url);
    if (timer !== undefined) clearTimeout(timer);
    downloads.delete(url);
    URL.revokeObjectURL(url);
  };
  const fail = (error: unknown, target = status) => {
    const message = error instanceof Error ? error.message : String(error);
    if (!signal.aborted) target.textContent = message;
    return message;
  };
  const describeScope = () => {
    const count = model.manifest.groups.reduce(
      (total, group) =>
        total +
        ((!scope.types.length || scope.types.includes(group.type)) &&
        (!scope.lanes.length || scope.lanes.includes(group.lane))
          ? group.to - group.from
          : 0),
      0,
    );
    if (!count) {
      details.open = true;
      status.textContent = "当前范围没有匹配的块。请选择其他类型或分工。";
    } else if (currentReadingProjection()?.root.extent === 0) {
      details.open = true;
      status.textContent = "当前范围没有可见内容。可从回收站恢复已隐藏的块，或切换检查范围。";
    } else status.textContent = `当前范围 ${count.toLocaleString()} 块 · 已隐藏内容从回收站恢复`;
  };
  const project = async () => {
    projection?.abort();
    const request = (projection = childSignal()),
      requestedScope = scope;
    projectionFailure = undefined;
    status.textContent = "正在准备检查范围…";
    retry.hidden = true;
    try {
      await actions.project(requestedScope, currentProgress, request.signal);
      if (request.signal.aborted) return false;
      committedScope = JSON.stringify(requestedScope);
      describeScope();
      return true;
    } catch (error) {
      if (request.signal.aborted) return false;
      projectionFailure = fail(error);
      retry.hidden = false;
      details.open = true;
      return false;
    }
  };
  const updateScopeLink = (replace = true) => {
    const url = new URL(location.href);
    for (const [key, value] of [
      ["inspection-type", type.value],
      ["inspection-lane", lane.value ? String(Number(lane.value) + 1) : ""],
    ]) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    if (replace) history.replaceState(history.state, "", url);
    url.hash = "";
    openScope.href = url.href;
  };
  updateScopeLink();
  addEventListener(
    "popstate",
    () => {
      projection?.abort();
      scope = readScopeControls();
      updateScopeLink(false);
      // A route is a request, not proof that its body projection committed.
      // Native history notifies restoreScope after its transaction; compatible
      // pages retain the actual capability failure instead of claiming a count.
      if (projectionFailure !== undefined) fail(projectionFailure);
      else if (JSON.stringify(scope) === committedScope) describeScope();
      else {
        status.textContent = "正在恢复检查范围…";
        retry.hidden = false;
      }
    },
    { signal },
  );
  const changeScope = () => {
    scope = { types: type.value ? [type.value] : [], lanes: lane.value ? [Number(lane.value)] : [] };
    updateScopeLink();
    void project();
  };
  type.addEventListener("change", changeScope, { signal });
  lane.addEventListener("change", changeScope, { signal });
  retry.addEventListener("click", () => void project(), { signal });
  const mutate = (run: () => Promise<void>) => {
    mutation = mutation.then(run).catch((error) => {
      fail(error);
    });
    return mutation;
  };
  saveName.addEventListener(
    "click",
    () =>
      void mutate(async () => {
        await currentProgress.register(name.value.trim() || "检查 " + currentProgress.id.slice(0, 8), signal);
        status.textContent = "检查记录名称已保存";
      }),
    { signal },
  );
  void currentProgress
    .profile(signal)
    .then((profile) => {
      name.value = profile?.name ?? "";
    })
    .catch((error) => fail(error));

  const openModal = (title: string) => {
    modalRead?.abort();
    const request = (modalRead = childSignal());
    modalTitle.textContent = title;
    modal.setAttribute("aria-label", title);
    modalRows.replaceChildren();
    modalStatus.textContent = "正在读取…";
    modalNext.hidden = true;
    modalNext.onclick = null;
    if (!modal.open) modal.showModal();
    return request.signal;
  };
  modalClose.addEventListener("click", () => modal.close(), { signal });
  modal.addEventListener(
    "close",
    () => {
      modalRead?.abort();
      modalRows.replaceChildren();
    },
    { signal },
  );
  const trashPage = async (after?: string) => {
    const readSignal = openModal("已隐藏的 DSL");
    try {
      const page = await currentProgress.trashPage(readSignal, { type: type.value || undefined, after }),
        records = await model.getMany(
          page.records.map((row) => row.key),
          readSignal,
        );
      readSignal.throwIfAborted();
      for (const hidden of page.records) {
        const row = document.createElement("div"),
          title = document.createElement("span"),
          restore = button("恢复");
        row.className = "dsl-inspection-row";
        title.textContent = `${dslNames[hidden.type] ?? hidden.type} · ${hidden.key.slice(0, 12)}`;
        row.setAttribute("role", "group");
        row.setAttribute("aria-label", title.textContent);
        row.append(title, restore);
        const record = records.get(hidden.key);
        if (record) {
          const reveal = button("恢复并定位"),
            preview = document.createElement("pre");
          preview.className = "dsl-inspection-preview";
          preview.setAttribute("aria-label", "原文片段");
          preview.textContent = "正在读取原文片段…";
          reveal.addEventListener("click", () => void restoreHidden(hidden, record), { signal: readSignal });
          row.append(reveal, preview);
          void model.preview(record, readSignal).then(
            (text) => {
              if (!readSignal.aborted) preview.textContent = text;
            },
            (error) => {
              if (!readSignal.aborted)
                preview.textContent = error instanceof Error ? error.message : String(error);
            },
          );
        } else {
          title.append(" · 当前构建已无此块");
        }
        restore.addEventListener("click", () => void restoreHidden(hidden), { signal: readSignal });
        modalRows.append(row);
      }
      modalStatus.textContent = page.records.length
        ? "每页最多 24 条；历史构建中的记录仍保留。"
        : "此范围没有已隐藏的块。";
      modalNext.hidden = !page.next;
      modalNext.onclick = page.next ? () => void trashPage(page.next ?? undefined) : null;
    } catch (error) {
      if (!readSignal.aborted) fail(error, modalStatus);
    }
  };
  const restoreHidden = (hidden: HiddenDslInspection, member?: DslInspectionRecord) =>
    mutate(async () => {
      await currentProgress.restore(hidden, signal);
      if (member && scope.lanes.length && !scope.lanes.includes(member.lane)) {
        lane.value = "";
        scope = { ...scope, lanes: [] };
      }
      if (member && scope.types.length && !scope.types.includes(member.type)) {
        type.value = "";
        scope = { ...scope, types: [] };
      }
      updateScopeLink();
      const preparation = project(),
        navigationSignal = projection!.signal,
        ready = await preparation;
      if (!ready || navigationSignal.aborted) return;
      if (member) {
        modal.close();
        // The restored record may belong to another lane. Revealing an address
        // is the reader's navigation transaction, not scrollIntoView on stale DOM.
        try {
          await actions.reveal({ source: member.source, key: member.key }, navigationSignal);
          if (!navigationSignal.aborted && document.activeElement === trash) {
            document
              .querySelector<HTMLButtonElement>(`[data-dsl-inspection-hide="${CSS.escape(member.key)}"]`)
              ?.focus({ preventScroll: true });
          }
        } catch (error) {
          if (!navigationSignal.aborted) throw error;
        }
      } else await trashPage();
    });
  trash.addEventListener("click", () => void trashPage(), { signal });
  const profilesPage = async (after?: string) => {
    const readSignal = openModal("检查记录");
    try {
      const page = await currentProgress.profilePage(readSignal, after);
      readSignal.throwIfAborted();
      for (const profile of page.records) {
        const row = document.createElement("div"),
          text = document.createElement("span"),
          fork = button(profile.id === currentProgress.id ? "当前记录" : "复制到本标签页");
        row.className = "dsl-inspection-row";
        text.textContent = `${profile.name} · ${profile.id.slice(0, 8)}`;
        fork.disabled = profile.id === currentProgress.id;
        fork.addEventListener(
          "click",
          () =>
            void mutate(async () => {
              const source = new DslInspectionProgress(model.manifest.dataset, profile.id);
              const next = await forkPrivateDslInspection(source, signal);
              projection?.abort();
              currentProgress.release();
              currentProgress = next;
              name.value = (await currentProgress.profile(signal))?.name ?? "";
              modal.close();
              await project();
            }),
          { signal: readSignal },
        );
        row.append(text, fork);
        modalRows.append(row);
      }
      modalStatus.textContent = "复制的是该记录此刻的快照；后续检查各自保存。";
      modalNext.hidden = !page.next;
      modalNext.onclick = page.next ? () => void profilesPage(page.next ?? undefined) : null;
    } catch (error) {
      if (!readSignal.aborted) fail(error, modalStatus);
    }
  };
  profiles.addEventListener("click", () => void profilesPage(), { signal });
  document.addEventListener(
    "click",
    (event) => {
      const target =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>(
              "[data-dsl-inspection-hide],[data-dsl-inspection-original],[data-dsl-inspection-return]",
            )
          : null;
      if (!target) return;
      const key =
        target.dataset.dslInspectionHide ??
        target.dataset.dslInspectionOriginal ??
        target.dataset.dslInspectionReturn;
      if (!key) return;
      event.preventDefault();
      void mutate(async () => {
        const record = await model.get(key, signal);
        if (!record) throw Error("当前构建不包含此 DSL 实例");
        if (target.hasAttribute("data-dsl-inspection-hide")) {
          await currentProgress.hide(record, signal);
          await project();
        } else if (target.hasAttribute("data-dsl-inspection-return")) {
          const readSignal = openModal("源码位置"),
            source = document.createElement("p");
          source.textContent = `${record.source}:${record.position.line}:${record.position.column}`;
          modalRows.append(source);
          try {
            const origin = await model.sourceReturn(record, readSignal);
            readSignal.throwIfAborted();
            if (!origin) throw Error("当前产物缺少此块的原文返回位置");
            const link = document.createElement("a");
            link.href = origin.url;
            link.target = "_blank";
            link.rel = "noopener";
            link.textContent =
              origin.kind === "block"
                ? "返回原文此块"
                : origin.kind === "section"
                  ? "返回所在章节"
                  : "返回原文开头";
            modalRows.append(link);
            modalStatus.textContent = "";
          } catch (error) {
            if (!readSignal.aborted) fail(error, modalStatus);
          }
        } else {
          const blob = await model.originalBlob(record, signal, true),
            url = URL.createObjectURL(blob),
            link = document.createElement("a");
          try {
            link.href = url;
            link.download = `${record.type}-${record.key.slice(0, 12)}.md`;
            link.click();
          } finally {
            downloads.set(
              url,
              window.setTimeout(() => releaseDownload(url), PUBLIC_CONFIG.terminal.revokeUrlMs),
            );
          }
        }
      });
    },
    { signal },
  );
  signal.addEventListener(
    "abort",
    () => {
      projection?.abort();
      modalRead?.abort();
      currentProgress.release();
      for (const url of downloads.keys()) releaseDownload(url);
      root.remove();
    },
    { once: true },
  );
  return {
    ready: project(),
    scope: () => scope,
    progress: () => currentProgress,
    restoreScope(route: string) {
      scope = readScopeControls(route);
      updateScopeLink(false);
      committedScope = JSON.stringify(scope);
      projectionFailure = undefined;
      retry.hidden = true;
      describeScope();
    },
  };
}
