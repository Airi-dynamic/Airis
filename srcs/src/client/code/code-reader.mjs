/* global __AIRI_MONACO_HASH__, __AIRI_SYMBOL_WORKER__ */
import { createSymbolCommentOverlay } from "./symbol-comment-overlay.mjs";
import { loadPayload } from "../resources/payloads.ts";
import { navigationRef } from "../../shared/navigation/navigation-identity.mjs";
import { decodeInlinePayloadAsync, parseInlineJson } from "../../shared/wire/inline-payload.mjs";
import { initCodeSurfaces } from "./code-surfaces.mjs";
import {
  createStaticLanguageService,
  prepareColdStaticInspection,
  showNavigationFailure,
} from "../source/symbols/static-language-service.mjs";
import { sourceFragmentBinding } from "../source/source-reader.mjs";
import { waitForDocumentBoot } from "../reading/document-boot-readiness.mjs";
import { FileResourceHost } from "../resources/resource-channel.ts";
import { readingExperienceAction, finishReadingExperienceAction } from "../reading/reading-experience.ts";

const bootstrap = document.currentScript;
const base = new URL(bootstrap.dataset.symbolBase, location.href);
const inlineMonaco = bootstrap.dataset.monacoInline === "1";
let monacoPromise,
  monacoPreload,
  service,
  worker,
  fileResources,
  sequence = 0;
const waiting = new Map();
const inFlight = new Map();
let payloadLoads = 0;
// Read-only lifecycle counters, including real worker/resource requests. Keep
// diagnostics independent of semantic data and never expose request payloads.
globalThis.__AIRI_STATIC_QUERIES__ = Object.freeze({
  stats: () => ({ pending: waiting.size, deduplicated: inFlight.size, payloadLoads, workerAlive: !!worker }),
});
globalThis.__AIRI_STATIC_MODELS__ = Object.freeze({
  stats: () => service?.modelStats() ?? { entries: 0, bytes: 0, leases: 0, pending: 0 },
});
const lifetime = new AbortController();
const sourceComments = createSymbolCommentOverlay({
  url: bootstrap.dataset.symbolComments
    ? new URL(bootstrap.dataset.symbolComments, location.href).href
    : null,
  signal: lifetime.signal,
});
function preloadMonaco() {
  if (monacoPreload || inlineMonaco || document.getElementById(`monaco-blob-${__AIRI_MONACO_HASH__}`)) return;
  monacoPreload = document.createElement("link");
  monacoPreload.rel = "preload";
  monacoPreload.as = "script";
  monacoPreload.fetchPriority = "low";
  monacoPreload.href = new URL(__AIRI_MONACO_HASH__ + ".js", base).href;
  document.head.append(monacoPreload);
}
let workerSource;
async function queryOnce(request, signal, onProgress) {
  signal.throwIfAborted();
  // The deferred reader accompanies every page containing source excerpts.
  // Concurrent first requests share decoding, not their cancellation signals.
  const source = worker
    ? null
    : await (workerSource ??= decodeInlinePayloadAsync(__AIRI_SYMBOL_WORKER__, lifetime.signal));
  signal.throwIfAborted();
  lifetime.signal.throwIfAborted();
  if (!worker) {
    const recordRoots = parseInlineJson(bootstrap.dataset.symbolRecords || "[]");
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    worker = new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage = async ({ data }) => {
      if (data.load !== undefined) {
        payloadLoads++;
        try {
          const ref = navigationRef(data.ref);
          const embedded = document.getElementById(`symbol-blob-${ref.hash}`);
          if (!embedded && (recordRoots.length || ref.__airiNavigationRecord) && !data.loose) {
            worker?.postMessage({ loaded: data.load, usePacks: true });
            return;
          }
          const bytes = embedded
            ? Uint8Array.from(atob(embedded.textContent), (char) => char.charCodeAt(0))
            : await loadPayload(new URL(ref.hash + ".js", base).href, ref.hash, lifetime.signal);
          const copy = new Uint8Array(bytes);
          worker?.postMessage({ loaded: data.load, bytes: copy.buffer }, [copy.buffer]);
        } catch (error) {
          worker?.postMessage({ loaded: data.load, error: error.message });
        } finally {
          payloadLoads--;
        }
        return;
      }
      const callback = waiting.get(data.id);
      if (!callback) return;
      if (data.progress !== undefined) {
        callback.touch();
        callback.progress(data.progress);
        return;
      }
      waiting.delete(data.id);
      clearTimeout(callback.timer);
      callback.cleanup();
      if (data.error) callback.reject(Error(data.error));
      else callback.resolve(data.result);
    };
    worker.onerror = (event) => {
      for (const callback of waiting.values()) {
        clearTimeout(callback.timer);
        callback.cleanup();
        callback.reject(Error(event.message));
      }
      waiting.clear();
      worker?.terminate();
      fileResources?.dispose();
      fileResources = null;
      worker = null;
    };
    const initialization = {
      initialize: true,
      baseURL: new URL("../symbol-records/", base).href,
      roots: recordRoots,
      directRecords: location.protocol !== "file:" && !document.querySelector('[id^="symbol-blob-"]'),
    };
    const transfer = [];
    if (location.protocol === "file:") {
      const channel = new MessageChannel();
      fileResources = new FileResourceHost(channel.port1);
      initialization.resourcePort = channel.port2;
      transfer.push(channel.port2);
    }
    worker.postMessage(initialization, transfer);
  }
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const abort = () => {
      if (!waiting.delete(id)) return;
      clearTimeout(timer);
      cleanup();
      worker?.postMessage({ cancel: id });
      reject(signal.reason);
    };
    const cleanup = () => signal.removeEventListener("abort", abort);
    let timer;
    const timeout = () => {
      if (!waiting.delete(id)) return;
      cleanup();
      worker?.postMessage({ cancel: id });
      reject(Error(`静态语义查询超时：${request.op}`));
    };
    const callback = {
      resolve,
      reject,
      cleanup,
      progress: (value) => onProgress?.(value),
      touch() {
        clearTimeout(timer);
        callback.timer = timer = setTimeout(timeout, 30000);
      },
    };
    callback.touch();
    waiting.set(id, callback);
    signal.addEventListener("abort", abort, { once: true });
    worker.postMessage({ id, request });
    if (signal.aborted) abort();
  });
}
function query(request, signal = lifetime.signal, onProgress) {
  signal.throwIfAborted();
  const key = JSON.stringify(request);
  let job = inFlight.get(key);
  if (!job) {
    const controller = new AbortController();
    job = { controller, subscribers: 0, progress: new Set(), latest: undefined };
    const current = job;
    job.pending = queryOnce(request, controller.signal, (value) => {
      current.latest = value;
      for (const listener of current.progress) listener(value);
    }).finally(() => {
      if (inFlight.get(key) === current) inFlight.delete(key);
    });
    inFlight.set(key, job);
  }
  job.subscribers++;
  if (onProgress) {
    job.progress.add(onProgress);
    if (job.latest !== undefined) onProgress(job.latest);
  }
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (callback, value) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", abort);
      if (onProgress) job.progress.delete(onProgress);
      if (!--job.subscribers) {
        job.controller.abort();
        if (inFlight.get(key) === job) inFlight.delete(key);
      }
      callback(value);
    };
    const abort = () => finish(reject, signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    job.pending.then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
    if (signal.aborted) abort();
  });
}
function inlineMonacoPayload() {
  const id = `monaco-blob-${__AIRI_MONACO_HASH__}`;
  if (!inlineMonaco) return Promise.resolve(document.getElementById(id));
  // A streaming parser exposes a script node before all its text has arrived.
  // Its following sentinel proves the closing tag was consumed; do not decode
  // partial base64, or wait for unrelated resources later in the document.
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    function cleanup() {
      observer.disconnect();
      document.removeEventListener("DOMContentLoaded", check);
      lifetime.signal.removeEventListener("abort", abort);
    }
    function abort() {
      cleanup();
      reject(new DOMException("Reader closed", "AbortError"));
    }
    function check() {
      const node = document.getElementById(id);
      if (node && (node.nextSibling || document.readyState !== "loading")) {
        cleanup();
        resolve(node);
      } else if (document.readyState !== "loading") {
        cleanup();
        reject(Error("Inline Monaco payload is missing"));
      }
    }
    if (lifetime.signal.aborted) {
      abort();
      return;
    }
    observer.observe(document.body, { childList: true });
    document.addEventListener("DOMContentLoaded", check);
    lifetime.signal.addEventListener("abort", abort, { once: true });
    check();
  });
}
async function loadEditorScript(bytes) {
  const script = document.createElement("script");
  const objectUrl = bytes && URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
  try {
    script.src = objectUrl || new URL(__AIRI_MONACO_HASH__ + ".js", base).href;
    await new Promise((resolve, reject) => {
      script.onload = resolve;
      script.onerror = () => reject(Error("Monaco reader could not be loaded"));
      document.head.append(script);
    });
    return script.airiMonacoPayload;
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    script.remove();
  }
}
async function initializeMonaco() {
  const embedded = await inlineMonacoPayload();
  const bytes = embedded && Uint8Array.from(atob(embedded.textContent), (char) => char.charCodeAt(0));
  const payload = await loadEditorScript(bytes);
  // Older standalone pages carry an executable editor directly. The packed
  // script returns its own payload without a global callback or a second GET.
  if (payload !== undefined) await loadEditorScript(await decodeInlinePayloadAsync(payload, lifetime.signal));
  const monaco = globalThis.__AIRI_MONACO__;
  if (!monaco) throw Error("Monaco runtime did not initialize");
  service = createStaticLanguageService({ monaco, query, sourceComments });
  return monaco;
}
function loadMonaco() {
  return (monacoPromise ??= initializeMonaco()
    .finally(() => {
      monacoPreload?.remove();
      monacoPreload = null;
    })
    .catch((error) => {
      monacoPromise = null;
      throw error;
    }));
}
const surfaces = initCodeSurfaces({
  loadMonaco,
  preloadMonaco,
  prepareInspection: (host, position, signal) => prepareColdStaticInspection(host, position, query, signal),
  onEditor: (record) => service.bind(record),
});
if (sourceFragmentBinding())
  void waitForDocumentBoot({ document, MutationObserver }).then(async (ready) => {
    if (!ready) return;
    if (globalThis.__airiWorkspace?.restoring)
      await new Promise((resolve) =>
        addEventListener("airi:workspace-restored", resolve, { once: true, signal: lifetime.signal }),
      );
    // The lightweight workspace may have requested its source before this
    // deferred runtime subscribed. Reconcile the URL after boot as well; the
    // reader deduplicates an already opened visit and keeps its saved view.
    if (sourceFragmentBinding()) {
      await loadMonaco();
      service.restore();
    }
  });
let citationTask, citationDispose;
function cancelCitation() {
  citationTask?.feedback?.remove();
  citationTask = undefined;
  citationDispose?.();
}
async function openCitation(citation, retryFocus) {
  cancelCitation();
  // A detail can replace its visible citation copy while the alert is open.
  // The original trigger remains the focus and navigation owner on retry.
  const origin = { returnFocus: retryFocus ?? citation };
  if (!retryFocus)
    citation.dispatchEvent(
      new CustomEvent("airi:capture-citation-return", { detail: origin, bubbles: true }),
    );
  const { returnFocus } = origin,
    owner = retryFocus ?? citation,
    task = (citationTask = { returnFocus }),
    current = () => citationTask === task && owner.isConnected && (owner.checkVisibility?.() ?? true);
  const observation = readingExperienceAction(
    "citation-source",
    `${citation.dataset.symbolFile}:${citation.dataset.symbolOffset}`,
  );
  try {
    const outcome = await openCitationTarget(citation, owner, returnFocus, current);
    finishReadingExperienceAction(observation, outcome ?? "cancelled");
  } catch (error) {
    if (!current() || error?.name === "AbortError" || error?.name === "Canceled") {
      observation?.finish("cancelled");
      return;
    }
    const feedback = showNavigationFailure(error, {
      retry: () => void openCitation(citation, returnFocus),
      dismiss: () => {
        cancelCitation();
        returnFocus.focus({ preventScroll: true });
      },
    });
    task.feedback = feedback.element;
    observation?.finish(feedback.outcome);
    if (document.activeElement === owner || document.activeElement === returnFocus)
      task.feedback.querySelector("button")?.focus({ preventScroll: true });
  } finally {
    if (citationTask === task && !task.feedback) citationTask = undefined;
  }
}
async function openCitationTarget(citation, owner, returnFocus, current) {
  const monaco = await loadMonaco();
  if (!current()) return;
  const request = {
    op: "resolve",
    index: navigationRef(JSON.parse(citation.dataset.symbolIndex)),
    file: citation.dataset.symbolFile,
    offset: Number(citation.dataset.symbolOffset),
  };
  service.close();
  const host = document.createElement("div");
  host.className = "airi-code-frame airi-citation-source";
  host.setAttribute("data-search-ignore", "");
  host.style.cssText = "height:24px;position:relative;text-align:left";
  (owner.closest("p,li,td,blockquote") ?? owner).after(host);
  const model = monaco.editor.createModel(citation.textContent, "plaintext");
  const editor = monaco.editor.create(host, {
    ...globalThis.__AIRI_READONLY_EDITOR_OPTIONS__("citation"),
    model,
    readOnly: true,
    domReadOnly: true,
    lineNumbers: "off",
    minimap: { enabled: false },
    fontSize: 13,
    lineHeight: 24,
    scrollBeyondLastLine: false,
    automaticLayout: true,
    fixedOverflowWidgets: true,
    overflowWidgetsDomNode: globalThis.__AIRI_MONACO_OVERLAYS__,
    folding: false,
    glyphMargin: false,
    scrollbar: { vertical: "hidden", handleMouseWheel: false },
  });
  const presentation = globalThis.__AIRI_BIND_READONLY_EDITOR__(editor, "citation");
  let binding,
    resize,
    destroyed = false;
  const dispose = () => {
    if (destroyed) return;
    destroyed = true;
    resize?.dispose();
    binding?.dispose();
    presentation.dispose();
    editor.dispose();
    model.dispose();
    host.remove();
    if (citationDispose === dispose) citationDispose = null;
  };
  citationDispose = dispose;
  resize = editor.onDidContentSizeChange((event) => {
    host.style.height = `${event.contentHeight}px`;
    editor.layout();
  });
  const record = {
    editor,
    model,
    language: "plaintext",
    returnFocus,
    request,
    navigationCurrent: current,
    hold: () => dispose,
  };
  try {
    binding = service.bind(record);
    return await service.navigate(record, "source");
  } finally {
    dispose();
  }
}
document.addEventListener(
  "click",
  (event) => {
    const citation = event.target.closest?.("[data-symbol-citation]");
    if (!citation) return;
    event.preventDefault();
    void openCitation(citation);
  },
  { signal: lifetime.signal },
);
document.addEventListener(
  "keydown",
  (event) => {
    if (event.key !== "Escape" || !citationTask) return;
    const { feedback, returnFocus } = citationTask;
    const insideFeedback = feedback?.contains(document.activeElement);
    cancelCitation();
    if (insideFeedback) {
      event.preventDefault();
      event.stopPropagation();
      returnFocus.focus({ preventScroll: true });
    }
  },
  { capture: true, signal: lifetime.signal },
);
document.addEventListener(
  "keydown",
  (event) => {
    if (
      event.key === "Escape" &&
      !event.defaultPrevented &&
      !event
        .composedPath()
        .some(
          (node) =>
            node instanceof Element &&
            node.matches(
              ".monaco-editor,.find-widget,.monaco-hover,.monaco-menu,.context-view,.quick-input-widget,.airi-source-reader",
            ),
        )
    ) {
      // Editors and native widgets own their Escape depth. Only an unclaimed
      // document Escape retires the remaining reader/citation activation.
      service?.close();
    }
    if (event.key === "Enter" && event.target.matches?.("[data-symbol-citation]")) {
      event.preventDefault();
      event.target.click();
    }
  },
  { signal: lifetime.signal },
);
let sourceOpenGeneration = 0;
addEventListener(
  "airi:source-request-cancel",
  () => {
    sourceOpenGeneration++;
    cancelCitation();
  },
  { signal: lifetime.signal },
);
addEventListener(
  "airi:reader-navigation",
  (event) => {
    if (event.detail.active) {
      sourceOpenGeneration++;
      cancelCitation();
    }
  },
  { signal: lifetime.signal },
);
addEventListener(
  "airi:reader-surface",
  (event) => {
    if (event.detail.main === "document") sourceOpenGeneration++;
    if (event.detail.main === "terminal" || citationTask?.feedback) cancelCitation();
  },
  { signal: lifetime.signal },
);
addEventListener(
  "airi:open-source",
  async (event) => {
    cancelCitation();
    const ticket = ++sourceOpenGeneration;
    const observation = readingExperienceAction("source-request", event.detail?.binding?.location?.file);
    try {
      await loadMonaco();
      if (ticket !== sourceOpenGeneration) {
        observation?.finish("cancelled");
        return;
      }
      const outcome = await service.openSource(event.detail);
      finishReadingExperienceAction(observation, outcome ? "ready" : "not-opened");
    } catch (error) {
      observation?.finish(error?.name === "AbortError" ? "cancelled" : "failed");
      console.error("[source workspace]", error);
      dispatchEvent(new CustomEvent("airi:source-error", { detail: { message: error.message } }));
    }
  },
  { signal: lifetime.signal },
);
document.body.dataset.airiSymbolsReady = "1";
addEventListener(
  "pagehide",
  (event) => {
    if (event.persisted) return;
    globalThis.__airiWorkspace?.freeze();
    cancelCitation();
    service?.dispose();
    surfaces.dispose();
    monacoPreload?.remove();
    monacoPreload = null;
    lifetime.abort();
    worker?.terminate();
    fileResources?.dispose();
    for (const callback of waiting.values()) {
      clearTimeout(callback.timer);
      callback.cleanup();
      callback.reject(Error("Document disposed"));
    }
    waiting.clear();
    inFlight.clear();
  },
  {},
);
