import { renderToString } from "react-dom/server";
import { ReaderSettings } from "../../../src/components/ReaderSettings";
import { BOOT_TIMEOUT_SCRIPT } from "../../../src/components/boot-timeout";
import { BOOT_HEARTBEAT_SCRIPT } from "../../../src/components/boot-heartbeat";
import { DEFAULTS } from "../../../src/client/reader/preferences/defaults";

/** These shell fragments consume browser configuration, never article data.
 * Keep their actual HTML/JS as typed bindings of the completed page template. */
export function pageBindings() {
  return {
    readerSettingsHtml: renderToString(<ReaderSettings />),
    bookmarkCacheCapacity: String(DEFAULTS.bookmarkCacheCapacity),
    bootTimeoutScript: BOOT_TIMEOUT_SCRIPT,
    bootHeartbeatScript: BOOT_HEARTBEAT_SCRIPT,
  };
}
