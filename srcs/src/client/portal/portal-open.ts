export type OpenMode = "replace" | "foreground" | "background";
const modes: Record<string, OpenMode> = {
  "--here": "replace",
  "--tab": "foreground",
  "--background": "background",
};
export function parseOpenArguments(args: string[]): { mode: OpenMode; targets: string[] } {
  let mode: OpenMode | undefined;
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const argument = args[i];
    const candidate = modes[argument];
    if (argument.startsWith("-") && !candidate) throw new Error(`unknown option: ${argument}`);
    if (candidate) {
      if (mode) throw new Error("每次只指定一种打开方式");
      mode = candidate;
    } else targets.push(argument);
  }
  return { mode: mode ?? "foreground", targets };
}
