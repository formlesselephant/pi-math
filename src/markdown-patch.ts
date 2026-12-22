import {
  Markdown,
  allocateImageId,
  getCapabilities,
  getCellDimensions,
  type DefaultTextStyle,
  type MarkdownOptions,
} from "@earendil-works/pi-tui";
import { BLOCK_MARKER_PREFIX, BLOCK_MARKER_SIGNATURE, blockMarkerFootprints, insertFormulaImages, type FormulaImagePlacement } from "./image-layout.js";
import type { TerminalMathRenderer } from "./renderer.js";
import { resolveFormulaColor } from "./text-color.js";
import { markdownContext, type MarkdownContext } from "./markdown-context.js";
import {
  containsPotentialMath,
  GENERATED_MATH_LANGUAGE,
  expandMathInMarkdown,
} from "./transform.js";

const MAX_RASTER_HEIGHT_PX = 4096;

type MarkdownInternals = {
  text: string;
  paddingX?: number;
  defaultTextStyle?: DefaultTextStyle;
  options?: MarkdownOptions;
  cachedLines?: readonly string[];
};

type MarkdownRender = typeof Markdown.prototype.render;

interface CachedTransform {
  source: string;
  layoutKey: string;
  transformed: string;
  fenceLanguage: string;
  placements: FormulaImagePlacement[];
  context: MarkdownContext;
  skipped: Pick<MathLayoutDiagnostics,"tableSkipped"|"widthSkipped"|"rasterFailures">;
}

// Pi recreates Markdown instances for every streamed delta. Keep completed formula IDs
// stable across append-only replacements so unchanged lines stay byte-identical to the TUI.
interface TransformLineage {
  imageIds: Map<string, number>;
  layoutKey: string;
  lastUsed: number;
  source: string;
}

const MAX_TRANSFORM_LINEAGES = 32;

export interface MathLayoutDiagnostics {
  tableSkipped: number;
  widthSkipped: number;
  rasterFailures: number;
  attempts: number;
  excluded: number;
  fallback?: "untrusted" | "retry-failed" | "all-excluded";
}

export interface MathPatchController {
  readonly lastLayout: Readonly<MathLayoutDiagnostics> | undefined;
  isEnabled(): boolean;
  setEnabled(enabled: boolean): void;
  clearTransformCache(): void;
  /**
   * Re-assert the wrapper as the outermost Markdown.render. Other extensions
   * may replace the prototype method wholesale instead of chaining (notably
   * pi-streaming-guard, which activates on session_start and can be toggled
   * mid-session); rearm() adopts the current render as the delegation target.
   */
  rearm(): void;
  uninstall(): void;
}

interface CachedRender {
  source: string;
  width: number;
  layoutKey: string;
  enabled: boolean;
  isTransientReasoning: boolean;
  delegate: MarkdownRender;
  delegateCachedLines: readonly string[];
  rows: readonly string[];
  layout: MathLayoutDiagnostics;
}

function normalizedPaddingX(markdown: MarkdownInternals): number {
  return typeof markdown.paddingX === "number" && Number.isFinite(markdown.paddingX)
    ? Math.max(0, markdown.paddingX)
    : 0;
}

function chooseFenceLanguage(source: string): string {
  if (!source.includes(GENERATED_MATH_LANGUAGE)) return GENERATED_MATH_LANGUAGE;
  for (let suffix = 1; ; suffix++) {
    const candidate = `${GENERATED_MATH_LANGUAGE}-${suffix}`;
    if (!source.includes(candidate)) return candidate;
  }
}

function formulaColor(markdown: MarkdownInternals): string {
  return resolveFormulaColor({ sampleStyle: markdown.defaultTextStyle?.color });
}

function imageMarker(
  index: number,
  columns: number,
  inline: boolean,
): string {
  if (!inline) return `${BLOCK_MARKER_PREFIX}${index.toString(36)}__`;
  const privateUseCharacter = String.fromCodePoint(0xe000 + index);
  return privateUseCharacter.repeat(columns);
}

function blockMarkerGuard(marker: string, source: string): string | undefined {
  const stem = marker.slice(0,-2);
  // Never claim text from the original as ours. If its text covers the slot
  // stem, the suffix cannot safely distinguish a truncated marker.
  for (let n = BLOCK_MARKER_SIGNATURE.length; n <= stem.length; n++) {
    const prefix = stem.slice(0,n);
    if (!source.includes(prefix)) return prefix;
  }
  return undefined;
}

function allocateMathImageId(): number {
  return (allocateImageId() & 0xffffff) || 1;
}

function formulaIdentity(
  latex: string,
  display: boolean,
  context: { start: number; end: number },
): string {
  return JSON.stringify([context.start, context.end, display, latex]);
}

function matchingLineage(
  lineages: TransformLineage[],
  source: string,
  layoutKey: string,
): TransformLineage | undefined {
  let match: TransformLineage | undefined;
  for (const candidate of lineages) {
    if (candidate.layoutKey !== layoutKey || !source.startsWith(candidate.source)) continue;
    if (!match || candidate.source.length > match.source.length) match = candidate;
  }
  return match;
}

/**
 * Install a reversible display-only wrapper around Pi's Markdown renderer.
 * The source Markdown is restored before render() returns, so session history
 * and provider context always retain the original LaTeX.
 */
export function installMarkdownMathPatch(renderer: TerminalMathRenderer): MathPatchController {
  const baseRender = Markdown.prototype.render;
  let enabled = true;
  let installed = true;
  let transformCache = new WeakMap<Markdown, CachedTransform>();
  let renderCache = new WeakMap<Markdown, CachedRender>();
  let transformLineages: TransformLineage[] = [];
  let lineageUsage = 0;
  // A new append can close a fence or resolve an earlier link definition, so
  // only identical snapshots reuse analysis. Width/protocol do not affect it.
  let lastContext: { source: string; context: MarkdownContext } | undefined;
  let lastLayout: MathLayoutDiagnostics | undefined;

  const renderMath = function (this: Markdown, width: number, delegate: MarkdownRender): readonly string[] {
    const status: MathLayoutDiagnostics = {tableSkipped:0,widthSkipped:0,rasterFailures:0,attempts:0,excluded:0};
    lastLayout = status;
    const markdown = this as unknown as MarkdownInternals;
    const source = markdown.text;
    const protocol = getCapabilities().images;
    // Pi marks its transient reasoning component with a whole-block italic style.
    // Rasterizing it on every token floods Kitty and leaves no durable output to preserve.
    const isTransientReasoning = markdown.defaultTextStyle?.italic === true;
    if (
      !enabled ||
      !protocol ||
      typeof source !== "string" ||
      isTransientReasoning ||
      !containsPotentialMath(source)
    ) {
      return delegate.call(this, width);
    }

    const paddingX = normalizedPaddingX(markdown);
    const color = formulaColor(markdown);
    const cells = getCellDimensions();
    const contentWidth = Math.max(1, width - paddingX * 2);
    const layoutKey = `${width}:${paddingX}:${color}:${protocol}:${cells.widthPx}:${cells.heightPx}`;
    const maxBlockRows = Math.max(1, Math.floor(MAX_RASTER_HEIGHT_PX / cells.heightPx));

    let transformed: string;
    let fenceLanguage: string;
    let placements: FormulaImagePlacement[];
    let parsed: MarkdownContext;
    const cached = transformCache.get(this);
    if (cached?.source === source && cached.layoutKey === layoutKey) {
      ({ transformed, fenceLanguage, placements, context:parsed } = cached);
      Object.assign(status,cached.skipped);
    } else {
      placements = [];
      fenceLanguage = chooseFenceLanguage(source);
      const lineage = matchingLineage(transformLineages, source, layoutKey);
      const imageIds = new Map<string, number>();
      const occupied = new Set(source.match(/[\ue000-\uf8ff]/gu));
      let inlineIndex = 0;
      let blockIndex = 0;
      if (!lastContext || lastContext.source !== source) {
        try { lastContext = { source, context: markdownContext(source) }; }
        catch { return delegate.call(this,width); }
      }
      parsed = lastContext.context;
      transformed = expandMathInMarkdown(source, (latex, display, context) => {
        if (context.inTable) { status.tableSkipped++; return undefined; }
        const inline = !display && !context.standalone;
        if (inline && protocol !== "kitty") return undefined;

        const raster = renderer.render(latex, display, color, {
          maxWidthCells: contentWidth,
          maxHeightCells: inline ? 1 : maxBlockRows,
          cellWidthPx: cells.widthPx,
          cellHeightPx: cells.heightPx,
          fitHeight: inline,
          // The whole message is only an upper bound. Never squeeze a glyph
          // to it; the real list/quote layout below must accept it at this scale.
          preserveWidthScale: inline,
        });
        if (!raster) {
          if (renderer.lastFailure?.code === "width-limit") status.widthSkipped++;
          else status.rasterFailures++;
          return undefined;
        }

        const identity = formulaIdentity(latex, display, context);
        const imageId = lineage?.imageIds.get(identity) ?? allocateMathImageId();
        while (inline && inlineIndex < 0x1900 && occupied.has(String.fromCodePoint(0xe000 + inlineIndex))) inlineIndex++;
        if (inline && inlineIndex >= 0x1900) return undefined;
        const marker = imageMarker(inline ? inlineIndex++ : blockIndex++, raster.columns, inline);
        const blockGuard = inline ? undefined : blockMarkerGuard(marker,source);
        if ((!inline && !blockGuard) || source.includes(marker)) return undefined;
        imageIds.set(identity, imageId);
        placements.push({
          marker,
          sourceStart: context.start,
          blockGuard,
          imageId,
          raster,
          inline,
        });
        return marker;
      }, parsed, fenceLanguage);
      if (imageIds.size > 0) {
        const nextUsage = ++lineageUsage;
        if (lineage) {
          lineage.imageIds = imageIds;
          lineage.lastUsed = nextUsage;
          lineage.source = source;
        } else {
          transformLineages.push({ imageIds, layoutKey, lastUsed: nextUsage, source });
        }
        if (transformLineages.length > MAX_TRANSFORM_LINEAGES) {
          transformLineages.sort((left, right) => right.lastUsed - left.lastUsed);
          transformLineages = transformLineages.slice(0, MAX_TRANSFORM_LINEAGES);
        }
      }
      const {tableSkipped,widthSkipped,rasterFailures} = status;
      transformCache.set(this, { source, layoutKey, transformed, fenceLanguage, placements, context:parsed,
        skipped:{tableSkipped,widthSkipped,rasterFailures} });
    }

    if (transformed === source || placements.length === 0) {
      return delegate.call(this, width);
    }

    const layout = (text: string, registered: FormulaImagePlacement[]) => {
      status.attempts++;
      markdown.text = text;
      try {
        return insertFormulaImages(delegate.call(this,width),registered,{renderWidth:width,paddingX,fenceLanguage});
      } finally {
        markdown.text = source;
      }
    };
    let original: readonly string[] | undefined;
    const native = () => original ??= delegate.call(this,width);
    const trustedFootprints = (rows: readonly string[],registered: FormulaImagePlacement[]) => {
      if (!registered.some(p=>!p.inline)) return true;
      const footprints = blockMarkerFootprints(rows);
      if (!footprints.length) return true;
      // Confirm an ambiguous namespace against native output, not source text.
      const expected = blockMarkerFootprints(native());
      return footprints.length===expected.length && footprints.every((s,i)=>s===expected[i]);
    };
    // Every attempt starts from the already text-transformed source, never from
    // the previous rows. The transform hook belongs to the outer wrapper.
    const first = layout(transformed,placements);
    if (!first || !trustedFootprints(first.rows,placements)) {
      status.fallback = "untrusted";
      return native();
    }
    if (!first.retry) return first.rows;

    const failed = first.retry;
    status.excluded = failed.size;
    const remaining = placements.filter(p=>!failed.has(p));
    if (!remaining.length) { status.fallback="all-excluded"; return native(); }
    const byOffset = new Map(remaining.map(p=>[p.sourceStart,p.marker]));
    const retryText = expandMathInMarkdown(source,(_tex,_display,span)=>byOffset.get(span.start),parsed,fenceLanguage);
    const second = layout(retryText,remaining);
    const excludedChars = [...failed].map(p=>p.marker[0]!);
    if (!second || second.retry || !trustedFootprints(second.rows,remaining) ||
        second.rows.some(line=>excludedChars.some(char=>line.includes(char)))) {
      status.fallback = "retry-failed";
      return native();
    }
    return second.rows;
  };

  // Pi 0.99 applies native Markdown transformers inside render(). Run that
  // text-only stage before rasterization, once, then insert images after layout.
  // It cannot replace this hook: it has no access to final terminal rows.
  const rendering = new WeakSet<Markdown>();
  const delegates = new WeakMap<MarkdownRender, MarkdownRender>();
  const wrap = (delegate: MarkdownRender): MarkdownRender => {
    const wrapped: MarkdownRender = function (this: Markdown, width) {
      // Each generation keeps its own delegate. A cooperative wrapper can retain
      // an older generation without cycles or bypassing the renderer beneath it.
      if (rendering.has(this)) return delegate.call(this, width);
      rendering.add(this);
      const markdown = this as unknown as MarkdownInternals;
      const source = markdown.text;
      const options = markdown.options;
      const isTransientReasoning = markdown.defaultTextStyle?.italic === true;
      const protocol = getCapabilities().images;
      if (!enabled || !protocol || isTransientReasoning) {
        try {
          return delegate.call(this, width);
        } finally {
          rendering.delete(this);
        }
      }
      const paddingX = normalizedPaddingX(markdown);
      const color = formulaColor(markdown);
      const cells = getCellDimensions();
      const layoutKey = `${width}:${paddingX}:${color}:${protocol}:${cells.widthPx}:${cells.heightPx}`;
      const cachedRender = renderCache.get(this);
      if (
        cachedRender &&
        cachedRender.source === source &&
        cachedRender.width === width &&
        cachedRender.layoutKey === layoutKey &&
        cachedRender.enabled === enabled &&
        cachedRender.isTransientReasoning === isTransientReasoning &&
        cachedRender.delegate === delegate &&
        markdown.cachedLines !== undefined &&
        markdown.cachedLines === cachedRender.delegateCachedLines
      ) {
        lastLayout = cachedRender.layout;
        rendering.delete(this);
        return cachedRender.rows;
      }
      let didTransform = false;
      try {
        if (options?.transform) {
          const contentWidth = Math.max(1, width - paddingX * 2);
          const nextText = options.transform(source, contentWidth);
          didTransform = nextText !== source;
          markdown.text = nextText;
          markdown.options = { ...options, transform: undefined };
        }
        const rows = renderMath.call(this, width, delegate);
        if ((didTransform || (lastLayout && lastLayout.attempts > 0)) && markdown.cachedLines !== undefined) {
          renderCache.set(this, {
            source,
            width,
            layoutKey,
            enabled,
            isTransientReasoning,
            delegate,
            delegateCachedLines: markdown.cachedLines,
            rows,
            layout: lastLayout ?? { tableSkipped: 0, widthSkipped: 0, rasterFailures: 0, attempts: 0, excluded: 0 },
          });
        }
        return rows;
      } finally {
        markdown.text = source;
        markdown.options = options;
        rendering.delete(this);
      }
    };
    delegates.set(wrapped, delegate);
    return wrapped;
  };
  let patchedRender = wrap(baseRender);
  Markdown.prototype.render = patchedRender;
  return {
    get lastLayout() { return lastLayout; },
    isEnabled: () => enabled,
    setEnabled(value: boolean) {
      enabled = value;
      renderCache = new WeakMap();
    },
    clearTransformCache() {
      transformCache = new WeakMap();
      renderCache = new WeakMap();
      transformLineages = [];
      lineageUsage = 0;
      lastContext = undefined;
    },
    rearm() {
      if (!installed || delegates.has(Markdown.prototype.render)) return;
      patchedRender = wrap(Markdown.prototype.render);
      Markdown.prototype.render = patchedRender;
    },
    uninstall() {
      enabled = false;
      transformCache = new WeakMap();
      renderCache = new WeakMap();
      transformLineages = [];
      lineageUsage = 0;
      lastContext = undefined;
      const delegate = delegates.get(Markdown.prototype.render);
      if (installed && delegate) Markdown.prototype.render = delegate;
      // Older generations retained by other extensions now pass through to
      // their own delegates; never overwrite a renderer owned by someone else.
      installed = false;
    },
  };
}
