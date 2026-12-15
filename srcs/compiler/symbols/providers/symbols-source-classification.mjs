/** Source roles and opaque assets shared by local and Git snapshots. */
import path from "node:path";

// A classification change creates a new snapshot identity for inventories
// whose paths use the changed rules. Existing toolchain evidence names the
// old snapshot for inventories with the same roles.
export const SOURCE_CLASSIFICATION_ABI = "source-classification/4";
export const PREVIOUS_SOURCE_CLASSIFICATION_ABI = "source-classification/3";

export function sourceClassificationAbiForPaths(paths) {
  return paths.some((file) => /\.[cm]ts$/iu.test(file))
    ? SOURCE_CLASSIFICATION_ABI
    : PREVIOUS_SOURCE_CLASSIFICATION_ABI;
}

const extensions = {
  c: "c",
  h: "c/c++",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  "c++": "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  inl: "cpp",
  inc: "c/c++",
  go: "go",
  proto: "protobuf",
  py: "python",
  pyi: "python",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  rs: "rust",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "fish",
  pl: "perl",
  pm: "perl",
  rb: "ruby",
  lua: "lua",
  sql: "sql",
  cmake: "cmake",
  mk: "make",
  s: "assembly",
  asm: "assembly",
  m: "objective-c",
  mm: "objective-c++",
  cs: "csharp",
  scala: "scala",
  swift: "swift",
  php: "php",
  r: "r",
  f: "fortran",
  f90: "fortran",
  cu: "cuda",
  cuh: "cuda",
  vue: "vue",
  svelte: "svelte",
  html: "html",
  htm: "html",
  css: "css",
  scss: "scss",
  sass: "sass",
  less: "less",
  bzl: "starlark",
  bazel: "starlark",
  build: "starlark",
  vim: "vimscript",
  service: "systemd-unit",
};
const data = new Set([
  "md",
  "txt",
  "rst",
  "json",
  "yaml",
  "yml",
  "toml",
  "xml",
  "properties",
  "ini",
  "conf",
  "cfg",
  "list",
  "lock",
  "sum",
  "mod",
  "work",
  "csv",
  "tsv",
  "html",
  "htm",
  "css",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "ico",
  "icc",
  "webp",
  "pdf",
  "zip",
  "gz",
  "bz2",
  "xz",
  "tar",
  "jar",
  "war",
  "bin",
  "so",
  "a",
  "o",
  "exe",
  "dll",
  "ttf",
  "woff",
  "woff2",
  "patch",
  "diff",
  "log",
  "pem",
  "crt",
  "key",
]);

export function classifySource(file) {
  const name = path.posix.basename(file);
  if (name === ".bazelrc") return { language: "bazelrc" };
  if (["record.config", "ip_allow.config", "plugin.config", "remap.config"].includes(name))
    return { language: "ats-config" };
  if (name === "sources.list.bullseye") return { language: "apt-sources" };
  if (name === "CMakeLists.txt") return { language: "cmake" };
  if (/^(?:GNUmakefile|[Mm]akefile)(?:\..*)?$/.test(name)) return { language: "make" };
  if (/^(?:Dockerfile|Containerfile)(?:\..*)?$/.test(name) || name.endsWith(".Dockerfile"))
    return { language: "dockerfile" };
  if (["BUILD", "WORKSPACE", "WORKSPACE.bzlmod"].includes(name)) return { language: "starlark" };
  if (["bashrc", ".bashrc", ".profile", ".bash_profile"].includes(name)) return { language: "shell" };
  if (["vimrc", ".vimrc"].includes(name)) return { language: "vimscript" };
  const extension = path.posix.extname(name).slice(1).toLowerCase();
  if (Object.hasOwn(extensions, extension)) return { language: extensions[extension] };
  if (
    data.has(extension) ||
    /^(?:LICENSE|COPYING|NOTICE|AUTHORS|README|CHANGELOG)(?:\..*)?$/i.test(name) ||
    [
      ".gitignore",
      ".gitattributes",
      ".gitmodules",
      ".editorconfig",
      ".clang-format",
      ".dockerignore",
    ].includes(name)
  )
    return { kind: "data" };
  return { kind: "unclassified" };
}

// Git tree identities still cover these opaque assets. Semantic providers do
// not consume link-time archives or images, so materializing them adds I/O only.
const OPAQUE_DATA = new Set([
  "a",
  "so",
  "o",
  "obj",
  "lib",
  "dll",
  "exe",
  "bin",
  "jar",
  "war",
  "zip",
  "gz",
  "bz2",
  "xz",
  "tar",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "ico",
  "icc",
  "webp",
  "pdf",
  "ttf",
  "woff",
  "woff2",
  "mp4",
  "mp3",
  "svg",
]);
export function opaqueSnapshotAsset(name) {
  return (
    OPAQUE_DATA.has(path.posix.extname(name).slice(1).toLowerCase()) && classifySource(name).kind === "data"
  );
}
