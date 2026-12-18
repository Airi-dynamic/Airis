import { appendBootLine } from "../../src/client/reading/boot-telemetry";
import { PUBLIC_CONFIG } from "../../src/shared/public-config";
import { installStartupSkip } from "./startup-skip";

const optionalStartupMs = 1500;

function canLoadAcquisition(bytes: number) {
  const connection = (
    navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string; rtt?: number; downlink?: number };
    }
  ).connection;
  if (!navigator.onLine || connection?.saveData || /^(slow-2g|2g|3g)$/u.test(connection?.effectiveType ?? ""))
    return false;
  const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  const reader = document.querySelector<HTMLLinkElement>("link[data-reader-entry-preload]");
  const runtime = reader
    ? (performance.getEntriesByName(reader.href, "resource").at(-1) as PerformanceResourceTiming | undefined)
    : undefined;
  // Safari does not need connection hints. Estimate the optional download
  // from this page and its actual reader request without sending a probe.
  // A same-origin request can reuse the connection. DNS, redirects and
  // the initial handshake aren't part of each additional round trip.
  let roundTrip = connection?.rtt ?? 0;
  let received = 0;
  let transferTime = 0;
  for (const sample of [navigation, runtime]) {
    if (!sample?.transferSize || sample.responseStart <= 0) continue;
    roundTrip = Math.max(roundTrip, sample.responseStart - sample.requestStart);
    const transfer = sample.responseEnd - sample.responseStart;
    if (sample.encodedBodySize >= 32 * 1024 && transfer > 0) {
      received += sample.encodedBodySize;
      transferTime += transfer;
    }
  }
  const measured = transferTime ? received / transferTime : Infinity;
  const hinted = connection?.downlink ? connection.downlink * 125 : Infinity;
  return roundTrip + bytes / Math.min(measured, hinted) <= optionalStartupMs;
}

export function presentBlogStartup(reader: AbortSignal): (() => Promise<void>) | undefined {
  const { blogStartup: entry, blogStartupStyle: style, blogStartupBytes } = document.documentElement.dataset;
  const terminal = document.getElementById("boot-terminal");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  if (!entry || !style || !terminal || reader.aborted || document.hidden || motion.matches) return;
  const page = new URL(location.href);
  if (page.hash || page.searchParams.has("find") || page.searchParams.get("view") === "light") return;
  if (!canLoadAcquisition(Number(blogStartupBytes))) {
    appendBootLine("satbus: skipping optional acquisition on this connection");
    return;
  }
  const remaining = PUBLIC_CONFIG.terminal.bootTimeoutMs - performance.now();
  if (remaining <= 0) return;
  const session = new AbortController();
  const { signal } = session;
  const cancel = () => session.abort();
  reader.addEventListener("abort", cancel, { once: true, signal });
  const skipped = new Promise<void>((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true }),
  );
  const skip = () => {
    appendBootLine("^C");
    cancel();
  };
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" && !(event.ctrlKey && event.key.toLowerCase() === "c")) return;
      event.preventDefault();
      skip();
    },
    { signal },
  );
  motion.addEventListener(
    "change",
    (event) => {
      if (event.matches) cancel();
    },
    { signal },
  );
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) cancel();
    },
    { signal },
  );
  window.addEventListener("pagehide", cancel, { once: true, signal });
  // The boot budget includes navigation time. Playback uses animation frames,
  // which WebKit can throttle independently of the reader.
  const deadline = window.setTimeout(cancel, remaining);
  const downloadTimeout = window.setTimeout(cancel, optionalStartupMs);
  signal.addEventListener(
    "abort",
    () => {
      window.clearTimeout(deadline);
      window.clearTimeout(downloadTimeout);
    },
    { once: true },
  );

  let playing = false;
  // The animation sheet is inserted after the reader script starts. A stalled
  // request for it must not block the parser or the reader's first layout.
  const stylesheet = document.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.setAttribute("fetchpriority", "low");
  stylesheet.href = new URL(style, page).href;
  const styleReady = new Promise<void>((resolve, reject) => {
    stylesheet.addEventListener("load", () => resolve(), { once: true, signal });
    stylesheet.addEventListener("error", () => reject(new Error("acquisition stylesheet unavailable")), {
      once: true,
      signal,
    });
    signal.addEventListener(
      "abort",
      () => {
        if (!playing) stylesheet.remove();
        resolve();
      },
      { once: true },
    );
  });
  document.head.append(stylesheet);
  const playback = Promise.all([import(new URL(entry, page).href), styleReady])
    .then(([{ acquireReaderLink }]) => {
      if (signal.aborted) return;
      // Only the optional requests have a download deadline. The reader
      // may finish laying out the article before or after they arrive.
      window.clearTimeout(downloadTimeout);
      playing = true;
      installStartupSkip(terminal, skip, signal);
      return acquireReaderLink(signal);
    })
    .catch(() => {
      if (!signal.aborted) appendBootLine("satbus: startup assets unavailable; continuing over HTTPS");
    })
    .finally(cancel);
  return () => Promise.race([playback, skipped]);
}
