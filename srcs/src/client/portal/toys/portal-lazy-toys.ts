import type { createTerminalToyManager } from "./portal-toy-manager";
import { loadPortalOptional } from "../portal-optional-runtime";

type Manager = ReturnType<typeof createTerminalToyManager>;
type Callbacks = Parameters<typeof createTerminalToyManager>[0];

/** Preserve the synchronous shell-facing API while the optional toy runtime
 * waits behind one shared asynchronous command. Failed loads may be retried. */
export function createLazyToyManager(callbacks: Callbacks): Manager & { preload(): Promise<void> } {
  let current: Manager | null = null;
  let pending: Promise<Manager> | null = null;
  const ready = () =>
    (pending ??= loadPortalOptional("toy")
      .then((asset) => {
        if (typeof asset.create !== "function") throw Error("模拟器运行时无效");
        return (current ??= asset.create(callbacks) as Manager);
      })
      .catch((error) => {
        pending = null;
        throw error;
      }));
  return {
    preload: async () => {
      await loadPortalOptional("toy");
    },
    command: async (args) => (await ready()).command(args),
    key: (event) => current?.key(event) ?? false,
    destroy: () => current?.destroy(),
    retireNode: (node) => current?.retireNode(node),
    ownsElement: (node) => current?.ownsElement(node) ?? false,
    refresh: () => current?.refresh(),
    notify: (message) => current?.notify(message),
    get activity() {
      return current?.activity ?? "shell";
    },
    isEditingSceneFile: () => current?.isEditingSceneFile() ?? false,
    hasActive: () => current?.hasActive() ?? false,
  };
}
