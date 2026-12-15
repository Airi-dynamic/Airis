import { minimapNativeFrameThread } from "./minimap-native-frame.worker";
import {
  createNativeAreaSampling,
  type compactNativeAreaPrefix,
} from "../../../shared/minimap/minimap-area-sampling.mjs";

export type NativeFrameReply = {
  bitmap?: ImageBitmap;
  prefix?: ReturnType<typeof compactNativeAreaPrefix>;
  area?: Float64Array;
};

/** One bounded native reduction, shared by fine sources and unquantized tiers. */
export function createNativeFrameJob(lifetime: AbortSignal) {
  const url = URL.createObjectURL(
      new Blob(
        ["(" + minimapNativeFrameThread.toString() + ")(" + createNativeAreaSampling.toString() + ")"],
        {
          type: "text/javascript",
        },
      ),
    ),
    worker = new Worker(url, { name: "airi-native-map-area" });
  let serial = 0,
    waiting: { id: number; resolve(value: NativeFrameReply): void; reject(error: unknown): void } | undefined;
  const stop = () => {
    worker.terminate();
    waiting?.reject(lifetime.reason);
    waiting = undefined;
  };
  lifetime.addEventListener("abort", stop, { once: true });
  worker.onmessage = ({ data }) => {
    const job = waiting;
    if (!job || job.id !== data.id) {
      data.bitmap?.close();
      return;
    }
    data.error ? job.reject(Error(data.error)) : job.resolve(data);
    waiting = undefined;
  };
  worker.onerror = (event) => {
    event.preventDefault();
    waiting?.reject(Error(event.message));
    waiting = undefined;
  };
  return {
    send(input: object, transfer: Transferable[] = []) {
      return new Promise<NativeFrameReply>((resolve, reject) => {
        lifetime.throwIfAborted();
        const id = ++serial;
        waiting = { id, resolve, reject };
        worker.postMessage({ ...input, id }, transfer);
      });
    },
    dispose() {
      lifetime.removeEventListener("abort", stop);
      stop();
      URL.revokeObjectURL(url);
    },
  };
}
