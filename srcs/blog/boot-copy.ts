import { siteProfile } from "./site-profile.mjs";

export const bootCopy = {
  title: siteProfile.name ? `${siteProfile.name} Blog` : siteProfile.title,
  parsing: "Parsing document",
  reader: "Initialize reader",
  shell: "Prepare outline and navigation",
  search: "Prepare search index and sidebar",
  contextMap: "Index source references and reading marks",
  layout: "Lay out figures and lists",
  bookmarks: "Restore bookmarks",
  workspace: "Restore reading position",
  open: "Open document",
  ready: "First viewport ready",
  failed: "Document load failed",
  stepFailed: "FAILED",
  retry: "Check the connection and resources above, then reload.",
  clientFailed: "Client initialization failed",
  timeout: "reader: HTML parsed, no client after {s}s",
  resource: "module: resource unavailable / ",
  unavailable: "module: reader unavailable",
  timeoutRetry: "Check the network and script resources above, then reload.",
  slow: "reader: waiting for first layout, {s}s elapsed",
};
