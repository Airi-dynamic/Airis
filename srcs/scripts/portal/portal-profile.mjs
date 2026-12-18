import overrides from "../../../config/public/terminal.json" with { type: "json" };

/** Site-owned terminal capabilities. The reader and terminal shell share the frame. */
export const portalProfile = {
  title: "Airis",
  banner: "airis",
  prompt: "reader@airis",
  defaultLocale: "zh",
  namespace: "airi-docs-cli",
  storageKey: "",
  channel: "/usr/share/doc/site",
  // Virtual reader filesystem: the catalog mount point and the writable home.
  docRoot: "/usr/share/doc/site",
  home: "/home/reader",
  art: "",
  exitHref: "",
  themes: [],
  discoSeconds: 0,
  briefCommands: [],
  briefHint: {
    zh: "示例: xdg-open --here guide · xdg-open --tab review/*错误记录 · xdg-open --tab all",
    en: "Examples: xdg-open --here guide · xdg-open --tab review/*errors · xdg-open --tab all",
    jp: "例: xdg-open --here guide · xdg-open --tab review/*エラー · xdg-open --tab all",
  },
  catalog: true,
  editor: true,
  experiments: false,
  ...overrides,
};
