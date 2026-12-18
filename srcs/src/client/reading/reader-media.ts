import { isSiteInlineAppOutput } from "../../shared/wire/inline-app-path.mjs";
import { syncRangeControl } from "../code/range-controls";
import { setReaderImageAspect } from "./windows/reading-images";

const selector = "figure.reader-media[data-media-src]";
const appSelector = "iframe[data-inline-app-src]";
const collapsedFold = "details.reader-block:not([open])";
const zoomSteps = [1, 1.25, 1.5, 2, 3, 4];

function clock(seconds: number) {
  const time = Math.floor(seconds);
  const minutes = Math.floor(time / 60);
  const remainder = String(time % 60).padStart(2, "0");
  return `${minutes}:${remainder}`;
}

function bindVideo(figure: HTMLElement, video: HTMLVideoElement) {
  const play = figure.querySelector<HTMLButtonElement>("[data-media-play]")!;
  const mute = figure.querySelector<HTMLButtonElement>("[data-media-mute]")!;
  const seek = figure.querySelector<HTMLInputElement>("input[type=range]")!;
  const time = figure.querySelector<HTMLElement>(".reader-media-time")!;
  const syncPlayback = () => {
    const playing = !video.paused && !video.ended;
    figure.toggleAttribute("data-media-playing", playing);
    play.title = playing ? "暂停" : "播放";
    play.setAttribute("aria-label", play.title);
  };
  const syncTimeline = () => {
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    seek.disabled = !duration;
    seek.valueAsNumber = duration ? (video.currentTime / duration) * 1000 : 0;
    syncRangeControl(seek);
    const current = clock(video.currentTime);
    const total = clock(duration);
    time.textContent = `${current} / ${total}`;
    seek.setAttribute("aria-valuetext", time.textContent);
  };

  syncTimeline();
  video.controls = false;
  for (const event of ["play", "pause", "ended", "emptied"]) video.addEventListener(event, syncPlayback);
  for (const event of ["timeupdate", "durationchange", "emptied"])
    video.addEventListener(event, syncTimeline);
  video.addEventListener("volumechange", () => {
    mute.setAttribute("aria-pressed", String(video.muted));
    mute.title = video.muted ? "取消静音" : "静音";
  });
  play.addEventListener("click", () => {
    if (video.paused || video.ended) void video.play().catch(syncPlayback);
    else video.pause();
  });
  seek.addEventListener("input", () => {
    video.currentTime = (seek.valueAsNumber / 1000) * video.duration;
  });
  mute.addEventListener("click", () => {
    video.muted = !video.muted;
  });
  return play;
}

function bindImagePan(viewport: HTMLElement, image: HTMLImageElement) {
  let drag: { pointer: number; x: number; y: number; left: number; top: number } | undefined;
  image.addEventListener("pointerdown", (event) => {
    if (
      !event.isPrimary ||
      event.button !== 0 ||
      event.pointerType === "touch" ||
      !viewport.hasAttribute("data-media-zoomed") ||
      (viewport.scrollWidth <= viewport.clientWidth && viewport.scrollHeight <= viewport.clientHeight)
    )
      return;
    event.preventDefault();
    viewport.focus({ preventScroll: true });
    viewport.setPointerCapture(event.pointerId);
    drag = {
      pointer: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: viewport.scrollLeft,
      top: viewport.scrollTop,
    };
    viewport.setAttribute("data-media-dragging", "");
  });
  viewport.addEventListener("pointermove", (event) => {
    if (drag?.pointer !== event.pointerId) return;
    viewport.scrollTo(drag.left + drag.x - event.clientX, drag.top + drag.y - event.clientY);
  });
  viewport.addEventListener("lostpointercapture", (event) => {
    if (drag?.pointer !== event.pointerId) return;
    drag = undefined;
    viewport.removeAttribute("data-media-dragging");
  });
}

function bindMediaView(figure: HTMLElement, media: HTMLImageElement | HTMLVideoElement) {
  const viewport = figure.querySelector<HTMLElement>(".reader-media-viewport")!;
  const surface = figure.querySelector<HTMLElement>(".reader-media-surface")!;
  const controls = figure.querySelector<HTMLElement>(".reader-media-tools")!;
  const out = controls.querySelector<HTMLButtonElement>('[data-media-zoom="out"]')!;
  const plus = controls.querySelector<HTMLButtonElement>('[data-media-zoom="in"]')!;
  const reset = controls.querySelector<HTMLButtonElement>('[data-media-zoom="reset"]')!;
  const scale = controls.querySelector<HTMLOutputElement>("[data-media-scale]")!;
  const fullscreen = controls.querySelector<HTMLButtonElement>("[data-media-fullscreen]")!;
  const image = media instanceof HTMLImageElement ? media : null;
  const video = media instanceof HTMLVideoElement ? media : null;
  const safariVideo = video as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
  let step = 0;

  const applyZoom = (next: number) => {
    const frame = viewport.getBoundingClientRect();
    const before = surface.getBoundingClientRect();
    const x = (frame.left + viewport.clientWidth / 2 - before.left) / before.width;
    const y = (frame.top + viewport.clientHeight / 2 - before.top) / before.height;
    step = next;
    surface.style.setProperty("--media-scale", String(zoomSteps[step]));
    if (image) viewport.toggleAttribute("data-media-zoomed", step > 0);
    if (step === 0) viewport.scrollTo(0, 0);
    else if (before.width && before.height) {
      const after = surface.getBoundingClientRect();
      viewport.scrollTo(
        viewport.scrollLeft + after.left - frame.left + after.width * x - viewport.clientWidth / 2,
        viewport.scrollTop + after.top - frame.top + after.height * y - viewport.clientHeight / 2,
      );
    }
    scale.value = `${zoomSteps[step] * 100}%`;
    out.disabled = reset.disabled = step === 0;
    plus.disabled = step === zoomSteps.length - 1;
  };

  if (image) bindImagePan(viewport, image);
  out.addEventListener("click", () => applyZoom(step - 1));
  plus.addEventListener("click", () => applyZoom(step + 1));
  reset.addEventListener("click", () => applyZoom(0));
  fullscreen.hidden = !(document.fullscreenEnabled || safariVideo?.webkitEnterFullscreen);
  const syncFullscreen = () => {
    const active = document.fullscreenElement === figure;
    fullscreen.setAttribute("aria-pressed", String(active));
    fullscreen.title = active ? "退出全屏" : "全屏";
  };
  syncFullscreen();
  figure.addEventListener("fullscreenchange", syncFullscreen);
  fullscreen.addEventListener("click", () => {
    if (document.fullscreenElement === figure) void document.exitFullscreen().catch(() => {});
    else if (document.fullscreenEnabled) void figure.requestFullscreen().catch(() => {});
    else safariVideo?.webkitEnterFullscreen?.();
  });
  figure.querySelector(":scope > details.reader-block")?.addEventListener("toggle", (event) => {
    if ((event.currentTarget as HTMLDetailsElement).open) return;
    video?.pause();
    if (document.fullscreenElement === figure) void document.exitFullscreen().catch(() => {});
  });

  return () => {
    if (image) setReaderImageAspect(figure, image);
    if (video?.videoWidth && video.videoHeight)
      surface.style.setProperty("--media-aspect", String(video.videoWidth / video.videoHeight));
    applyZoom(step);
  };
}

function loadMedia(figure: HTMLElement, retryRelatedImages: (source: string) => void) {
  const media = figure.querySelector<HTMLImageElement | HTMLVideoElement>("img, video")!;
  const message = figure.querySelector<HTMLElement>('[role="status"]')!;
  const retry = figure.querySelector<HTMLButtonElement>(".reader-media-retry")!;
  const source = figure.dataset.mediaSrc!;
  const video = media instanceof HTMLVideoElement ? media : null;
  const play = video ? bindVideo(figure, video) : null;
  if (media instanceof HTMLImageElement && media.alt)
    retry.setAttribute("aria-label", "重试加载图片 " + media.alt);
  const prepareView = bindMediaView(figure, media);
  let timer: ReturnType<typeof setTimeout>;
  const state = (value: string, label = "", retryable = false) => {
    figure.dataset.mediaState = value;
    if (message.textContent !== label) message.textContent = label;
    if (!retryable && document.activeElement === retry)
      figure.querySelector<HTMLElement>(".reader-media-viewport")?.focus({ preventScroll: true });
    retry.hidden = !retryable;
  };
  const ready = () => {
    clearTimeout(timer);
    state("ready");
    if (play) play.disabled = false;
  };
  const loading = () => {
    clearTimeout(timer);
    state("loading", "正在接收资源");
    timer = setTimeout(() => state("slow", "资源仍在接收", true), 8000);
  };
  const start = () => {
    loading();
    if (play) play.disabled = false;
    if (media.getAttribute("src") !== source) media.src = source;
    else if (video) video.load();
    else {
      // Let WebKit observe the cleared image request before reusing the URL.
      media.removeAttribute("src");
      requestAnimationFrame(() => {
        media.src = source;
      });
    }
  };

  media.addEventListener(video ? "loadedmetadata" : "load", () => {
    prepareView();
    ready();
  });
  media.addEventListener("error", () => {
    clearTimeout(timer);
    state("failed", "资源加载失败", true);
    if (play) play.disabled = true;
  });
  video?.addEventListener("waiting", () => {
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA && !video.paused) loading();
  });
  video?.addEventListener("playing", ready);
  video?.addEventListener("pause", () => {
    if (!video.error && video.readyState >= HTMLMediaElement.HAVE_METADATA) ready();
  });
  retry.addEventListener("click", () => {
    start();
    if (!video) retryRelatedImages(source);
  });
  start();
  return start;
}

function describeLocalPreview(frame: HTMLIFrameElement, entry: URL) {
  const hint = document.createElement("details");
  hint.dataset.searchIgnore = "";
  hint.className = "inline-app-local-preview";
  const title = document.createElement("summary");
  title.textContent = "直接打开文件时，浏览器可能拦截应用模块。如何在本机单独运行应用？";
  const directory = document.createElement("a");
  directory.href = new URL(".", entry).href;
  directory.target = "_blank";
  directory.rel = "noopener";
  directory.textContent = "应用目录";
  const command = document.createElement("code");
  command.textContent = "python3 -m http.server 8000 --bind 127.0.0.1";
  const url = document.createElement("code");
  url.textContent = "http://127.0.0.1:8000/";
  hint.append(
    title,
    "在",
    directory,
    "打开终端，运行 ",
    command,
    "，看到服务启动后用浏览器打开 ",
    url,
    "。结束预览请按 Ctrl+C。",
  );
  frame.before(hint);
}

function loadInlineApp(frame: HTMLIFrameElement) {
  const source = frame.dataset.inlineAppSrc;
  if (!source || frame.hasAttribute("src") || !frame.closest(".inline-app") || !isSiteInlineAppOutput(source))
    return;
  const entry = new URL(source, document.baseURI);
  if (entry.protocol !== location.protocol || entry.origin !== location.origin) return;
  if (location.protocol === "file:" && frame.hasAttribute("data-inline-app-local-module"))
    describeLocalPreview(frame, entry);

  const start = () => {
    // An iframe also fires load on HTTP errors. Inspect only the entry
    // navigation. Offline files can be opaque even on a successful load.
    frame.addEventListener(
      "load",
      () => {
        const doc = frame.contentDocument;
        if (!doc || doc.URL !== entry.href) return;
        const navigation = doc.defaultView?.performance.getEntriesByType("navigation")[0] as
          PerformanceNavigationTiming | undefined;
        const status = navigation?.responseStatus;
        if (!status || status < 400) return;
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "inline-app-retry";
        retry.dataset.searchIgnore = "";
        retry.style.height = frame.height + "px";
        retry.textContent = `${frame.title}加载失败（HTTP ${status}），重新加载`;
        retry.onclick = () => {
          retry.remove();
          frame.hidden = false;
          start();
          frame.focus({ preventScroll: true });
        };
        frame.hidden = true;
        frame.after(retry);
      },
      { once: true },
    );
    frame.src = source;
  };
  start();
}

/** Observe only the active reading surface. Shards may be inserted after boot. */
export function initReaderMedia(root: HTMLElement) {
  const resources = selector + ", " + appSelector;
  const stageOf = (owner: HTMLElement) =>
    owner instanceof HTMLIFrameElement ? owner : owner.querySelector(".reader-media-stage");
  const seen = new WeakSet<HTMLElement>();
  const restarts = new WeakMap<HTMLElement, () => void>();
  const retryRelatedImages = (source: string) => {
    // Only mounted images which have already failed. Do not disturb a
    // pending response or initiate downloads from unopened sections.
    for (const figure of root.querySelectorAll<HTMLElement>(
      'figure.reader-media[data-media-state="failed"]',
    )) {
      if (figure.dataset.mediaSrc === source && !figure.closest(collapsedFold) && figure.querySelector("img"))
        restarts.get(figure)?.();
    }
  };
  const viewport = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting || !root.contains(target) || target.closest(collapsedFold)) continue;
        viewport.unobserve(target);
        if (target instanceof HTMLIFrameElement) {
          seen.add(target);
          loadInlineApp(target);
          continue;
        }
        const figure = target.closest<HTMLElement>(selector);
        if (!figure) continue;
        seen.add(figure);
        restarts.set(figure, loadMedia(figure, retryRelatedImages));
      }
    },
    { rootMargin: "160px 0px" },
  );
  const visit = (node: Node, action: (figure: HTMLElement) => void) => {
    if (!(node instanceof Element)) return;
    if (node instanceof HTMLElement && node.matches(resources)) action(node);
    node.querySelectorAll<HTMLElement>(resources).forEach(action);
  };
  const observe = (figure: HTMLElement) => {
    const stage = stageOf(figure);
    if (stage && !seen.has(figure) && root.contains(figure) && !stage.closest(collapsedFold))
      viewport.observe(stage);
  };
  root.addEventListener(
    "toggle",
    (event) => {
      const fold = event.target;
      if (fold instanceof HTMLDetailsElement && fold.open) {
        const figure = fold.parentElement;
        if (figure?.matches(selector)) observe(figure);
        visit(fold, observe);
      }
    },
    true,
  );
  new MutationObserver((changes) => {
    for (const change of changes) {
      for (const node of change.removedNodes)
        visit(node, (figure) => {
          if (root.contains(figure)) return;
          const stage = stageOf(figure);
          if (stage) viewport.unobserve(stage);
          figure.querySelector("video")?.pause();
        });
      for (const node of change.addedNodes) visit(node, observe);
    }
  }).observe(root, { childList: true, subtree: true });
  visit(root, observe);
}
