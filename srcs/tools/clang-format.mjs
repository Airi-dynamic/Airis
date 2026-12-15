import path from "node:path";
import { fileURLToPath } from "node:url";
import wheels from "./clang-format-wheels.json" with { type: "json" };

const root = fileURLToPath(new URL("../..", import.meta.url));
let installation;

async function install() {
  const platform = `${process.platform}-${process.arch}`;
  const wheel = wheels[platform];
  if (!wheel) throw Error(`没有 ${platform} 的 clang-format 发行包，可用 DOCS_CLANG_FORMAT 指定可执行文件`);
  const { preparePythonWheels } =
    await import("../compiler/index/python/index-python-wheels-installation.mjs");
  // pip creates a launcher whose shebang points to its staging directory.
  // Run the wheel's native executable directly after atomic installation.
  const binary = "clang_format/data/bin/clang-format";
  const { packages } = await preparePythonWheels(root, [wheel], { required: [binary] });
  return path.join(packages, binary);
}

export function clangFormat() {
  return process.env.DOCS_CLANG_FORMAT || (installation ??= install());
}
