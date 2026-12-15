import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
/** Pinned jSquash/libwebp WASM, embedded in the portable compiler. No network
 * or platform image executable is needed while building a document.
 * Source/API: https://github.com/jamsinclair/jSquash/tree/main/packages/webp */
export function buildMinimapLosslessRuntime() {
  return (async () => {
    const files = ["webp_enc.wasm", "webp_enc_simd.wasm"];
    const binaries = Object.fromEntries(
      await Promise.all(
        files.map(async (name) => [
          name,
          "data:application/wasm;base64," +
            (await readFile(require.resolve("@jsquash/webp/codec/enc/" + name))).toString("base64"),
        ]),
      ),
    );
    const source = `import encode,{init} from '@jsquash/webp/encode.js';
 const binaries=${JSON.stringify(binaries)};
 window.minimapLosslessReady=init({locateFile(path){const value=binaries[path.split('/').at(-1)];if(!value)throw Error('Unknown embedded image codec: '+path);return value;}});
 window.minimapLosslessEncode=async source=>{
  await window.minimapLosslessReady;
  const image=new Image();image.src=source;await image.decode();
  const canvas=document.createElement('canvas');canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;
  const context=canvas.getContext('2d',{willReadFrequently:true});context.drawImage(image,0,0);
  const data=context.getImageData(0,0,canvas.width,canvas.height);canvas.width=canvas.height=1;image.src='';
  // Bound build CPU per strip. Keep exact lossless pixels and the browser
  // verification below; exhaustive compression cost seconds per small tile.
  const bytes=new Uint8Array(await encode(data,{lossless:1,near_lossless:100,exact:1,quality:30,method:1,alpha_quality:100}));
  let encoded;if(bytes.toBase64)encoded=bytes.toBase64();else{let text='';for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));encoded=btoa(text);}
  const candidate='data:image/webp;base64,'+encoded;
  if(candidate.length>=source.length)return source;
  // PNG and WebP decoders can round premultiplied translucent channels
  // differently. Verify the actual browser pixels, not just codec settings.
  const check=new Image();check.src=candidate;await check.decode();
  canvas.width=data.width;canvas.height=data.height;context.clearRect(0,0,data.width,data.height);context.drawImage(check,0,0);
  const actual=context.getImageData(0,0,data.width,data.height).data;check.src='';canvas.width=canvas.height=1;
  for(let i=0;i<actual.length;i++)if(actual[i]!==data.data[i])return source;
  return candidate;
 };`;
    return (
      await build({
        stdin: {
          contents: source,
          resolveDir: fileURLToPath(new URL("../../../", import.meta.url)),
          loader: "js",
        },
        bundle: true,
        write: false,
        minify: true,
        format: "iife",
        platform: "browser",
        target: "es2022",
        logLevel: "silent",
      })
    ).outputFiles[0].text;
  })();
}
