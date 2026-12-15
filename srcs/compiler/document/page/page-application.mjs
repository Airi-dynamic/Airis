import { keyOf } from "../../storage/content-identity.mjs";

export const bindingNames = [
  "readerSettingsHtml",
  "bookmarkCacheCapacity",
  "bootTimeoutScript",
  "bootHeartbeatScript",
];

export const pageShellIdentity = (assets) =>
  keyOf(
    assets.symbolCommentsFile ?? null,
    Object.fromEntries(bindingNames.map((name) => [name, assets[name]])),
  );

export function pageApplicationIdentity(shell, files, usedAssets, fonts, navigation, navigationStyles) {
  return keyOf(
    "page-application/3",
    "native4",
    shell,
    Object.fromEntries(usedAssets.map((name) => [name, files[name]])),
    fonts ?? null,
    navigation ?? null,
    navigationStyles ?? null,
  );
}
