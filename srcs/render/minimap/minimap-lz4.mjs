/** lz4-wasm 0.9.2 ABI adapter. The upstream wasm-bindgen glue is MIT licensed
 * (Pascal Seitz). Unlike its copying API, consume() keeps the decoded view in
 * WASM until the synchronous consumer has finished. No borrowed view may escape. */
export async function createMinimapCodec(bytes) {
  let wasm;
  const heap = Array(36).fill(undefined),
    decoder = new TextDecoder();
  const result = await WebAssembly.instantiate(bytes, {
    "./lz4_wasm_bg.js": {
      __wbindgen_string_new(ptr, size) {
        const id = heap.findIndex((v, i) => i >= 36 && v === undefined);
        const slot = id < 0 ? heap.length : id;
        heap[slot] = decoder.decode(new Uint8Array(wasm.memory.buffer, ptr, size));
        return slot;
      },
    },
  });
  wasm = result.instance.exports;
  const invoke = (operation, input, expected, consume) => {
    if (!(input instanceof Uint8Array) || !input.length) throw Error("Empty minimap codec input");
    if (
      operation === "decompress" &&
      (input.length < 5 || new DataView(input.buffer, input.byteOffset, 4).getUint32(0, true) !== expected)
    )
      throw Error("Minimap decoded size mismatch");
    const ret = wasm.__wbindgen_add_to_stack_pointer(-16);
    let output = 0,
      size = 0;
    try {
      const ptr = wasm.__wbindgen_malloc(input.length);
      new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
      // The Rust Vec argument transfers ownership of the input allocation.
      wasm[operation](ret, ptr, input.length);
      const values = new Int32Array(wasm.memory.buffer, ret, 4);
      if (operation === "decompress" && values[3]) {
        const error = heap[values[2]];
        heap[values[2]] = undefined;
        throw Error(String(error));
      }
      output = values[0] >>> 0;
      size = values[1] >>> 0;
      if (operation === "decompress" && size !== expected) throw Error("Invalid minimap pixel length");
      const answer = consume(new Uint8Array(wasm.memory.buffer, output, size));
      if (answer && typeof answer.then === "function")
        throw Error("Minimap pixel consumer must be synchronous");
      return answer;
    } finally {
      if (output) wasm.__wbindgen_free(output, size);
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  };
  return {
    compress: (input) => invoke("compress", input, 0, (output) => output.slice()),
    consume(input, expected, consumer) {
      if (!Number.isSafeInteger(expected) || expected < 4 || expected > 4 * 1024 * 1024)
        throw Error("Minimap block exceeds decode bound");
      return invoke("decompress", input, expected, consumer);
    },
    get heapBytes() {
      return wasm.memory.buffer.byteLength;
    },
  };
}
