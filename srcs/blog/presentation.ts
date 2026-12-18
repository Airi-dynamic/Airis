import { copyReaderText } from "../src/client/clipboard";
import { notifyReaderLayout } from "../src/client/reading/layout/reader-geometry";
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

function initWallpaperReveal() {
  const image = document.querySelector<HTMLImageElement>(".blog-wallpaper");
  const wrap = document.getElementById("content-wrap");
  const article = wrap?.querySelector<HTMLElement>("article.content");
  const lights = document.getElementById("wrap-deco");
  if (!image || !wrap || !article || !lights) return;

  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const scrollTimeline =
    CSS.supports("animation-timeline: scroll(root)") &&
    CSS.supports("animation-range-start: calc(100% - 1px)");
  let nativeScroll = false;
  let start = 0;
  let travel = 0;
  let glow = 0;
  const paint = () => {
    const progress = travel ? Math.max(0, Math.min(1, (scrollY - start) / travel)) : 0;
    if (progress === glow) return;
    glow = progress;
    lights.style.setProperty("--blog-end-glow", String(progress));
  };
  const fit = () => {
    // object-fit: contain can leave unused space above the bottom-aligned ink.
    const visible =
      image.naturalWidth &&
      !document.body.classList.contains("mascot-off") &&
      Number(getComputedStyle(image).opacity) > 0;
    const box = image.getBoundingClientRect();
    const height = visible ? Math.min(box.height, (box.width * image.naturalHeight) / image.naturalWidth) : 0;
    const distance = Math.max(0, Math.ceil(height - parseFloat(getComputedStyle(article).paddingBottom)));
    if (distance !== travel) {
      travel = distance;
      wrap.style.paddingBlockEnd = travel ? `${travel}px` : "";
      lights.style.setProperty("--blog-end-travel", `${travel}px`);
      notifyReaderLayout("document-scroll-range");
    }
    lights.toggleAttribute("data-wallpaper-reveal", nativeScroll && travel > 0);
    if (!nativeScroll) {
      start = scrollY + article.getBoundingClientRect().bottom - innerHeight;
      paint();
    }
  };
  new ResizeObserver(fit).observe(image);
  image.addEventListener("load", fit);
  image.addEventListener("error", fit);
  addEventListener("airi:reader-layout", fit);
  addEventListener("airi:reader-ready", fit, { once: true });
  const afterPreferences = () => requestAnimationFrame(fit);
  addEventListener("airi:reader-resume", afterPreferences);
  document.getElementById("btn-mascot")?.addEventListener("click", afterPreferences);
  document.getElementById("mascot-opacity")?.addEventListener("input", afterPreferences);
  // Reduced motion disables CSS animations, including scroll timelines.
  const syncScroll = () => {
    nativeScroll = scrollTimeline && !reducedMotion.matches;
    if (nativeScroll) {
      removeEventListener("scroll", paint);
      glow = 0;
      lights.style.removeProperty("--blog-end-glow");
    } else addEventListener("scroll", paint, { passive: true });
    fit();
  };
  reducedMotion.addEventListener("change", syncScroll);
  syncScroll();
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
    initWallpaperReveal();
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
