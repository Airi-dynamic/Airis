/** Exact byte RGB*alpha / alpha prefixes, followed by Float64 area sums.
 * Browser cold frames and compiler pyramids share the same source integration
 * and quantize only their final output; an intermediate mip is never input. */
export function createNativeAreaSampling() {
  function nativeAreaPrefix(data, width, height) {
    const stride = width * 4,
      prefix = new Uint32Array((height + 1) * stride);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < stride; x += 4) {
        const i = y * stride + x,
          next = i + stride,
          a = data[i + 3];
        prefix[next] = prefix[i] + data[i] * a;
        prefix[next + 1] = prefix[i + 1] + data[i + 1] * a;
        prefix[next + 2] = prefix[i + 2] + data[i + 2] * a;
        prefix[next + 3] = prefix[i + 3] + a;
      }
    return { prefix, width, height, stride };
  }
  /** A constant alpha plane needs no stored alpha prefix. Resetting RGB sums
   * every 256 rows keeps each exact byte sum in Uint16; Uint32 block bases
   * recover the original global prefix without rounding or resampling. */
  function compactNativeAreaPrefix(data, width, height) {
    const alpha = data[3];
    for (let at = 3; at < data.length; at += 4)
      if (data[at] !== alpha) return mixedNativeAreaPrefix(data, width, height);
    const blockRows = 256,
      count = Math.ceil(height / blockRows),
      stride = width * 3,
      prefix = new Uint16Array((height + count) * stride),
      blocks = new Uint32Array((count + 1) * stride);
    for (let block = 0; block < count; block++) {
      const from = block * blockRows,
        to = Math.min(height, from + blockRows);
      for (let y = from; y < to; y++) {
        const at = (y + block) * stride,
          next = at + stride;
        for (let x = 0; x < width; x++) {
          const input = (y * width + x) * 4,
            column = x * 3;
          prefix[next + column] = prefix[at + column] + data[input];
          prefix[next + column + 1] = prefix[at + column + 1] + data[input + 1];
          prefix[next + column + 2] = prefix[at + column + 2] + data[input + 2];
        }
      }
      const at = block * stride,
        next = at + stride,
        end = (to + block) * stride;
      for (let x = 0; x < stride; x++) blocks[next + x] = blocks[at + x] + prefix[end + x];
    }
    return { prefix, blocks, alpha, blockRows, width, height, stride };
  }
  /** RGB*alpha sums fit 24 bits per 256-row block; alpha fits 16 bits.
   * Split the integer limbs instead of rounding them or storing a bitmap too. */
  function mixedNativeAreaPrefix(data, width, height) {
    const blockRows = 256,
      count = Math.ceil(height / blockRows),
      stride = width * 4,
      highStride = width * 3,
      prefix = new Uint16Array((height + count) * stride),
      high = new Uint8Array((height + count) * highStride),
      blocks = new Uint32Array((count + 1) * stride);
    for (let block = 0; block < count; block++) {
      const from = block * blockRows,
        to = Math.min(height, from + blockRows);
      for (let y = from; y < to; y++) {
        const at = (y + block) * stride,
          next = at + stride,
          upper = (y + block) * highStride,
          nextUpper = upper + highStride;
        for (let x = 0; x < width; x++) {
          const input = (y * width + x) * 4,
            column = x * 4,
            upperColumn = x * 3,
            alpha = data[input + 3];
          for (let channel = 0; channel < 3; channel++) {
            const value =
              prefix[at + column + channel] +
              high[upper + upperColumn + channel] * 65536 +
              data[input + channel] * alpha;
            prefix[next + column + channel] = value;
            high[nextUpper + upperColumn + channel] = value >>> 16;
          }
          prefix[next + column + 3] = prefix[at + column + 3] + alpha;
        }
      }
      const at = block * stride,
        next = at + stride,
        end = (to + block) * stride,
        upper = (to + block) * highStride;
      for (let x = 0; x < width; x++) {
        const column = x * 4,
          upperColumn = x * 3;
        for (let channel = 0; channel < 3; channel++)
          blocks[next + column + channel] =
            blocks[at + column + channel] +
            prefix[end + column + channel] +
            high[upper + upperColumn + channel] * 65536;
        blocks[next + column + 3] = blocks[at + column + 3] + prefix[end + column + 3];
      }
    }
    return { prefix, high, blocks, blockRows, width, height, stride };
  }
  const point = (t, height, stride) => {
    const row = Math.max(0, Math.min(height - 1, Math.floor(t)));
    return { offset: row * stride, fraction: t - row };
  };
  function accumulateNativeAreaRow(sums, source, from, to, sourceDivisor) {
    const { prefix, height, stride } = source,
      start = point(from, height, stride),
      finish = point(to, height, stride);
    if (source.high) {
      const { blocks, high, blockRows, width } = source,
        startRow = start.offset / stride,
        finishRow = finish.offset / stride,
        startBlock = Math.floor(startRow / blockRows),
        finishBlock = Math.floor(finishRow / blockRows),
        highStride = width * 3;
      for (let x = 0; x < width; x++) {
        const output = x * 4,
          a = start.offset + startBlock * stride + output,
          b = finish.offset + finishBlock * stride + output,
          upperA = (startRow + startBlock) * highStride + x * 3,
          upperB = (finishRow + finishBlock) * highStride + x * 3,
          baseA = startBlock * stride + output,
          baseB = finishBlock * stride + output;
        for (let channel = 0; channel < 3; channel++) {
          const valueA = prefix[a + channel] + high[upperA + channel] * 65536,
            valueB = prefix[b + channel] + high[upperB + channel] * 65536,
            nextA = prefix[a + stride + channel] + high[upperA + highStride + channel] * 65536,
            nextB = prefix[b + stride + channel] + high[upperB + highStride + channel] * 65536;
          sums[output + channel] +=
            (blocks[baseB + channel] +
              valueB +
              finish.fraction * (nextB - valueB) -
              (blocks[baseA + channel] + valueA) -
              start.fraction * (nextA - valueA)) *
            sourceDivisor;
        }
        sums[output + 3] +=
          (blocks[baseB + 3] +
            prefix[b + 3] +
            finish.fraction * (prefix[b + stride + 3] - prefix[b + 3]) -
            (blocks[baseA + 3] + prefix[a + 3]) -
            start.fraction * (prefix[a + stride + 3] - prefix[a + 3])) *
          sourceDivisor;
      }
      return;
    }
    if (source.blocks) {
      const { blocks, alpha, blockRows, width } = source,
        startRow = start.offset / stride,
        finishRow = finish.offset / stride,
        startBlock = Math.floor(startRow / blockRows),
        finishBlock = Math.floor(finishRow / blockRows),
        alphaArea =
          (finishRow * alpha + finish.fraction * alpha - startRow * alpha - start.fraction * alpha) *
          sourceDivisor;
      for (let x = 0; x < width; x++) {
        const column = x * 3,
          output = x * 4,
          a = start.offset + startBlock * stride + column,
          b = finish.offset + finishBlock * stride + column,
          baseA = startBlock * stride + column,
          baseB = finishBlock * stride + column;
        for (let channel = 0; channel < 3; channel++)
          sums[output + channel] +=
            ((blocks[baseB + channel] + prefix[b + channel]) * alpha +
              finish.fraction * ((prefix[b + stride + channel] - prefix[b + channel]) * alpha) -
              (blocks[baseA + channel] + prefix[a + channel]) * alpha -
              start.fraction * ((prefix[a + stride + channel] - prefix[a + channel]) * alpha)) *
            sourceDivisor;
        sums[output + 3] += alphaArea;
      }
      return;
    }
    for (let x = 0; x < stride; x++) {
      const a = start.offset + x,
        b = finish.offset + x;
      sums[x] +=
        (prefix[b] +
          finish.fraction * (prefix[b + stride] - prefix[b]) -
          prefix[a] -
          start.fraction * (prefix[a + stride] - prefix[a])) *
        sourceDivisor;
    }
  }
  function quantizeNativeAreaRow(sums, output, at, divisor) {
    for (let x = 0; x < sums.length; x += 4) {
      const alpha = sums[x + 3];
      if (alpha > 0) {
        output[at + x] = Math.max(0, Math.min(255, Math.round(sums[x] / alpha)));
        output[at + x + 1] = Math.max(0, Math.min(255, Math.round(sums[x + 1] / alpha)));
        output[at + x + 2] = Math.max(0, Math.min(255, Math.round(sums[x + 2] / alpha)));
      }
      output[at + x + 3] = Math.max(0, Math.min(255, Math.round(alpha / divisor)));
    }
  }

  return { nativeAreaPrefix, compactNativeAreaPrefix, accumulateNativeAreaRow, quantizeNativeAreaRow };
}
export const { nativeAreaPrefix, compactNativeAreaPrefix, accumulateNativeAreaRow, quantizeNativeAreaRow } =
  createNativeAreaSampling();
