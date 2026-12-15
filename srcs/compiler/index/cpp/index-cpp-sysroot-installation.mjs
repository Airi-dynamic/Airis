/** The declared Linux target's GCC 10 headers are SDK source inputs even when
 * the language server itself runs on macOS. Restore their original package. */
import path from "node:path";
import { stat } from "node:fs/promises";
import { installRuntimeArchive } from "../index-runtime-archive.mjs";

const directories = ["usr/include/c++/10", "usr/include/x86_64-linux-gnu/c++/10"];
export async function prepareGcc10Headers(root, { signal } = {}) {
  const name = "libstdc++-10-dev_10.2.1-6_amd64.deb";
  const directory = await installRuntimeArchive(
    root,
    {
      name,
      url: "https://deb.debian.org/debian/pool/main/g/gcc-10/" + name,
      sha256: "20b1f56863dcc5f187d6cb53b2aa6149bd013be4ec67e10c2c31a22fda619a01",
      headerDirectories: directories,
      required: ["usr/include/c++/10/vector", "usr/include/x86_64-linux-gnu/c++/10/bits/c++config.h"],
    },
    { signal },
  );
  return directories.map((relative) => path.join(directory, relative));
}

export async function prepareCppSysrootInstallation(root, clangd, { signal } = {}) {
  const missing = [];
  for (const input of clangd?.nativeToolchain?.inputs ?? []) {
    const relative = directories.find((directory) => input.directory.endsWith("/" + directory));
    if (!relative) continue;
    if (
      !(await stat(input.directory).catch((error) => {
        if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
        throw error;
      }))
    )
      missing.push({ from: input.directory, relative });
  }
  if (!missing.length) return [];
  const installed = await prepareGcc10Headers(root, { signal });
  return [...new Map(missing.map((input) => [input.from, input])).values()].map(({ from, relative }) => ({
    from,
    to: installed[directories.indexOf(relative)],
  }));
}
