import { UnitDirectory } from "./unit-directory.mjs";
import { installUnitDirectoryProvider } from "./unit-directory-access.mjs";
installUnitDirectoryProvider(Object.freeze({ open: (options) => UnitDirectory.open(options) }));
