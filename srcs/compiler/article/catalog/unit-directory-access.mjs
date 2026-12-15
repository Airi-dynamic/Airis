/** Metadata storage capability. The document algorithm owns occurrence and
 * allocation checks; the host owns SQLite, file certificates and residency. */
let provider;
export function installUnitDirectoryProvider(value) {
  if (provider && provider !== value) throw Error("unit directory provider already installed");
  provider = value;
}
export class UnitDirectory {
  static open(options) {
    if (!provider) throw Error("unit directory provider is not installed; initialize the host adapter");
    return provider.open(options);
  }
}
