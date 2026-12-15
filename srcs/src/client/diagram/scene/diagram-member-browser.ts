import { navigateToFigureTarget } from "../../figures/figure-target";
import { appendSemanticText } from "../../reader/preferences/reader-text-presentation";

type Member = { key: string; label: string };
type Options = {
  title?: string;
  signal: AbortSignal;
  count: number;
  read(from: number, to: number, signal: AbortSignal): Promise<Member[]>;
  reveal(key: string, signal: AbortSignal): Promise<HTMLElement | null>;
};

/** A transient native chooser reads one author-order page. Its requests belong
 * to the mounted figure and to the latest page/choice, not to detached DOM. */
export function bindDiagramMemberBrowser(figure: HTMLElement, options: Options): void {
  const launch = figure.querySelector<HTMLButtonElement>("[data-dg-member-browser]");
  if (!launch) return;
  const dialog = document.createElement("dialog"),
    title = document.createElement("h3"),
    select = document.createElement("select"),
    previous = document.createElement("button"),
    next = document.createElement("button"),
    locate = document.createElement("button"),
    close = document.createElement("button"),
    status = document.createElement("p");
  dialog.className = "dg-member-browser";
  dialog.dataset.searchIgnore = "true";
  const name = options.title ?? "区间与约束";
  dialog.setAttribute("aria-label", name);
  title.textContent = name;
  select.setAttribute("aria-label", "当前页的" + name);
  select.size = 8;
  previous.textContent = "上一页";
  next.textContent = "下一页";
  locate.textContent = "定位所选";
  close.textContent = options.title ? "关闭" + name + "选择" : "关闭区间选择";
  status.setAttribute("role", "status");
  for (const button of [previous, next, locate, close]) {
    button.type = "button";
    button.classList.add("tb-btn");
  }
  dialog.append(title, select, previous, next, locate, close, status);
  figure.append(dialog);
  let page = 0,
    request: AbortController | undefined;
  const presentStatus = (message?: string) => {
    status.textContent = `${options.count ? page + 1 : 0}–${Math.min(options.count, page + 32)}，共 ${options.count} 项`;
    status.append(document.createElement("br"));
    if (message) status.append(message);
    else {
      const selected = select.selectedOptions[0];
      if (selected) {
        status.append("当前所选：");
        appendSemanticText(status, selected.text);
      } else status.append("尚未选择");
    }
  };
  const presentSelection = () => {
    locate.disabled = !select.value;
    presentStatus();
  };
  const operation = (run: (signal: AbortSignal) => Promise<void>) => {
    request?.abort();
    const own = new AbortController();
    request = own;
    const signal = AbortSignal.any([own.signal, options.signal]);
    void run(signal).catch((error) => {
      if (signal.aborted) return;
      presentStatus(error instanceof Error ? error.message : String(error));
    });
  };
  const show = (from: number) => {
    page = Math.min(Math.max(0, Math.floor((options.count - 1) / 32) * 32), Math.max(0, from));
    const start = page;
    previous.disabled = start === 0;
    next.disabled = start + 32 >= options.count;
    // The modal's first native control already owns focus on open. Disabling
    // that empty selection would hand reading keys back to the document.
    select.disabled = document.activeElement !== select;
    locate.disabled = true;
    presentStatus("正在读取…");
    operation(async (signal) => {
      const rows = await options.read(start, Math.min(options.count, start + 32), signal);
      signal.throwIfAborted();
      select.replaceChildren(...rows.map(({ key, label }) => new Option(label, key)));
      select.disabled = !rows.length;
      presentSelection();
    });
  };
  launch.addEventListener(
    "click",
    () => {
      dialog.showModal();
      show(page);
    },
    { signal: options.signal },
  );
  previous.addEventListener("click", () => show(page - 32), { signal: options.signal });
  next.addEventListener("click", () => show(page + 32), { signal: options.signal });
  select.addEventListener("change", presentSelection, { signal: options.signal });
  locate.addEventListener(
    "click",
    () => {
      const key = select.value;
      if (!key) return;
      operation(async (signal) => {
        const target = await options.reveal(key, signal);
        signal.throwIfAborted();
        if (!target) throw Error("所选区间尚未准备，请重试。");
        dialog.close();
        await navigateToFigureTarget(target, signal);
      });
    },
    { signal: options.signal },
  );
  close.addEventListener(
    "click",
    () => {
      request?.abort();
      dialog.close();
    },
    { signal: options.signal },
  );
  dialog.addEventListener("cancel", () => request?.abort(), { signal: options.signal });
  dialog.addEventListener(
    "close",
    () => {
      // Locating has already closed the dialog before its native target wait.
      // The next operation or figure retirement owns that wait's cancellation.
      select.replaceChildren();
    },
    { signal: options.signal },
  );
  options.signal.addEventListener(
    "abort",
    () => {
      request?.abort();
      dialog.remove();
    },
    { once: true },
  );
}
