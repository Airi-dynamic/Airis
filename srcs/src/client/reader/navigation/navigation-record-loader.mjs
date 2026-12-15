/** Browser transport adapter for the shared authenticated capability reader. */
import { NavigationRecordTransport } from "./navigation-record-transport.mjs";
import { NavigationRecordLoader as SharedNavigationRecordLoader } from "../../../shared/navigation/navigation-record-loader.mjs";
export class NavigationRecordLoader extends SharedNavigationRecordLoader {
  constructor({ roots = [], ...options } = {}) {
    super({ roots, transport: new NavigationRecordTransport(options) });
  }
}
