import profile from "../../config/public/blog-profile.json" with { type: "json" };

const experiments = profile.experiments === true;
export const portalProfile = {
  title: "Airis",
  banner: "airis",
  prompt: "airis@blog",
  defaultLocale: "zh",
  namespace: "airi-blog-cli",
  storageKey: "airi-blog-cli:preferences",
  channel: "SESSION",
  docRoot: "/usr/share/doc/airi",
  home: "/home/reader",
  art: [
    "   _   ___ ___ ___ ___ ",
    "  /_\\ |_ _| _ \\_ _/ __|",
    " / _ \\ | ||   /| |\\__ \\",
    "/_/ \\_\\___|_|_\\___|___/",
  ].join("\n"),
  exitHref: "./blog.html",
  themes: [],
  discoSeconds: 15,
  briefHint: null,
  briefCommands: [
    "xdg-open",
    "theme",
    "satcom",
    "calc",
    "plot",
    "solve",
    "integrate",
    "diff",
    ...(experiments ? ["simula"] : []),
    "exit",
  ],
  catalog: false,
  editor: false,
  experiments,
};
