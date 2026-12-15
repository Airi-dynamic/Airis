import path from "node:path";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { prepareCmakeRuntime } from "../../index/cpp/index-cmake-installation.mjs";
import { preparePythonWheels } from "../../index/python/index-python-wheels-installation.mjs";

const ninjaWheels = {
  darwin: [
    "3c/74/d02409ed2aa865e051b7edda22ad416a39d81a84980f544f8de717cab133",
    "macosx_10_9_universal2",
    "fa2a8bfc62e31b08f83127d1613d10821775a0eb334197154c4d6067b7068ff1",
  ],
  "linux-x64": [
    "ed/de/0e6edf44d6a04dabd0318a519125ed0415ce437ad5a1ec9b9be03d9048cf",
    "manylinux2014_x86_64.manylinux_2_17_x86_64",
    "fb46acf6b93b8dd0322adc3a4945452a4e774b75b91293bafcc7b7f8e6517dfa",
  ],
  "linux-arm64": [
    "8e/de/6e1cd6b84b412ac1ef327b76f0641aeb5dcc01e9d3f9eee0286d0c34fd93",
    "manylinux2014_aarch64.manylinux_2_17_aarch64",
    "3d00c692fb717fd511abeb44b8c5d00340c36938c12d6538ba989fe764e79630",
  ],
};

export async function nativeBuildEnvironment(root, { signal, pinnedCmake = false } = {}) {
  const environment = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
  const available = async (name) => {
    for (const directory of (environment.PATH ?? "").split(path.delimiter).filter(Boolean)) {
      try {
        const file = path.join(directory, name);
        if ((await stat(file)).isFile()) {
          await access(file, constants.X_OK);
          return true;
        }
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw error;
      }
    }
    return false;
  };
  const addTool = (directory) => {
    environment.PATH = [directory, environment.PATH].filter(Boolean).join(path.delimiter);
  };
  if (pinnedCmake || !(await available("cmake")))
    addTool(path.dirname((await prepareCmakeRuntime(root, { signal })).command));
  if (!(await available("ninja"))) {
    const platform = process.platform === "darwin" ? "darwin" : `${process.platform}-${process.arch}`;
    const wheel = ninjaWheels[platform];
    if (!wheel) throw Error("no Ninja runtime for " + platform);
    const [repositoryPath, tag, sha256] = wheel;
    const name = `ninja-1.13.0-py3-none-${tag}.whl`;
    const runtime = await preparePythonWheels(
      root,
      [{ name, url: `https://files.pythonhosted.org/packages/${repositoryPath}/${name}`, sha256 }],
      { required: [], executables: ["ninja"], signal },
    );
    addTool(path.join(runtime.directory, "bin"));
  }
  return environment;
}
