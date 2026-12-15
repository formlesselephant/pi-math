import { markdownContext, type MarkdownContext } from "./markdown-context.js";

export const GENERATED_MATH_LANGUAGE = "pi-math-4f9c";
export interface MathSpanContext {
  start: number;
  end: number;
  standalone: boolean;
  inTable: boolean;
}
export type MathReplacementRender = (latex: string, display: boolean, context: MathSpanContext) => string | undefined;

const BLOCK_ENVIRONMENT_PATTERN =
  /^\\begin\{(equation\*?|displaymath|math|align\*?|alignat\*?|flalign\*?|gather\*?|multline\*?|split|aligned|alignedat|gathered|array|matrix|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|cases|CD)\}/;

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

function skipTexVerb(text: string, index: number): number | undefined {
  if (!text.startsWith("\\verb", index) || /[A-Za-z]/.test(text[index + 5] ?? "")) return undefined;
  let cursor = index + 5;
  if (text[cursor] === "*") cursor++;
  const delimiter = text[cursor];
  if (!delimiter || /[A-Za-z0-9\s]/u.test(delimiter)) return undefined;
  const closing = text.indexOf(delimiter, cursor + 1);
  return closing < 0 ? text.length : closing + 1;
}

function findUnescapedSequence(text: string, sequence: string, from: number): number {
  let index = from;
  while (index < text.length) {
    if (text[index] === "%" && !isEscaped(text, index)) {
      const lineEnd = text.indexOf("\n", index + 1);
      if (lineEnd < 0) return -1;
      index = lineEnd + 1;
      continue;
    }
    if (text[index] === "\\" && !isEscaped(text, index)) {
      const verbEnd = skipTexVerb(text, index);
      if (verbEnd !== undefined) { index = verbEnd; continue; }
    }
    if (text.startsWith(sequence, index) && !isEscaped(text, index)) return index;
    index++;
  }
  return -1;
}

function findEnvironmentEnd(text: string, openingEnd: number, openingName: string): number {
  const stack = [openingName];
  let index = openingEnd;
  while (index < text.length) {
    if (text[index] === "%" && !isEscaped(text, index)) {
      const lineEnd = text.indexOf("\n", index + 1);
      if (lineEnd < 0) return -1;
      index = lineEnd + 1;
      continue;
    }
    if (text[index] !== "\\" || isEscaped(text, index)) { index++; continue; }
    const verbEnd = skipTexVerb(text, index);
    if (verbEnd !== undefined) { index = verbEnd; continue; }
    const token = /^\\(begin|end)\{([^{}]+)\}/.exec(text.slice(index));
    if (!token) { index++; continue; }
    const [, kind, name] = token;
    if (kind === "begin") stack.push(name!);
    else if (stack.at(-1) === name) {
      stack.pop();
      if (stack.length === 0) return index + token[0].length;
    }
    index += token[0].length;
  }
  return -1;
}

function findInlineDollarCloser(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\n" || text[i] === "\r") return -1;
    if (text[i] === "%" && !isEscaped(text,i)) return -1;
    if (text[i] === "\\" && !isEscaped(text,i)) {
      const end=skipTexVerb(text,i);
      if (end!==undefined) {
        if (/[\r\n]/.test(text.slice(i,end))) return -1;
        i=end-1;
        continue;
      }
    }
    if (text[i] !== "$" || isEscaped(text, i)) continue;
    // Do not span another potential opener/currency or a display delimiter.
    if (text[i + 1] === "$" || text[i - 1] === "$" || /\s/u.test(text[i - 1] ?? "") || /\d/u.test(text[i + 1] ?? "")) return -1;
    return i;
  }
  return -1;
}

export function containsPotentialMath(markdown: string): boolean {
  return markdown.includes("$") || markdown.includes("\\(") || markdown.includes("\\[") || markdown.includes("\\begin{");
}

/** TeX owns delimiters and comments. Markdown only supplies exclusions and structural prefixes. */
export function expandMathInMarkdown(
  source: string, render: MathReplacementRender, provided?: MarkdownContext,
): string {
  if (!containsPotentialMath(source) || /\r(?!\n)/.test(source)) return source;
  const md = provided ?? markdownContext(source);
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const chunks: string[] = [];
  let copied = 0;
  let i = 0;
  const replace = (end: number, bodyStart: number, bodyEnd: number, display: boolean) => {
    const start = i;
    i = end;
    // A TeX span can start outside but cross a Markdown span (e.g. a comment
    // with backticks). Don't crop it, and don't rescan its interior as math.
    if (md.overlaps(start,end)) return;
    // Keep container inline math inline, even when it is the only cell/item text.
    const prefix = md.blockPrefix(start,end,!display);
    if (prefix === undefined && (display || /[\r\n]/.test(source.slice(start,end)))) return;
    const tex = md.latex(bodyStart,bodyEnd);
    if (!tex.trim()) return;
    let marker: string | undefined;
    try { marker = render(tex,display,{start,end,standalone:prefix!==undefined,inTable:md.inTable(start,end)}); }
    catch { return; }
    if (!marker) return;
    chunks.push(source.slice(copied,start));
    if (prefix === undefined) chunks.push(marker);
    else {
      // Pi's public Markdown renderer lays out this fence inside the original
      // container. Image placement verifies and removes all three fence rows.
      chunks.push(`\`\`\`\`${GENERATED_MATH_LANGUAGE}${eol}${prefix}${marker}${eol}${prefix}\`\`\`\``);
    }
    copied = end;
  };

  while (i < source.length) {
    const shield = md.covering(i);
    if (shield) { i = shield.end; continue; }
    if (source[i] === "$" && !isEscaped(source,i)) {
      if (source[i+1] === "$") {
        const close = findUnescapedSequence(source,"$$",i+2);
        if (close>=0) replace(close+2,i+2,close,true);
        else i+=2;
        continue;
      }
      if (i+1 < source.length && !/\s/u.test(source[i+1]!)) {
        const close = findInlineDollarCloser(source,i+1);
        if (close>=0) { replace(close+1,i+1,close,false); continue; }
      }
    }
    if (source[i] === "\\" && !isEscaped(source,i)) {
      const verbEnd=skipTexVerb(source,i);
      if (verbEnd!==undefined) { i=verbEnd; continue; }
      const delimiter=source[i+1];
      if (delimiter==="(" || delimiter==="[") {
        const close=findUnescapedSequence(source,delimiter==="("?"\\)":"\\]",i+2);
        if (close>=0) { replace(close+2,i+2,close,delimiter==="["); continue; }
      }
      const environment=BLOCK_ENVIRONMENT_PATTERN.exec(source.slice(i));
      if (environment) {
        const name=environment[1]!;
        const end=findEnvironmentEnd(source,i+environment[0].length,name);
        if (end>=0) { replace(end,i,end,name!=="math"); continue; }
      }
    }
    i++;
  }
  if (copied===0) return source;
  chunks.push(source.slice(copied));
  return chunks.join("");
}
