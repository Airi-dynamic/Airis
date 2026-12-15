import { canonicalLanguage } from "../../../scripts/authoring/comments/code-language-registry.mjs";

/** Fence/grammar spelling is not a language-service identity (ts/tsx share TypeScript). */
export function semanticProviderLanguage(value) {
  const language = canonicalLanguage(value);
  return (
    {
      cxx: "cpp",
      "c++": "cpp",
      tsx: "typescript",
      jsx: "javascript",
      typescriptreact: "typescript",
      javascriptreact: "javascript",
      bash: "shell",
      sh: "shell",
      shellscript: "shell",
      docker: "dockerfile",
    }[language] ?? language
  );
}
