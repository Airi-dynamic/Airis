/** Monaco 0.56.0 (MIT) adaptation: accessibility policy belongs to SDK hosts,
 * never the document root. Keep the upstream service and its media/configuration
 * events; only its class-writing container and missing standalone defaults vary. */
import { AccessibilityService } from "monaco-editor/platform/accessibility/browser/accessibilityService.js";
import { IAccessibilityService } from "monaco-editor/platform/accessibility/common/accessibility.js";
import { SyncDescriptor } from "monaco-editor/platform/instantiation/common/descriptors.js";

const flags = [
  "monaco-enable-motion",
  "monaco-reduce-motion",
  "monaco-reduce-transparency",
  "underline-links",
];
const defaults = new Map([
  ["workbench.reduceMotion", "auto"],
  ["workbench.reduceTransparency", "auto"],
  // Standalone Monaco has no workbench schema default. Use a boolean so native
  // toggle(token, undefined) cannot flip an existing token on each update.
  ["accessibility.underlineLinks", false],
]);
let state;
function accessibilityState() {
  if (state) return state;
  const carrier = document.createElement("div");
  const hosts = new Map();
  const apply = (host, lease) => {
    for (const token of flags) {
      const enabled = lease.baseline.get(token) || carrier.classList.contains(token);
      host.classList.toggle(token, enabled);
      lease.last.set(token, enabled);
    }
  };
  const observer = new MutationObserver(() => {
    for (const [host, lease] of hosts) apply(host, lease);
  });
  // This detached SDK-only carrier is the actual upstream class target. Its
  // state reaches real editor/portal ancestors before the next browser paint.
  observer.observe(carrier, { attributes: true, attributeFilter: ["class"] });
  state = { carrier, hosts, apply };
  return state;
}

function accessibilityConfiguration(configuration) {
  return new Proxy(configuration, {
    get(target, key) {
      if (key === "getValue")
        return (...args) => {
          const value = Reflect.apply(target.getValue, target, args);
          return value === undefined && defaults.has(args[0]) ? defaults.get(args[0]) : value;
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

class HostedAccessibilityService extends AccessibilityService {
  constructor(contextKeyService, layoutService, configurationService) {
    const { carrier } = accessibilityState();
    const layout = new Proxy(layoutService, {
      get(target, key) {
        if (key === "mainContainer") return carrier;
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    super(contextKeyService, layout, accessibilityConfiguration(configurationService));
  }
}

/** Register in the existing first StandaloneServices.initialize call. The
 * subclass retains the upstream three-argument DI metadata through inheritance. */
export function monacoAccessibilityOverride() {
  return { [IAccessibilityService.toString()]: new SyncDescriptor(HostedAccessibilityService) };
}

/** Each framework-created SDK container owns a lease; author root classes are
 * never inspected, removed or synthesized into the document profile signature. */
export function bindMonacoAccessibilityHost(host) {
  if (!host?.classList || host === host.ownerDocument.body || host === host.ownerDocument.documentElement)
    throw Error("Monaco accessibility requires an SDK-owned container");
  const { hosts, apply } = accessibilityState();
  let lease = hosts.get(host);
  if (!lease) {
    lease = {
      count: 0,
      baseline: new Map(flags.map((token) => [token, host.classList.contains(token)])),
      last: new Map(),
    };
    hosts.set(host, lease);
  }
  lease.count++;
  apply(host, lease);
  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      if (--lease.count) return;
      hosts.delete(host);
      for (const token of flags)
        if (host.classList.contains(token) === lease.last.get(token))
          host.classList.toggle(token, lease.baseline.get(token));
    },
  };
}
