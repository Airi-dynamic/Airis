export const siteCommands = [] as const;

export const terminalLogin:
  | ((
      append: (node: HTMLElement) => void,
      ready: (monitoring?: boolean) => void,
      signal: AbortSignal,
      login?: boolean,
      live?: boolean,
    ) => void)
  | undefined = undefined;
