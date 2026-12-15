import { createTerminalToyManager } from "./portal-toy-manager";

const host = window as Window & { __airiPortalOptional?: Record<string, unknown> };
(host.__airiPortalOptional ??= Object.create(null)).toy = {
  abi: 1,
  create: createTerminalToyManager,
};
