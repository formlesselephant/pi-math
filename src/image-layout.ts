import { getCapabilities, renderImage, visibleWidth } from "@earendil-works/pi-tui";
import { kittyPlaceholderSupport, renderKittyVirtualImage } from "./kitty-graphics.js";
import type { FormulaRaster } from "./svg-renderer.js";
import { GENERATED_MATH_LANGUAGE } from "./transform.js";

export const BLOCK_MARKER_SIGNATURE = "__PI_MATH";
export const BLOCK_MARKER_PREFIX = `${BLOCK_MARKER_SIGNATURE}_`;

export interface FormulaImagePlacement {
  marker: string;
  sourceStart: number;
  /** Shortest recognizable block marker prefix absent from the original source. */
  blockGuard?: string;
  imageId: number;
  raster: FormulaRaster;
  inline: boolean;
}

export interface FormulaImageArea {
  renderWidth: number;
  paddingX: number;
  fenceLanguage?: string;
}

function renderNativeImage(placement: FormulaImagePlacement) {
  return renderImage(
    placement.raster.base64Data,
    {
      widthPx: placement.raster.widthPx,
      heightPx: placement.raster.heightPx,
    },
    {
      maxWidthCells: placement.raster.columns,
      maxHeightCells: placement.raster.rows,
      imageId: placement.imageId,
      moveCursor: false,
    },
  );
}

function renderBlockPlacement(
  placement: FormulaImagePlacement,
  area: FormulaImageArea,
  continuation: string,
): string[] | undefined {
  const capabilities = getCapabilities();
  if (!capabilities.images) return undefined;

  const column = visibleWidth(continuation);
  const contentWidth = area.renderWidth - area.paddingX - column;
  if (!Number.isFinite(column) || column < area.paddingX || placement.raster.columns > contentWidth) return undefined;
  const rendered = renderNativeImage(placement);
  if (!rendered || rendered.rows !== placement.raster.rows || rendered.columns !== placement.raster.columns) return undefined;

  const inset = Math.floor((contentWidth - placement.raster.columns) / 2);
  const prefix = continuation + " ".repeat(inset);
  if (capabilities.images === "kitty") {
    return [
      `${prefix}${rendered.sequence}`,
      ...Array.from({ length: Math.max(0, rendered.rows - 1) }, () => continuation),
    ];
  }

  const rowOffset = Math.max(0, rendered.rows - 1);
  const moveUp = rowOffset > 0 ? `\x1b[${rowOffset}A` : "";
  return [
    ...Array.from({ length: rowOffset }, () => continuation),
    `${prefix}${moveUp}${rendered.sequence}`,
  ];
}

/** Place a one-row Kitty image without changing the surrounding text flow. */
function renderInlinePlacement(
  placement: FormulaImagePlacement,
  startColumn: number,
): string | undefined {
  if (getCapabilities().images !== "kitty" || placement.raster.rows !== 1) return undefined;

  if (kittyPlaceholderSupport()) {
    const virtual = renderKittyVirtualImage(
      placement.raster.base64Data,
      placement.imageId,
      placement.raster.columns,
      1,
    );
    if (virtual) return `${virtual.sequence}${virtual.placeholders[0]}`;
  }

  // Compatibility path for Kitty-protocol terminals without Unicode placeholders.
  const rendered = renderNativeImage(placement);
  if (!rendered || rendered.rows !== 1 || rendered.columns !== placement.raster.columns) return undefined;
  const columns = placement.raster.columns;
  // Reserve cells before painting, then position at their absolute line columns.
  // Pi's width parser recognizes CHA (G), but relative CUB/CUF (D/C) can
  // swallow the following APC header and count its PNG payload as visible text.
  return `${" ".repeat(columns)}\x1b[${startColumn + 1}G${rendered.sequence}\x1b[${startColumn + columns + 1}G`;
}

// Recognize complete terminal control sequences; never match a marker in a payload.
// Unrecognized or unterminated controls make the candidate unsafe to edit.
const control = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)/y;

interface Span { a: number; b: number }
function controls(line: string): Span[] | undefined {
  const spans: Span[] = [];
  for (const m of line.matchAll(/[\x1b\x80-\x9f]/g)) {
    if (m.index < (spans.at(-1)?.b ?? 0)) continue;
    control.lastIndex = m.index;
    if (!control.test(line)) return undefined;
    spans.push({a:m.index,b:control.lastIndex});
  }
  return spans;
}

const plain = (line: string) => line.replace(/\x1b\[[0-9;:]*m/g, "");

/** The marker namespace may occur in genuine user text. Compare its surviving
 * footprints with native layout instead of guessing from an ambiguous prefix. */
export function blockMarkerFootprints(lines: readonly string[]): string[] {
  return lines.flatMap(line=>plain(line).match(/__PI_MATH[A-Za-z0-9_]*/g) ?? []).sort();
}
// Pi displays code borders with three backticks regardless of source fence length.
const fence = "```";
function removeFence(line: string, literal: string): string | undefined {
  const index = line.indexOf(literal);
  if (index < 0) return undefined;
  const suffix = line.slice(index + literal.length);
  if (!/^ *$/.test(plain(suffix))) return undefined;
  // Keep ANSI resets but not Pi's right padding.
  return line.slice(0,index) + suffix.replace(/\x1b\[[0-9;:]*m| +/g,m=>m.startsWith("\x1b")?m:"");
}

// Rows accompanying retry are scratch output for namespace auditing only.
type ImageLayoutResult = { rows: string[]; retry?: ReadonlySet<FormulaImagePlacement> };

/** Validate every placement. Only a uniquely attributable inline failure can be retried. */
export function insertFormulaImages(
  lines: readonly string[],
  placements: FormulaImagePlacement[],
  area: FormulaImageArea,
): ImageLayoutResult | undefined {
  const escapeSpans = lines.map(controls);
  if (escapeSpans.some(spans => !spans)) return undefined;
  const byLine = new Map<number, { placement: FormulaImagePlacement; offset: number }[]>();
  const retry = new Set<FormulaImagePlacement>();
  for (const placement of placements) {
    const {marker,raster,inline} = placement;
    if (!marker || !Number.isSafeInteger(raster.columns) || raster.columns < 1 ||
        !Number.isSafeInteger(raster.rows) || raster.rows < 1) return undefined;
    if (inline) {
      const char = marker[0]!;
      const runs: { row: number; start: number; end: number }[] = [];
      let cells = 0;
      for (const [row,line] of lines.entries()) {
        const start=line.indexOf(char);
        if (start<0) continue;
        let end=start+1;
        while (line[end]===char) end++;
        if (line.indexOf(char,end)>=0 || escapeSpans[row]!.some(r=>start<r.b && end>r.a)) return undefined;
        cells+=end-start;
        runs.push({row,start,end});
      }
      if (cells!==marker.length) return undefined; // Loss or extra copies are not a known wrap.
      if (runs.length>1) {
        // A normal hard wrap has one conserved run per adjacent row. The
        // previous run ends the row; each next run follows only the container
        // continuation prefix. Do not guess if the layout lost those anchors.
        for (let i=1;i<runs.length;i++) {
          const prev=runs[i-1]!, next=runs[i]!;
          const prefix=lines[next.row]!.slice(0,next.start);
          if (next.row!==prev.row+1 || !/^ *$/.test(plain(lines[prev.row]!.slice(prev.end))) ||
              !/^[ │]*$/.test(plain(prefix)) || visibleWidth(prefix)<area.paddingX) return undefined;
        }
        retry.add(placement);
      } else {
        const {row,start:offset} = runs[0]!;
        const entries = byLine.get(row) ?? [];
        entries.push({placement,offset});
        byLine.set(row,entries);
      }
      continue;
    }
    let found = false;
    for (const [i,line] of lines.entries()) {
      const offset = line.indexOf(marker);
      if (offset < 0) continue;
      if (found || line.indexOf(marker, offset + 1) >= 0 || escapeSpans[i]!.some(
        ({a,b}) => offset < b && offset + marker.length > a,
      )) return undefined;
      found = true;
      const entries = byLine.get(i) ?? [];
      entries.push({placement,offset});
      byLine.set(i,entries);
    }
    if (!found) return undefined;
  }

  const blocks = new Map<number, { rows: string[]; continuation: string; opening?: string; end: number }>();
  const blockEnds = new Map<number, string>();
  const consumed = new Set<number>();
  const fenceLanguage = area.fenceLanguage ?? GENERATED_MATH_LANGUAGE;
  for (const [i,entries] of byLine) {
    const block = entries.find(({placement})=>!placement.inline);
    if (!block) continue;
    if (entries.length !== 1 || i === 0 || i+1 >= lines.length || byLine.has(i-1) || byLine.has(i+1)) return undefined;
    const open = removeFence(lines[i-1]!,fence+fenceLanguage);
    const close = removeFence(lines[i+1]!,fence);
    if (open===undefined || close===undefined || !/^[ │]*$/.test(plain(close))) return undefined;
    const openPrefix=plain(open), closePrefix=plain(close);
    // The opening fence can be the first row of an item (and own its bullet).
    // Its continuation must have the same columns and identical quote rails.
    if (!/^[ │]*(?:(?:[-+*]|\d{1,9}[.)]) (?:\[[ xX]\] )?)?$/.test(openPrefix) ||
        visibleWidth(open)!==visibleWidth(close) ||
        openPrefix.replace(/[^│]/g," ")!==closePrefix) return undefined;
    const body=plain(lines[i]!);
    if (!body.startsWith(closePrefix) || body.slice(closePrefix.length).trim()!==block.placement.marker) return undefined;
    const rows=renderBlockPlacement(block.placement,area,close);
    if (!rows || [i-1,i,i+1].some(j=>consumed.has(j))) return undefined;
    // Keep the item marker separate from margins and the indivisible raster rows.
    blocks.set(i-1,{rows,continuation:close,opening:openPrefix!==closePrefix?open:undefined,end:i+1});
    blockEnds.set(i+1,closePrefix);
    for (const j of [i-1,i,i+1]) consumed.add(j);
  }
  // Only original, untouched rows can supply existing paragraph margins. A
  // generated raster reservation can look blank but must never count as one.
  const reusable = (i: number, prefix: string) => i>=0 && i<lines.length &&
    !consumed.has(i) && !byLine.has(i) && plain(lines[i]!).trimEnd()===prefix.trimEnd();
  const output: string[] = [];
  for (const [i,line] of lines.entries()) {
    if (consumed.has(i)) {
      const block=blocks.get(i);
      if (!block) continue;
      const {rows,continuation,opening,end}=block;
      const prefix=plain(continuation);
      // With no intervening row and no new item marker, identical continuation
      // prefixes come from the same rendered content area. The previous block
      // already supplied its bottom margin. A new item's bullet breaks sharing.
      if (opening) output.push(opening,continuation);
      else if (blockEnds.get(i-1)!==prefix && !reusable(i-1,prefix)) output.push(continuation);
      output.push(...rows);
      const after=end+1;
      const across=blocks.get(after+1);
      // If two different content areas border one original blank, it cannot
      // serve as both margins. Keep it for the next block and add our own.
      const sharedAcrossBoundary=across && !across.opening &&
        plain(across.continuation)!==prefix && reusable(after,plain(across.continuation));
      if (!reusable(after,prefix) || sharedAcrossBoundary) output.push(continuation);
      continue;
    }
    const entries = byLine.get(i) ?? [];
    let renderedLine = line;
    let end = line.length;
    for (const {placement,offset} of entries.sort((a,b)=>b.offset-a.offset)) {
      if (offset + placement.marker.length > end) return undefined;
      end = offset;
      const startColumn = visibleWidth(line.slice(0, offset));
      if (!Number.isFinite(startColumn) || startColumn < area.paddingX) return undefined;
      const image = startColumn + placement.raster.columns <= area.renderWidth - area.paddingX
        ? renderInlinePlacement(placement, startColumn) : undefined;
      if (!image) { retry.add(placement); continue; }
      renderedLine = renderedLine.slice(0,offset) + image + renderedLine.slice(offset + placement.marker.length);
    }
    output.push(renderedLine);
  }
  const blockGuards = new Set(placements.flatMap(p=>p.blockGuard ? [p.blockGuard] : []));
  for (const line of output) {
    if (line.includes(fenceLanguage)) return undefined;
    // Matching one intact marker is not enough: a second copy may have lost
    // its suffix. Inspect both raw control payloads and text split by styling.
    const visible = blockGuards.size ? plain(line) : line;
    for (const guard of blockGuards) {
      if (line.includes(guard) || visible.includes(guard)) return undefined;
    }
  }
  return {rows:output,retry:retry.size ? retry : undefined};
}
