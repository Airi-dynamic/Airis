let activation: Promise<void> | undefined;

/** API readiness is independent of the document's deferred layout barrier.
 * Mirrors can request the shared runtime during cold boot without mounting the
 * source document or waiting for unrelated diagrams.
 *
 * The runtime is a multi-megabyte classic-script payload, so its arrival is
 * bounded by the network, not by a wall-clock deadline: a slow link keeps the
 * download healthy for minutes. Wait for the script's own `load` (its body
 * publishes the API synchronously, before `load` fires) and only fail when it
 * executed without publishing. A failed attempt leaves the inert payload in
 * place so a later caller can retry instead of inheriting a dead rejection. */
export function ensureDiagramRuntime(): Promise<void> {
  if (window.__airiDiagramMount) return Promise.resolve();
  if (activation) return activation;
  const source = document.querySelector<HTMLScriptElement>(
    'script[data-diagram-runtime][type="application/airi-diagram-runtime"]',
  );
  if (!source) return Promise.reject(new Error("Diagram runtime payload is missing"));
  let settled = false;
  const pending = new Promise<void>((resolve, reject) => {
    const runtime = document.createElement("script");
    const cleanup = () => {
      removeEventListener("airi:diagram-api-ready", onReady);
      runtime.onload = null;
      runtime.onerror = null;
    };
    const succeed = () => {
      cleanup();
      settled = true;
      resolve();
    };
    const fail = (error: Error) => {
      cleanup();
      settled = true;
      activation = undefined;
      // Put the inert payload back so the next caller can insert a fresh copy.
      if (runtime.isConnected) runtime.replaceWith(source);
      reject(error);
      const ready = Promise.reject(error);
      void ready.catch(() => {});
      window.__airiDiagramReady = ready;
      dispatchEvent(new CustomEvent("airi:diagram-runtime-ready"));
    };
    const onReady = () => {
      if (window.__airiDiagramMount) succeed();
    };
    addEventListener("airi:diagram-api-ready", onReady);
    runtime.dataset.diagramRuntime = "";
    runtime.dataset.diagramApiOnly = "";
    if (source.dataset.runtimeSrc) {
      runtime.src = source.dataset.runtimeSrc;
      runtime.onload = () => {
        if (window.__airiDiagramMount) succeed();
        else fail(new Error("Diagram runtime API did not initialize"));
      };
      runtime.onerror = () => fail(new Error(`图形运行时资源无法加载：${runtime.src}`));
    } else runtime.textContent = source.textContent;
    source.replaceWith(runtime);
    if (!source.dataset.runtimeSrc) onReady();
  });
  // Insertion can fail before `onerror` returns (a blocked source, an inline
  // body that throws); publish only an attempt that is still in flight so the
  // next caller can start a fresh one.
  if (!settled) activation = pending;
  // Source boot may not attach its own waiter until the next paint.
  void pending.catch(() => {});
  return pending;
}
