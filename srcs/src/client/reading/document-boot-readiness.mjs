/** Restore a source route after document boot, never behind its input-capturing
 * terminal. Standalone exports without that loader are ready immediately. One
 * observer is disposed on success/failure; no polling or timeout is needed. */
export function waitForDocumentBoot({ document, MutationObserver }) {
  const root = document.documentElement;
  const state = () =>
    root.classList.contains("boot-failed") ? false : root.classList.contains("is-booting") ? null : true;
  const initial = state();
  if (initial !== null) return Promise.resolve(initial);
  return new Promise((resolve) => {
    let finished = false;
    const check = () => {
      const ready = state();
      if (ready === null || finished) return;
      finished = true;
      observer.disconnect();
      resolve(ready);
    };
    const observer = new MutationObserver(check);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    check(); // Handles boot finishing between the first check and registration.
  });
}
