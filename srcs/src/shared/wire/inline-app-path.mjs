export function validAppPath(value) {
  return (
    typeof value === "string" &&
    value
      .split("/")
      .every((part) => part.length > 0 && !part.startsWith(".") && !/[\\:%?#\u0000-\u001f\u007f]/u.test(part))
  );
}

export function isInlineAppOutput(file) {
  if (typeof file !== "string" || !/^inline-apps\/[a-f0-9]{64}\//u.test(file)) return false;
  return validAppPath(file.slice("inline-apps/".length + 65));
}

export function isSiteInlineAppOutput(file) {
  const match = /(?:^|\/)(inline-apps\/[a-f0-9]{64}\/.+)$/u.exec(file);
  return Boolean(match && isInlineAppOutput(match[1]));
}
