import { setiTheme } from "../../../shared/vscode-file-icons.generated";

type Icon = { fontCharacter: string; fontColor?: string };
type Associations = {
  file?: string;
  fileExtensions?: Record<string, string>;
  fileNames?: Record<string, string>;
  languageIds?: Record<string, string>;
};
type Theme = Associations & {
  iconDefinitions: Record<string, Icon>;
  light: Associations;
  extensionLanguages: Record<string, string>;
  filenameLanguages: Record<string, string>;
};
const theme = setiTheme as unknown as Theme;
const lightAssociations: Associations = {
  ...theme,
  ...theme.light,
  fileExtensions: { ...theme.fileExtensions, ...theme.light.fileExtensions },
  fileNames: { ...theme.fileNames, ...theme.light.fileNames },
  languageIds: { ...theme.languageIds, ...theme.light.languageIds },
};
/** VS Code Seti resolution: filename, longest extension, registered language, default. */
function iconKey(path: string, associations: Associations): string {
  const name = path.replaceAll("\\", "/").split("/").at(-1)!.toLowerCase();
  const named = associations.fileNames?.[name];
  if (named) return named;
  let language = theme.filenameLanguages[name];
  for (let at = name.indexOf("."); at >= 0; at = name.indexOf(".", at + 1)) {
    const ext = name.slice(at + 1),
      match = associations.fileExtensions?.[ext];
    if (match) return match;
    language ??= theme.extensionLanguages[ext];
  }
  return associations.languageIds?.[language] ?? associations.file ?? theme.file!;
}
export function resourceIcon(path: string, folder: boolean): string {
  if (folder) return ""; // The bundled Seti theme intentionally has no folder icons.
  const dark = theme.iconDefinitions[iconKey(path, theme)];
  const light = theme.iconDefinitions[iconKey(path, lightAssociations)] ?? dark;
  // The theme stores a CSS font escape; HTML requires the actual Unicode glyph.
  const glyph = String.fromCodePoint(Number.parseInt(dark.fontCharacter.slice(1), 16));
  return `<span class="reader-seti" style="--seti-dark:${dark.fontColor ?? "inherit"};--seti-light:${light.fontColor ?? "inherit"}" aria-hidden="true">${glyph}</span>`;
}
