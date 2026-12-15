/** The original pure Python distributions used by the formal Jedi provider. */
import { preparePythonWheels } from "./index-python-wheels-installation.mjs";

const wheels = [
  {
    name: "jedi-0.19.2-py2.py3-none-any.whl",
    url: "https://files.pythonhosted.org/packages/c0/5a/9cac0c82afec3d09ccd97c8b6502d48f165f9124db81b4bcb90b4af974ee/jedi-0.19.2-py2.py3-none-any.whl",
    sha256: "a8ef22bde8490f57fe5c7681a3c83cb58874daf72b4784de3cce5b6ef6edb5b9",
  },
  {
    name: "parso-0.8.7-py2.py3-none-any.whl",
    url: "https://files.pythonhosted.org/packages/99/5d/8268b644392ee874ee82a635cd0df1773de230bde356c38de28e298392cc/parso-0.8.7-py2.py3-none-any.whl",
    sha256: "a8926eb2a1b915486941fdbd31e86a4baf88fe8c210f25f2f35ecec5b574ca1c",
  },
];

export async function prepareJediInstallation(root, { signal } = {}) {
  return preparePythonWheels(root, wheels, {
    required: [
      "jedi/__init__.py",
      "parso/__init__.py",
      "jedi-0.19.2.dist-info/RECORD",
      "parso-0.8.7.dist-info/RECORD",
    ],
    signal,
  });
}
