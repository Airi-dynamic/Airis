/** Search may occupy a second toolbar row. Observe that small surface only;
 * commit its final height to the reader, never animate the full document grid. */
export function initReaderToolbarLayout(toolbar: HTMLElement | null) {
  const app = document.getElementById("app");
  if (!toolbar || !app) return () => {};
  let previous = 0,
    frame = 0;
  const update = () => {
    const height = Math.ceil(toolbar.getBoundingClientRect().height);
    if (height > 0 && height !== previous) {
      previous = height;
      cancelAnimationFrame(frame);
      app.classList.add("search-layout-commit");
      app.style.setProperty("--topbar-h", `${height}px`);
      toolbar.style.setProperty("--reader-toolbar-height", `${height}px`);
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => app.classList.remove("search-layout-commit"));
      });
    }
  };
  // Changing the grid here would resize other observed surfaces during the
  // same delivery. Keep synchronous commits for explicit search actions.
  let pending = 0;
  const observer = new ResizeObserver(() => {
    if (pending) return;
    pending = requestAnimationFrame(() => {
      pending = 0;
      update();
    });
  });
  observer.observe(toolbar);
  toolbar.addEventListener("airi:search-state", update);
  addEventListener("pagehide", (event) => {
    if (event.persisted) return;
    toolbar.removeEventListener("airi:search-state", update);
    observer.disconnect();
    cancelAnimationFrame(pending);
    cancelAnimationFrame(frame);
  });
  return update;
}
