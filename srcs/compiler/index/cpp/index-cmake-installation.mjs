/** Restore the declared CMake release on the current host. */
import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { digest } from "../../storage/content-identity.mjs";
import { preparePythonWheels } from "../python/index-python-wheels-installation.mjs";

const binaryDigest = "576c050dab1e1418b6703b5cfb523330567683dad0c60a5ff9cc23128143812e";
const binary = "cmake/data/bin/cmake";
const releases = {
  "linux-x64": {
    name: "cmake-3.31.10-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl",
    url: "https://files.pythonhosted.org/packages/f4/2e/cefc60143950ca1a8dda26d4c8484e6fc406db16e7ca098ebae549de35f9/cmake-3.31.10-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl",
    sha256: "2f766bb46367e5e0559fa33184653754bce044583a06014dcaebf8e6dff8a1f1",
  },
  "linux-arm64": {
    name: "cmake-3.31.10-py3-none-manylinux_2_17_aarch64.manylinux2014_aarch64.whl",
    url: "https://files.pythonhosted.org/packages/b1/6c/d629c3b6a30105f5946e754b42d6ce84be36c190cc70b70fb2eb8a0ffc37/cmake-3.31.10-py3-none-manylinux_2_17_aarch64.manylinux2014_aarch64.whl",
    sha256: "a4a5615f31f692c9b9aa8b365704e4b76172348af6fa40e16fea3f118bb01194",
  },
  darwin: {
    name: "cmake-3.31.10-py3-none-macosx_10_10_universal2.whl",
    url: "https://files.pythonhosted.org/packages/99/3b/6ed408a99709808df4014bead522e075f0e8d1100e6d886eb5bc30fee04e/cmake-3.31.10-py3-none-macosx_10_10_universal2.whl",
    sha256: "ad697643a00d9ba85179590a383c4f7401169b55ebf4b8b2938daf28c6bdeb6d",
  },
};

export async function prepareCmakeRuntime(root, { signal } = {}) {
  const source =
    releases[process.platform + "-" + process.arch] ??
    (process.platform === "darwin" && ["arm64", "x64"].includes(process.arch) ? releases.darwin : null);
  if (!source) throw Error("CMake 3.31.10 has no declared host distribution");
  const runtime = await preparePythonWheels(root, [source], {
    required: [binary, "cmake/data/share/cmake-3.31/Modules/CMake.cmake"],
    signal,
  });
  const command = path.join(runtime.packages, binary);
  const actual = digest(await readFile(command));
  if (process.platform === "linux" && process.arch === "x64" && actual !== binaryDigest)
    throw Error("installed CMake binary differs from the locked digest");
  return {
    command,
    directory: path.join(runtime.packages, "cmake/data"),
    sha256: actual,
    version: "3.31.10",
    source,
  };
}

export async function prepareCmakeInstallation(root, clangd, signal) {
  if (clangd?.cmakeSha256 !== binaryDigest) return;
  if (
    await stat(clangd.cmakeCommand).catch((error) => {
      if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
      throw error;
    })
  )
    return;
  const runtime = await prepareCmakeRuntime(root, { signal });
  clangd.cmakeCommand = runtime.command;
  clangd.cmakeSha256 = runtime.sha256;
}
