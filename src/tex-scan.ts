export function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

export function skipTexVerb(text: string, index: number): number | undefined {
  if (!text.startsWith("\\verb", index) || /[A-Za-z]/.test(text[index + 5] ?? "")) return undefined;
  let cursor = index + 5;
  if (text[cursor] === "*") cursor++;
  const delimiter = text[cursor];
  if (!delimiter || /[A-Za-z0-9\s]/u.test(delimiter)) return undefined;
  const closing = text.indexOf(delimiter, cursor + 1);
  return closing < 0 ? text.length : closing + 1;
}
