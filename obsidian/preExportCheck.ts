import { createHash } from 'crypto';
import { MarkoToPandocAdapter } from '../src/markoAdapter';
import { rewriteObsidianImageEmbeds } from '../src/obsidianImageEmbeds';
import { stripObsidianComments } from '../src/obsidianComments';
import { blankRenderableBlocks, scanRenderableBlocks } from '../src/renderableBlocks';
import type { TemplateInspection } from '../src/templateInspector';
import { disabledCaptureLanguages } from './captureReport';
import type { CaptureOptions, CaptureSwitch } from './captureSelection';
import { chartCaptureSuggestions, inspectChartBlocks, MAX_CHART_BLOCKS, type blockImageApi } from './chartBlocks';

export interface PreExportHost {
    markdown: string;
    options: CaptureOptions;
    resolveImage(source: string): string | null;
    exists(path: string): boolean;
    /** The converter's own fallback when resolveImage gives nothing: note-folder relative, traversal refused. */
    fallbackExists(source: string): boolean;
    renderer: unknown;
    blockImageApi?: ReturnType<typeof blockImageApi>;
    inspect(): Promise<TemplateInspection>;
}

export async function preExportCheck(host: PreExportHost) {
    const markdown = stripObsidianComments(host.markdown);
    const images: string[] = [];
    const visit = (value: unknown): void => {
        if (Array.isArray(value)) { value.forEach(visit); return; }
        if (!value || typeof value !== 'object') return;
        const node = value as { t?: string; c?: unknown };
        if (node.t === 'Image' && Array.isArray(node.c)) {
            const target: unknown = (node.c as unknown[])[2];
            const source: unknown = Array.isArray(target) ? (target as unknown[])[0] : undefined;
            if (typeof source === 'string') images.push(source);
        }
        if (node.c !== undefined) visit(node.c);
        else Object.values(value).forEach(visit);
    };
    visit(new MarkoToPandocAdapter().parse(rewriteObsidianImageEmbeds(markdown)));
    // Same order as the converter's image step: remote/data first, then the resolver, then the note-folder fallback.
    const remote = images.filter(source => /^[a-z]+:\/\//i.test(source) || /^data:/i.test(source));
    const missing = images.filter(source => {
        if (remote.includes(source)) return false;
        if (!source) return true;
        const resolved = host.resolveImage(source);
        if (resolved && host.exists(resolved)) return false;
        return !host.fallbackExists(source);
    });
    // The conversion reports skipped rendered blocks with this exact function.
    const inspected = host.blockImageApi ? inspectChartBlocks(host.markdown, host.blockImageApi, host.options) : null;
    const drawable = inspected?.filter(chart => chart.ok);
    const rest = drawable ? blankRenderableBlocks(markdown, drawable.map(chart => chart.block)) : markdown;
    const disabled = chartCaptureSuggestions(disabledCaptureLanguages(rest, host.options), inspected, host.options.captureRenderedBlocks);
    const charts = drawable?.length ?? scanRenderableBlocks(markdown, { languages: ['chart-hands-static'], includeSvgFiles: false }).length;
    const renderer = host.renderer as { protocol?: unknown; version?: unknown; render?: unknown } | null | undefined;
    const rendererMissing = !host.blockImageApi
        && (!renderer || renderer.protocol !== 'chart-hands-static' || renderer.version !== 1 || typeof renderer.render !== 'function');
    let markers: TemplateInspection['unknownMarkers'] = [];
    let inspectionError = '';
    try { markers = (await host.inspect()).unknownMarkers; } catch (error) { inspectionError = error instanceof Error ? error.message : String(error); }
    const chartCheck = inspected && {
        limit: MAX_CHART_BLOCKS,
        exceeded: inspected.length > MAX_CHART_BLOCKS,
        staticRefusals: inspected.flatMap(chart => chart.language === 'chart-hands-static' && !chart.ok
            ? [{ line: chart.line, reason: chart.reason }] : []),
    };
    return { missing, remote, disabled, charts, rendererMissing, markers, inspectionError, ...(chartCheck ? { chartCheck } : {}) };
}

export type PreExportFacts = Awaited<ReturnType<typeof preExportCheck>>;
export function preExportDecision(facts: PreExportFacts) {
    const blocked = facts.chartCheck ? facts.chartCheck.staticRefusals.length > 0
        : facts.charts > 0 && (facts.rendererMissing || facts.charts > 10);
    const switches: CaptureSwitch[] = [...new Set(facts.disabled.flatMap(x => x.switches))];
    // Web/data images and a failed template inspection are shown only when something else opens the window.
    const items = [facts.missing.length ? 'images' : '', facts.disabled.length ? 'capture' : '', facts.markers.length ? 'markers' : '', blocked || facts.chartCheck?.exceeded ? 'charts' : ''].filter(Boolean);
    const digest = createHash('sha256').update(JSON.stringify(facts)).digest('hex');
    return { items, stop: items.length > 0, blocked, switches, digest };
}
