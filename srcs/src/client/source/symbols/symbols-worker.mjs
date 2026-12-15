import { NavigationReader } from "../../../shared/navigation/symbol-navigation.mjs";
import { NavigationRecordLoader } from "../../reader/navigation/navigation-record-loader.mjs";
import { FileResourceClient } from "../../resources/resource-channel.ts";
import { installWorkerFileReader } from "../../resources/resource-provider.ts";
import { scanSourceFind } from "../find/source-find-scan.mjs";
let sequence = 0;
const pending = new Map();
const queries = new Map();
let packs, fileResources, directRecords;
const loose = (ref, forceLoose = false) =>
  new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject, ref });
    globalThis.postMessage({ load: id, ref, ...(forceLoose ? { loose: true } : {}) });
  });
const reader = new NavigationReader(
  async (ref) => {
    // HTTP records already carry authenticated root/sidecar locations. They
    // need no main-thread approval for each index edge; embedded and file pages
    // retain the existing document/script selection and resource bridge.
    if (directRecords) return (await packs.load(ref)) ?? loose(ref, true);
    return loose(ref);
  },
  {
    onDecoded: (value, ref, packed) => packs?.afterDecode(value, ref, packed),
  },
);
// Copy and logical text reads use the same immutable file/window directory,
// without cloning token palettes, semantic capabilities or comment overlays.
async function sourceText(scoped, request) {
  const selected = await scoped.selected(request.index, request.variant, request.file);
  if (selected.variants) throw Error("Choose a navigation variant before opening source");
  const file = await scoped.file(selected.index, request.file),
    { window, offset, position } = await scoped.sourceWindow(file, request),
    { start, end, text, geometry } = window;
  return {
    start,
    end,
    text,
    geometry,
    offset,
    bytes: file.bytes,
    ...(file.sourceGeometry ? { sourceGeometry: file.sourceGeometry } : {}),
    ...(position ? { position } : {}),
  };
}

globalThis.onmessage = async ({ data }) => {
  if (data.cancel !== undefined) {
    queries.get(data.cancel)?.abort();
    return;
  }
  if (data.initialize) {
    if (packs) throw Error("navigation worker already initialized");
    if (data.resourcePort) {
      fileResources = new FileResourceClient(data.resourcePort);
      installWorkerFileReader(fileResources.read);
    }
    packs = new NavigationRecordLoader({ baseURL: data.baseURL, roots: data.roots });
    directRecords = data.directRecords === true;
    return;
  }
  if (data.loaded !== undefined) {
    const waiter = pending.get(data.loaded);
    if (!waiter) return;
    pending.delete(data.loaded);
    if (data.usePacks) {
      try {
        waiter.resolve((await packs.load(waiter.ref)) ?? (await loose(waiter.ref, true)));
      } catch (error) {
        waiter.reject(error);
      }
    } else if (data.error) waiter.reject(Error(data.error));
    else waiter.resolve(new Uint8Array(data.bytes));
    return;
  }
  const controller = new AbortController();
  queries.set(data.id, controller);
  try {
    const request = data.request?.index
      ? { ...data.request, index: packs.bind(data.request.index) }
      : data.request;
    const scoped = reader.withSignal(controller.signal);
    const result =
      request.op === "source-find"
        ? await scanSourceFind(scoped, request, controller.signal, (progress) => {
            if (!controller.signal.aborted) globalThis.postMessage({ id: data.id, progress });
          })
        : request.op === "source" && request.textOnly === true
          ? await sourceText(scoped, request)
          : await scoped.query(request);
    if (!controller.signal.aborted) globalThis.postMessage({ id: data.id, result });
  } catch (error) {
    if (!controller.signal.aborted) globalThis.postMessage({ id: data.id, error: error.message });
  } finally {
    queries.delete(data.id);
  }
};
