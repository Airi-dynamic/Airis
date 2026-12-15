import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clangFormat } from "./clang-format.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const check = process.argv[2] === "--check";
const files = process.env.AIRI_DOCS_ASSEMBLED_SITE
  ? Object.keys(JSON.parse(readFileSync(path.join(root, ".site-inputs.json"), "utf8")).sources)
  : execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "Makefile", "make", "srcs"],
      { cwd: root, encoding: "utf8" },
    )
      .split("\0")
      .filter((file) => file && existsSync(path.join(root, file)));

const clang = [await clangFormat(), "--style=file"];
const formatters = {
  ".awk": ["gawk", "--pretty-print=-", "-f"],
  ".cc": clang,
  ".cpp": clang,
  ".go": ["gofmt"],
  ".mod": ["go", "mod", "edit", "-fmt", "-print"],
  ".sh": ["shfmt", "-i", "2", "-ci"],
};
const makefiles = files.filter((file) => file === "Makefile" || /^make\/.*\.mk$/u.test(file));
const makeFormatter = [
  "uvx",
  "--from",
  "mbake==1.5.0",
  "mbake",
  "format",
  "--config",
  "srcs/tools/mbake.toml",
];
const nativeFiles = files.filter(
  (file) =>
    file.startsWith("srcs/") &&
    Object.hasOwn(formatters, path.extname(file)) &&
    !file.startsWith("srcs/tests/fixtures/") &&
    // Playground fixtures are indexed byte-for-byte; their trees are pinned in symbol locks.
    !file.startsWith("srcs/playground/") &&
    // The toolchain recipe verifies these fixture bytes against pinned hashes.
    !file.startsWith("srcs/toolchains/clangd17-deterministic-ties/"),
);

function format([command, ...args], file) {
  try {
    return execFileSync(command, args, {
      cwd: root,
      input: file === undefined ? undefined : readFileSync(path.join(root, file)),
      stdio: ["pipe", "pipe", "inherit"],
    });
  } catch (error) {
    if (error.code === "ENOENT") throw Error(`make format 缺少 ${command}`, { cause: error });
    throw error;
  }
}

const edits = [];
for (const file of [...makefiles, ...nativeFiles]) {
  const name = path.join(root, file);
  const original = readFileSync(name);
  const formatter =
    file === "srcs/ops/dev-env.sh"
      ? ["shfmt", "-ln", "zsh", "-i", "2", "-ci"]
      : formatters[path.extname(file)];
  const formatted = makefiles.includes(file)
    ? format([...makeFormatter, "--stdin"], file)
    : format([...formatter, file]);
  if (!formatted.equals(original)) edits.push({ file, name, formatted });
}
for (const { file, name, formatted } of edits) {
  console.log(file);
  if (!check) writeFileSync(name, formatted);
}
if (check && edits.length) process.exitCode = 1;
