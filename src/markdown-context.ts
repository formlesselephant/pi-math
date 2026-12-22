import { parse, postprocess, preprocess } from "micromark";
import { gfm } from "micromark-extension-gfm";

interface Range { start: number; end: number }
interface Prefix extends Range { kind: string }
interface SourceLine { start: number; end: number; next: number; prefixes: Prefix[] }

const options = { extensions: [gfm()] };
const protectedKinds = new Set([
  "codeFenced", "codeIndented", "codeText", "htmlFlow", "htmlText", "resource",
  "definition", "reference", "autolink", "literalAutolink",
]);
const prefixKinds = new Set(["blockQuotePrefix", "listItemPrefix", "listItemIndent"]);

export interface MarkdownContext {
  covering(offset: number): Range | undefined;
  overlaps(start: number, end: number): boolean;
  blockPrefix(start: number, end: number, rootOnly?: boolean): string | undefined;
  inTable(start: number,end: number): boolean;
  latex(start: number, end: number): string;
}

function lastStartingBefore<T extends { start: number }>(ranges: T[], offset: number): number {
  let left = 0, right = ranges.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (ranges[mid]!.start <= offset) left = mid + 1;
    else right = mid;
  }
  return left - 1;
}

/** Parse the unmodified source; expose source positions, never rendered Markdown. */
export function markdownContext(source: string): MarkdownContext {
  const lines: SourceLine[] = [];
  let start = 0;
  for (const m of source.matchAll(/\r\n|\r|\n/g)) {
    lines.push({start, end:m.index, next:m.index+m[0].length, prefixes:[]});
    start = m.index+m[0].length;
  }
  lines.push({start,end:source.length,next:source.length,prefixes:[]});
  const lineIndex = (offset: number) => lastStartingBefore(lines,offset);
  const rawProtected: Range[] = [];
  const containers: Prefix[] = [];
  const htmlCode: { tag: string; start: number }[] = [];
  const links: { label?: Range; independentKey?: boolean }[] = [];
  for (const [event,token] of postprocess(parse(options).document().write(preprocess()(source,undefined,true)))) {
    // GFM adds runtime token names (including table) beyond the base token declarations.
    const type: string = token.type;
    const start = token.start.offset, end = token.end.offset;
    if (event === "exit") {
      if (type === "link" || type === "image") {
        const link = links.pop();
        // In shortcut and collapsed references the visible label is also the
        // lookup key. Even a visually equivalent replacement would break it.
        if (link?.label && !link.independentKey) rawProtected.push(link.label);
      }
      continue;
    }
    if (type === "link" || type === "image") links.push({});
    const link = links.at(-1);
    if (link) {
      if (type === "label") link.label = {start,end};
      if (type === "resource" || type === "referenceString") link.independentKey = true;
    }
    if (protectedKinds.has(type)) rawProtected.push({start,end});
    if (prefixKinds.has(type)) lines[lineIndex(start)]!.prefixes.push({start,end,kind:type});
    if (type === "table" || type === "listOrdered" || type === "listUnordered" || type === "blockQuote") {
      containers.push({start,end,kind:type});
    }
    if (type === "htmlText") {
      // micromark locates the entire tag including quoted attributes. Pair only
      // recognized code/pre tags; an ambiguous/unclosed tag protects the tail.
      const rawTag = source.slice(start,end);
      const tag = /^<(\/?)(code|pre)(?=[\s/>])/i.exec(rawTag);
      if (!tag) continue;
      if (!tag[1] && /\/\s*>$/.test(rawTag)) continue;
      const name = tag[2]!.toLowerCase();
      if (!tag[1]) htmlCode.push({tag:name,start});
      else if (htmlCode.at(-1)?.tag === name) rawProtected.push({start:htmlCode.pop()!.start,end});
    }
  }
  for (const {start} of htmlCode) rawProtected.push({start,end:source.length});
  const tables = containers.filter(r=>r.kind==="table");
  const protectedRanges: Range[] = [];
  for (const r of rawProtected.sort((a,b)=>a.start-b.start || b.end-a.end)) {
    const last = protectedRanges.at(-1);
    if (last && r.start <= last.end) last.end = Math.max(last.end,r.end);
    else protectedRanges.push({...r});
  }
  const covering = (offset: number) => {
    const range = protectedRanges[lastStartingBefore(protectedRanges,offset)];
    return range && offset < range.end ? range : undefined;
  };
  // Keep only consecutive, verified prefixes at the start of each source line.
  // Gaps can contain meaning (e.g. TeX indentation); don't silently strip them.
  function leading(line: SourceLine) {
    let p = line.start;
    return line.prefixes.sort((a,b)=>a.start-b.start).filter(r=>{
      if (r.start < p || r.end > line.end || !/^[ \t]*$/.test(source.slice(p,r.start))) return false;
      p = r.end;
      return true;
    });
  }
  return {
    covering,
    overlaps(start,end) {
      const range = protectedRanges[lastStartingBefore(protectedRanges,end-1)];
      return !!range && start < range.end;
    },
    inTable(start,end) {
      const table = tables[lastStartingBefore(tables,end-1)];
      return !!table && table.end>start;
    },
    blockPrefix(start,end,rootOnly) {
      const firstIndex=lineIndex(start), lastIndex=lineIndex(end-1);
      const first=lines[firstIndex]!, last=lines[lastIndex]!;
      if (!/^[ \t]*$/.test(source.slice(end,last.end))) return undefined;
      const rawPrefix=source.slice(first.start,start);
      if ((rootOnly && !/^ {0,3}$/.test(rawPrefix)) || rawPrefix.includes("\t")) return undefined;
      // Pi and CommonMark expand tabs differently; don't rewrite a tabbed block prefix.
      const inContainer = containers.filter(r=>r.start<=start && start<r.end);
      if ((rootOnly && inContainer.length) || inContainer.some(r=>r.kind==="table" || r.end<end)) return undefined;
      const prefixes=leading(first).filter(r=>r.end<=start);
      let cursor=first.start, prefix="";
      for (const r of prefixes) {
        const gap=source.slice(cursor,r.start);
        if (!/^ *$/.test(gap)) return undefined;
        prefix+=gap+(r.kind==="listItemPrefix" ? " ".repeat(r.end-r.start) : source.slice(r.start,r.end));
        cursor=r.end;
      }
      const tail=source.slice(cursor,start);
      if (!/^ {0,3}$/.test(tail)) return undefined;
      const quotes = inContainer.filter(r=>r.kind==="blockQuote").length;
      const lists = inContainer.filter(r=>r.kind.startsWith("list")).length;
      if (prefixes.filter(r=>r.kind==="blockQuotePrefix").length!==quotes ||
          prefixes.filter(r=>r.kind.startsWith("listItem")).length!==lists) return undefined;
      for (let i=firstIndex+1;i<=lastIndex;i++) {
        const line=lines[i]!;
        const ps=leading(line);
        // No lazy quote or sibling-list continuation inside a rewritten block.
        if (ps.some(r=>r.kind==="listItemPrefix") || ps.filter(r=>r.kind==="blockQuotePrefix").length!==quotes) return undefined;
        if (ps.filter(r=>r.kind==="listItemIndent").length!==lists &&
            source.slice(ps.at(-1)?.end ?? line.start,line.end).trim()) return undefined;
      }
      return prefix+tail;
    },
    latex(start,end) {
      let tex="", cursor=start;
      for (let i=lineIndex(start)+1; i<lines.length && lines[i]!.start<end; i++) {
        const line=lines[i]!;
        for (const r of leading(line)) {
          if (r.end>end) break;
          tex+=source.slice(cursor,r.start);
          cursor=r.end;
        }
      }
      return tex+source.slice(cursor,end);
    },
  };
}
