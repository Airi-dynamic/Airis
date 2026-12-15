import { copyMinimapEnvironment } from "./minimap-environment";
import { mirrorReadingCss } from "./minimap-css";
import { CODE_PROJECTION_CSS } from "../../code/code-projection.mjs";
import { readingLiveCss } from "../../reading/windows/reading-render-native";
import type { ReadingRenderProfile } from "../../reading/windows/reading-render-fragment";
import { sharedMinimapNativeStyles } from "./minimap-sidebar-native-surface";

let lastCss: string | undefined,
  lastMirror = "",
  lastStyleContext = { css: "" };

/** This program owns the complete native layout container. Resource discovery,
 * transport and article placement never supply or mutate its private DOM. */
export function createMinimapNativeSandbox(
  css = readingLiveCss(),
  { sharedStyles = false, hidden = false } = {},
) {
  const stage = document.createElement("div");
  stage.style.cssText =
    "position:fixed;left:0;top:0;width:100%;height:2048px;z-index:2147483647;background:var(--bg);pointer-events:none;contain:layout style";
  if (hidden) {
    stage.style.opacity = "0";
    stage.setAttribute("aria-hidden", "true");
    // Authored descendants may opt back into pointer-events:auto. A private
    // measuring surface must never receive reading input or keyboard focus.
    stage.inert = true;
  }
  document.body.append(stage);
  const shadow = stage.attachShadow({ mode: "open" }),
    style = document.createElement("style");
  if (css !== lastCss) {
    lastCss = css;
    lastMirror =
      mirrorReadingCss(css, "[data-minimap-root]") +
      " " +
      CODE_PROJECTION_CSS +
      " [data-reading-render-sandbox],[data-reading-render-sandbox] *{content-visibility:visible!important}";
    lastStyleContext = { css: lastMirror };
  }
  // Only the batch path opts in after rejecting every fragment-local sheet.
  // The ordinary owner keeps its DOM sheet before authored styles; adopted
  // sheets would otherwise reverse that cascade. Projection CSS is already
  // the identical final section of this shared reader sheet.
  const sheet = sharedStyles ? sharedMinimapNativeStyles(lastStyleContext, "") : null;
  style.textContent = sheet ? "/* shared native reader CSS */" : lastMirror;
  if (sheet) shadow.adoptedStyleSheets = [sheet];
  const theme = document.createElement("html");
  theme.dataset.minimapRoot = "";
  const body = document.createElement("body");
  const environment = () => {
    copyMinimapEnvironment(document.documentElement, theme, {
      width: "100%",
      height: "auto",
      overflow: "visible",
      position: "relative",
    });
    copyMinimapEnvironment(document.body, body, {
      margin: "0",
      width: "100%",
      height: "auto",
      overflow: "visible",
    });
  };
  environment();
  theme.append(body);
  shadow.append(style, theme);
  return {
    body,
    css,
    configure(profile: ReadingRenderProfile) {
      stage.style.removeProperty("display");
      environment();
      stage.style.width = profile.width + "px";
      for (const [name, value] of Object.entries({
        "--font-scale": profile.fontScale,
        "--code-font-scale": profile.codeFontScale,
        "--dsl-font-scale": profile.dslFontScale,
      }))
        theme.style.setProperty(name, String(value));
    },
    suspend() {
      stage.style.setProperty("display", "none", "important");
    },
    dispose() {
      stage.remove();
    },
  };
}

/** One ordinary reader retains one empty native island between preparations.
 * Its real font/style objects survive window retirement, while all authored
 * DOM and component ownership leave with that window. Concurrent preparations
 * retain only their active scopes; surplus empty scopes are released. */
export function createMinimapNativeSandboxOwner(signal: AbortSignal) {
  type Sandbox = ReturnType<typeof createMinimapNativeSandbox>;
  const active = new Set<Sandbox>();
  let idle: { sandbox: Sandbox; shared: boolean; hidden: boolean } | undefined;
  let latest = 0;
  signal.addEventListener(
    "abort",
    () => {
      idle?.sandbox.dispose();
      idle = undefined;
      for (const sandbox of active) sandbox.dispose();
      active.clear();
    },
    { once: true },
  );
  return (css = readingLiveCss(), options: { sharedStyles?: boolean; hidden?: boolean } = {}) => {
    signal.throwIfAborted();
    const lease = ++latest,
      shared = !!options.sharedStyles,
      hidden = !!options.hidden;
    let retained = idle;
    idle = undefined;
    if (
      retained &&
      (retained.sandbox.css !== css || retained.shared !== shared || retained.hidden !== hidden)
    ) {
      retained.sandbox.dispose();
      retained = undefined;
    }
    const sandbox = retained?.sandbox ?? createMinimapNativeSandbox(css, options);
    active.add(sandbox);
    let released = false;
    return {
      ...sandbox,
      dispose() {
        if (released) return;
        released = true;
        active.delete(sandbox);
        sandbox.body.replaceChildren();
        sandbox.suspend();
        if (!signal.aborted && lease === latest) {
          idle?.sandbox.dispose();
          idle = { sandbox, shared, hidden };
        } else sandbox.dispose();
      },
    };
  };
}
