import { renderToString } from "react-dom/server";
import PortalTerminal from "../../src/components/PortalTerminal";
import { stampPageVersion } from "../../scripts/page/page-version.mjs";
import type { PortalDocument, PortalSystem } from "../../src/shared/terminal/portal-types";
import { portalProfile } from "../../scripts/portal/portal-profile.mjs";
export function renderPortal({
  systems,
  intro,
  version,
  css,
  js,
  optional,
  preview = false,
}: {
  systems: PortalSystem[];
  intro?: PortalDocument;
  version: string;
  css: string;
  js: string;
  optional: Partial<Record<"info" | "toy" | "wargames" | "tree", string>>;
  preview?: boolean;
}) {
  const valid = (value: string) => /^_assets\/[a-f0-9]{64}\.js$/u.test(value);
  if (![js, ...Object.values(optional)].every(valid))
    throw Error("portal requires content-addressed relative scripts");
  const resources = JSON.stringify({ v: 1, ...optional });
  const shell = renderToString(<PortalTerminal systems={systems} intro={intro} version={version} />);
  return stampPageVersion(
    `<!DOCTYPE html><html lang="zh-CN" data-page-kind="portal"${preview ? ' data-portal-preview="true"' : ""}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${portalProfile.title}${preview ? " · Portal preview" : ""}</title><style>${css}</style></head><body>${shell}<script type="application/json" id="portal-optional-assets">${resources}</script><script defer src="./${js}"></script></body></html>`,
  );
}
