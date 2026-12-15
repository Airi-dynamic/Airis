import { validateSession } from "../../wargames/state";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { strFromU8, strToU8, unzlibSync, zlibSync } from "fflate";
import { isToyId, TOY_SPEC_BY_ID, type ToyLaunch, type ToyParameterValue } from "./portal-toy-registry";

type EncodedTypedArrayState = { encoding: "deflate-base64"; data: string };
export type ToyStateV1 = {
  schema: "airi-terminal-toy-state";
  version: 1;
  runtimeVersion: string;
  experiment: ToyLaunch["id"];
  modelVersion: 1;
  seed: string;
  step: number;
  parameters: Record<string, ToyParameterValue>;
  simulation: EncodedTypedArrayState;
  view: { quality: ToyLaunch["quality"]; camera?: unknown };
  checksum: string;
};

const typedArrays: Record<string, (values: number[]) => ArrayBufferView> = {
  Float32Array: (values) => Float32Array.from(values),
  Float64Array: (values) => Float64Array.from(values),
  Int32Array: (values) => Int32Array.from(values),
  Uint32Array: (values) => Uint32Array.from(values),
  Uint16Array: (values) => Uint16Array.from(values),
  Uint8Array: (values) => Uint8Array.from(values),
};
const replacer = (_key: string, value: unknown) =>
  ArrayBuffer.isView(value) && !(value instanceof DataView)
    ? { __airiTyped: value.constructor.name, values: Array.from(value as unknown as ArrayLike<number>) }
    : value;
const reviver = (_key: string, value: any) =>
  value && typeof value === "object" && typeof value.__airiTyped === "string" && Array.isArray(value.values)
    ? (typedArrays[value.__airiTyped]?.(value.values) ?? value)
    : value;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  return btoa(binary);
}
function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
async function sha256(value: string): Promise<string> {
  if (!crypto.subtle) return portableIndexCodec.digest(value);
  const bytes = Uint8Array.from(strToU8(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes.buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function encodeToyState(
  launch: ToyLaunch,
  step: number,
  workerState: unknown,
  runtimeVersion: string,
): Promise<string> {
  const compressed = zlibSync(strToU8(JSON.stringify(workerState, replacer)), { level: 6 });
  const body: Omit<ToyStateV1, "checksum"> = {
    schema: "airi-terminal-toy-state",
    version: 1,
    runtimeVersion,
    experiment: launch.id,
    modelVersion: 1,
    seed: launch.seed,
    step,
    parameters: launch.parameters,
    simulation: { encoding: "deflate-base64", data: bytesToBase64(compressed) },
    view: { quality: launch.quality },
  };
  const canonical = JSON.stringify(body);
  return `${JSON.stringify({ ...body, checksum: await sha256(canonical) }, null, 2)}\n`;
}

export async function decodeToyState(
  source: string,
  maxBytes: number,
): Promise<{ document: ToyStateV1; launch: ToyLaunch; workerState: any }> {
  if (new Blob([source]).size > maxBytes)
    throw new Error(`state file exceeds ${Math.round(maxBytes / 1048576)} MiB`);
  let document: any;
  try {
    document = JSON.parse(source);
  } catch {
    throw new Error("state file is not valid JSON");
  }
  if (document?.schema !== "airi-terminal-toy-state" || document.version !== 1)
    throw new Error("unsupported simulation state schema or version");
  if (document.modelVersion !== 1 || !isToyId(document.experiment))
    throw new Error("unknown experiment or model version");
  if (typeof document.seed !== "string" || !Number.isInteger(document.step) || document.step < 0)
    throw new Error("invalid seed or step");
  if (!document.parameters || typeof document.parameters !== "object" || Array.isArray(document.parameters))
    throw new Error("invalid parameters");
  const parameterEntries = Object.entries(document.parameters);
  const scalarOk = (value: unknown) =>
    ["string", "number", "boolean"].includes(typeof value) &&
    !(typeof value === "number" && !Number.isFinite(value));
  const valueOk = (value: unknown) =>
    scalarOk(value) || (Array.isArray(value) && value.length <= 64 && value.every(scalarOk));
  if (
    parameterEntries.length > 64 ||
    parameterEntries.some(([key, value]) => key.length > 80 || !valueOk(value))
  )
    throw new Error("invalid parameter values");
  if (!["auto", "low", "high"].includes(document.view?.quality)) throw new Error("invalid view settings");
  if (document.simulation?.encoding !== "deflate-base64" || typeof document.simulation.data !== "string")
    throw new Error("invalid simulation payload");
  const { checksum, ...body } = document;
  if (typeof checksum !== "string" || checksum !== (await sha256(JSON.stringify(body))))
    throw new Error("state checksum mismatch");
  let decoded: string;
  try {
    decoded = strFromU8(unzlibSync(base64ToBytes(document.simulation.data)));
  } catch {
    throw new Error("simulation payload is corrupt");
  }
  if (new Blob([decoded]).size > maxBytes * 4)
    throw new Error("expanded simulation state exceeds safety limit");
  let workerState: any;
  try {
    workerState = JSON.parse(decoded, reviver);
  } catch {
    throw new Error("simulation state is invalid");
  }
  let nodes = 0,
    typedBytes = 0;
  const inspect = (value: any, depth = 0): void => {
    if (depth > 24 || ++nodes > 500000) throw new Error("simulation state exceeds structural safety limit");
    if (typeof value === "number" && !Number.isFinite(value))
      throw new Error("simulation state contains a non-finite number");
    if (ArrayBuffer.isView(value)) {
      typedBytes += value.byteLength;
      if (typedBytes > maxBytes * 4) throw new Error("simulation arrays exceed safety limit");
      return;
    }
    if (Array.isArray(value)) {
      if (value.length > 500000) throw new Error("simulation array is too large");
      value.forEach((entry) => inspect(entry, depth + 1));
    } else if (value && typeof value === "object")
      Object.values(value).forEach((entry) => inspect(entry, depth + 1));
  };
  inspect(workerState);
  if (document.experiment === "wargames") {
    validateSession(workerState);
    if (
      workerState.launch.seed !== document.seed ||
      workerState.step !== document.step ||
      JSON.stringify(workerState.launch.parameters) !== JSON.stringify(document.parameters)
    )
      throw new Error("state metadata does not match game payload");
    return {
      document,
      launch: { ...workerState.launch, quality: document.view.quality, initialStep: 0 },
      workerState,
    };
  }
  if (
    !Number.isInteger(workerState?.w) ||
    !Number.isInteger(workerState?.h) ||
    workerState.w < 1 ||
    workerState.h < 1 ||
    workerState.w > 240 ||
    workerState.h > 120
  )
    throw new Error("simulation dimensions exceed safety limit");
  const launch: ToyLaunch = {
    id: document.experiment,
    preset: workerState?.launch?.preset || "",
    seed: document.seed,
    quality: document.view.quality,
    initialStep: 0,
    parameters: document.parameters,
  };
  if (
    !TOY_SPEC_BY_ID[launch.id].presets.includes(launch.preset) ||
    workerState?.launch?.id !== launch.id ||
    workerState?.launch?.seed !== launch.seed ||
    workerState?.step !== document.step
  )
    throw new Error("state metadata does not match simulation payload");
  const n = workerState.w * workerState.h,
    data = workerState.data;
  const typed = (value: unknown, kind: string, length: number) =>
    value instanceof typedArrays[kind]([]).constructor &&
    (value as ArrayBufferView).byteLength === length * (value as any).BYTES_PER_ELEMENT;
  const shapes: Record<ToyLaunch["id"], () => boolean> = {
    wargames: () => false,
    raytrace: () => typed(data?.sum, "Float32Array", n * 3) && typed(data?.sumSq, "Float32Array", n),
  };
  if (!shapes[launch.id]()) throw new Error("simulation array shape does not match experiment");
  return { document, launch, workerState };
}
