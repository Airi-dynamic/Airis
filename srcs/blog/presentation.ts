import { copyReaderText } from "../src/client/clipboard";
import type { ReaderPresentation } from "../src/shared/reader/reader-presentation";

import { presentBlogStartup } from "./satcom/startup-presentation";

async function sharePost(button: HTMLButtonElement) {
  const id = button.dataset.sharePost!;
  const url = new URL(`./read/${id}.html`, document.baseURI).href;
  if (navigator.share) {
    try {
      await navigator.share({ title: document.getElementById(id)?.textContent?.trim(), url });
      return;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
    }
  }
  try {
    await copyReaderText(url);
  } catch {
    window.prompt("复制文章链接", url);
    return;
  }
  document.getElementById("blog-share-notice")?.remove();
  const notice = document.createElement("div");
  notice.id = "blog-share-notice";
  notice.className = "reader-notice reader-notice--toast";
  notice.setAttribute("role", "status");
  notice.textContent = "文章链接已复制";
  document.body.append(notice);
  window.setTimeout(() => notice.remove(), 1800);
}

function initBlogCoverCrop() {
  const selector = ".docs-blog-post-cover > img:is([data-blog-cover-top], [data-blog-cover-left])";
  const align = (image: HTMLImageElement) => {
    if (!image.naturalWidth || !image.clientHeight) return;
    const style = getComputedStyle(image);
    const width = Number.parseFloat(style.width);
    const height = Number.parseFloat(style.height);
    const scale = Math.max(width / image.naturalWidth, height / image.naturalHeight);
    for (const [axis, percent, fitted, frame] of [
      ["x", image.dataset.blogCoverLeft, image.naturalWidth * scale, width],
      ["y", image.dataset.blogCoverTop, image.naturalHeight * scale, height],
    ] as const) {
      const property = `--blog-cover-offset-${axis}`;
      if (percent === undefined) {
        image.style.removeProperty(property);
        continue;
      }
      const overflow = Math.max(0, fitted - frame);
      const offset = Math.min(overflow, (fitted * Number(percent)) / 100);
      image.style.setProperty(property, `${-offset}px`);
    }
  };
  const resize = new ResizeObserver((entries) => {
    for (const { target } of entries) align(target as HTMLImageElement);
  });
  const mount = (image: HTMLImageElement) => {
    resize.observe(image);
    align(image);
  };
  document.querySelectorAll<HTMLImageElement>(selector).forEach(mount);
  document.addEventListener(
    "load",
    (event) => {
      const image = event.target;
      if (image instanceof HTMLImageElement && image.matches(selector)) mount(image);
    },
    true,
  );
  for (const [type, handle] of [
    ["airi:content-materialized", mount],
    ["airi:content-evicting", (image: HTMLImageElement) => resize.unobserve(image)],
  ] as const) {
    document.addEventListener(
      type,
      (event) => {
        const { root } = (event as CustomEvent<{ root: HTMLElement }>).detail;
        if (root instanceof HTMLImageElement && root.matches(selector)) handle(root);
        root.querySelectorAll<HTMLImageElement>(selector).forEach(handle);
      },
      true,
    );
  }
}

export const presentation: ReaderPresentation = {
  async startSession() {
    initBlogCoverCrop();
    // The article footer can be materialized long after the card header.
    document.addEventListener("click", (event) => {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest<HTMLButtonElement>("button.docs-blog-share[data-share-post]");
      if (!button) return;
      event.preventDefault();
      void sharePost(button);
    });
    const breadcrumb = document.getElementById("tb-crumb");
    addEventListener("airi:reading-location", (event) => {
      const { id } = (event as CustomEvent<{ id: string }>).detail;
      const archive = /^blog-(pinned|year|month)--/u.test(id);
      if (breadcrumb) breadcrumb.hidden = archive;
      if (
        !id ||
        archive ||
        document.documentElement.classList.contains("is-booting") ||
        location.hash.includes("&airi-source=")
      )
        return;
      // A tall opening viewport can already contain the first closed card.
      // Don't turn a home-page refresh into a deep link to that post.
      if (
        !location.hash &&
        scrollY <= 0 &&
        document.documentElement.hasAttribute("data-blog-startup") &&
        document.getElementById(id)?.closest(".docs-blog-post:not([open])")
      )
        return;
      const url = new URL(location.href);
      url.hash = encodeURIComponent(id);
      if (location.hash === url.hash) return;
      const workspace = (
        window as Window & {
          __airiWorkspace?: { commitRoute(mode: "replace", url: string): void };
        }
      ).__airiWorkspace;
      if (workspace) workspace.commitRoute("replace", url.href);
      else history.replaceState(history.state, "", url);
    });
  },
  presentStartup: presentBlogStartup,
  sectionControls: false,
  searchOptions: false,
  searchFoldedByDefault: true,
  outlineDepth: 4,
  outlineSearch: false,
  outlineControlsBody: false,
  showBreadcrumbTitle: false,
  holdToBookmark: true,
  outlineDrawerMaxWidth: 600,
  searchDrawerMaxWidth: 820,
  compactOutlineRatio: 0.27,
  touchMapSurface: "active",
};
