export function setReaderImageAspect(figure: HTMLElement, image: HTMLImageElement) {
  if (image.naturalWidth && image.naturalHeight)
    figure.style.setProperty("--media-image-aspect", String(image.naturalWidth / image.naturalHeight));
}

/** Image decoding belongs to native preparation, before a reader transaction
 * exposes its destination. Offscreen support controls can omit hidden images;
 * capture callers retain the original complete-fragment behavior. */
export async function decodeReadingImages(
  root: HTMLElement,
  signal: AbortSignal,
  visibleOnly = false,
  projection = false,
): Promise<void> {
  signal.throwIfAborted();
  const images = [...(root instanceof HTMLImageElement ? [root] : []), ...root.querySelectorAll("img")];
  await Promise.all(
    images.map((image) => {
      const figure = image.closest<HTMLElement>(".reader-media[data-media-src]");
      if ((figure && !projection) || ((visibleOnly || figure) && !image.getClientRects().length)) return;
      if (figure) {
        // The map projects immutable document markup without mounting the
        // interactive media reader. Give its copy the same image and fit.
        const source = figure.dataset.mediaSrc!;
        if (image.getAttribute("src") !== source) image.src = source;
        image.parentElement?.style.removeProperty("--media-scale");
      }
      return new Promise<void>((resolve, reject) => {
        image.loading = "eager";
        const abort = () => {
          cleanup();
          reject(signal.reason);
        };
        const finish = () => {
          cleanup();
          if (figure && image.naturalWidth) {
            setReaderImageAspect(figure, image);
            figure.dataset.mediaState = "ready";
          }
          resolve();
        };
        const loaded = () => {
          void image.decode().then(finish, finish);
        };
        const cleanup = () => {
          signal.removeEventListener("abort", abort);
          image.removeEventListener("load", loaded);
          image.removeEventListener("error", finish);
        };
        signal.addEventListener("abort", abort, { once: true });
        image.addEventListener("load", loaded, { once: true });
        image.addEventListener("error", finish, { once: true });
        void image.decode().then(finish, () => {
          if (image.complete) finish();
        });
        if (signal.aborted) abort();
      });
    }),
  );
  signal.throwIfAborted();
}
