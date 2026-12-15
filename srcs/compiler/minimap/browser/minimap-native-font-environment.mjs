import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, realpath } from "node:fs/promises";
import { InputSnapshot } from "../../storage/dependencies/inputs.mjs";
import { atomicWrite } from "../../content/content-store-host.mjs";
import { keyOf } from "../../storage/content-identity.mjs";

const execute = promisify(execFile),
  observations = new Map();
const catalog = async () => {
  const fonts = (
      await execute("fc-list", ["--format=%{file}\t%{index}\t%{postscriptname}\t%{family}\t%{style}\n"], {
        maxBuffer: 64 * 1024 ** 2,
      })
    ).stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .sort(),
    config = (await execute("fc-conflist", [], { maxBuffer: 64 * 1024 ** 2 })).stdout
      .split("\n")
      .filter((line) => line.startsWith("+ ")),
    files = [
      ...fonts.map((line) => line.split("\t", 1)[0]),
      ...config.map((line) => /^\+ (.*?): /u.exec(line)?.[1]),
    ];
  // Fontconfig can report a built-in "memory" configuration in containers.
  // There are no filesystem bytes from which to prove reusable raster output.
  if (files.some((file) => !file || !path.isAbsolute(file))) return null;
  return { fonts, config, files: [...new Set(files)] };
};
/** Private Linux capture can identify its real system/fallback font bytes and
 * Fontconfig mappings. Other hosts decline this additional reuse capability;
 * two canvas probe strings are never treated as the system-font identity. */
export function prepareNativeFontEnvironment(
  root = fileURLToPath(new URL("../../../../.cache/site/compiler/shared", import.meta.url)),
) {
  if (process.platform !== "linux") return Promise.resolve(null);
  const file = path.resolve(root, "native-font-inputs.json");
  let pending = observations.get(file);
  if (pending) return pending;
  pending = (async () => {
    let initial;
    try {
      initial = await catalog();
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    if (!initial) return null;
    const saved = await readFile(file, "utf8")
        .then(JSON.parse)
        .catch((error) => {
          if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
          throw error;
        }),
      snapshot = new InputSnapshot(saved?.version === 1 ? saved.records : {}),
      inputs = [];
    for (const source of initial.files) {
      const target = await realpath(source),
        hash = await snapshot.hash(target);
      snapshot.bytes.delete(target);
      inputs.push({ source, target, hash });
    }
    const locale = Object.fromEntries(
        [
          "LANG",
          "LC_ALL",
          "LC_CTYPE",
          "FC_LANG",
          "FREETYPE_PROPERTIES",
          "FONTCONFIG_FILE",
          "FONTCONFIG_PATH",
        ].map((name) => [name, process.env[name] ?? null]),
      ),
      identity = keyOf("native-font-environment/1", initial.fonts, initial.config, locale, inputs);
    await atomicWrite(file, JSON.stringify({ version: 1, records: snapshot.records }));
    let checking;
    const assertCurrent = () =>
      (checking ??= (async () => {
        const current = await catalog();
        if (!current || keyOf(current.fonts, current.config) !== keyOf(initial.fonts, initial.config))
          throw Error("Native font catalog changed during production");
        for (const input of inputs) {
          if (input.source !== input.target && (await realpath(input.source)) !== input.target)
            throw Error("Native font mapping changed during production");
          if ((await snapshot.hash(input.target)) !== input.hash)
            throw Error("Native font bytes changed during production");
          snapshot.bytes.delete(input.target);
        }
      })().finally(() => {
        checking = undefined;
      }));
    return { key: identity, assertCurrent };
  })();
  observations.set(file, pending);
  pending.catch(() => {
    if (observations.get(file) === pending) observations.delete(file);
  });
  return pending;
}
