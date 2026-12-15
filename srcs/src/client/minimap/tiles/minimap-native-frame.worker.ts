import type { createNativeAreaSampling } from "../../../shared/minimap/minimap-area-sampling.mjs";

declare const self: {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent) => void) | null;
};
export function minimapNativeFrameThread(createSampling: typeof createNativeAreaSampling) {
  const { compactNativeAreaPrefix, accumulateNativeAreaRow, quantizeNativeAreaRow } = createSampling();
  let frame:
    | { width: number; height: number; from: number; divisor: number; keepArea?: boolean; sums: Float64Array }
    | undefined;
  const canvas = new OffscreenCanvas(1, 1),
    context = canvas.getContext("2d", { willReadFrequently: true })!;
  self.onmessage = ({ data }) => {
    try {
      if (data.type === "start") {
        frame = undefined;
        frame = {
          ...data,
          divisor: data.divisor ?? (data.to - data.from) / data.height,
          sums: new Float64Array(data.width * data.height * 4),
        };
      } else if (data.type === "append-area") {
        const current = frame!,
          stride = current.width * 4;
        for (let row = data.from; row < data.to; row++) {
          const at = Math.floor((row - data.first) / 2) * stride,
            source = Math.max(0, Math.min(data.sourceHeight - 1, row - data.sourceFrom)) * stride;
          for (let x = 0; x < stride; x++) current.sums[at + x] += data.area[source + x];
        }
      } else if (data.type === "append") {
        const current = frame!,
          { bitmap, from, to, imageTop, sourceDivisor } = data;
        let source = data.prefix;
        if (!source) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          context.clearRect(0, 0, canvas.width, canvas.height);
          context.drawImage(bitmap, 0, 0);
          bitmap.close();
          source = compactNativeAreaPrefix(
            context.getImageData(0, 0, canvas.width, canvas.height).data,
            canvas.width,
            canvas.height,
          );
        }
        const stride = current.width * 4;
        for (
          let y = Math.max(0, Math.floor((from - current.from) / current.divisor));
          y < Math.min(current.height, Math.ceil((to - current.from) / current.divisor));
          y++
        ) {
          const begin = Math.max(from, current.from + y * current.divisor),
            end = Math.min(to, current.from + (y + 1) * current.divisor);
          if (end > begin)
            accumulateNativeAreaRow(
              current.sums.subarray(y * stride, (y + 1) * stride),
              source,
              (begin - imageTop) / sourceDivisor,
              (end - imageTop) / sourceDivisor,
              sourceDivisor,
            );
        }
        if (data.keepPrefix) {
          self.postMessage({ id: data.id, prefix: source }, [
            source.prefix.buffer,
            ...(source.blocks ? [source.blocks.buffer] : []),
            ...(source.high ? [source.high.buffer] : []),
          ]);
          return;
        }
      } else if (data.type === "finish") {
        const current = frame!,
          stride = current.width * 4,
          output = new Uint8ClampedArray(stride * current.height);
        for (let y = 0; y < current.height; y++)
          quantizeNativeAreaRow(
            current.sums.subarray(y * stride, (y + 1) * stride),
            output,
            y * stride,
            current.divisor,
          );
        canvas.width = current.width;
        canvas.height = current.height;
        context.putImageData(new ImageData(output, current.width, current.height), 0, 0);
        const bitmap = canvas.transferToImageBitmap();
        frame = undefined;
        self.postMessage({ id: data.id, bitmap, ...(current.keepArea ? { area: current.sums } : {}) }, [
          bitmap,
          ...(current.keepArea ? [current.sums.buffer] : []),
        ]);
        return;
      }
      self.postMessage({ id: data.id });
    } catch (error) {
      data.bitmap?.close();
      frame = undefined;
      self.postMessage({ id: data.id, error: String(error) });
    }
  };
}
