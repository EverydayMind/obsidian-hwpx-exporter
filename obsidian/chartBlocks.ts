import { randomBytes } from 'crypto';
import { L } from '../src/locale';
import { stripObsidianComments } from '../src/obsidianComments';
import { blankRenderableBlocks, scanRenderableBlocks, spliceBlocks, type RenderableBlock } from '../src/renderableBlocks';
import type { DisabledCapture } from './captureReport';
import type { CaptureOptions } from './captureSelection';
import { chartTitle } from './chartTitles';
import type { CapturedAsset } from './svgCapture';

export const BLOCK_IMAGE_API = Symbol.for('dev.chart-hands.block-image-v1');
export const MAX_CHART_BLOCKS = 20;
const LANGUAGES = ['plotly', 'chart-hands-static'] as const;
type ChartLanguage = typeof LANGUAGES[number];
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const MAX_PNG_BYTES = 8 * 1024 * 1024;
const TOTAL_PNG_BYTES = 32 * 1024 * 1024;
const TOTAL_TIMEOUT_MS = 60_000;

interface ChartImage {
    bytes: Uint8Array;
    width: number;
    height: number;
    title?: string;
}

interface BlockImageApi {
    protocol: 'chart-hands-block-image';
    version: 1;
    languages: readonly string[];
    check(language: string, source: string): { ok: true; title?: string; width?: number; height?: number } | { ok: false; reason: string; empty?: boolean };
    render(language: string, source: string, signal?: AbortSignal): Promise<ChartImage>;
}

export type InspectedChartBlock = { language: ChartLanguage; line: number; block: RenderableBlock }
    & ({ ok: true; title?: string; width: number; height: number; slip?: string } | { ok: false; reason: string; empty?: true });

export function blockImageApi(plugin: unknown): BlockImageApi | null {
    const api = (plugin as { [BLOCK_IMAGE_API]?: Partial<BlockImageApi> } | null | undefined)?.[BLOCK_IMAGE_API];
    return api?.protocol === 'chart-hands-block-image' && api.version === 1
        && typeof api.check === 'function' && typeof api.render === 'function'
        ? api as BlockImageApi : null;
}

function singleLine(value: unknown): string {
    return Array.from(String(value instanceof Error ? value.message : value).replace(/\s+/g, ' ').trim()).slice(0, 200).join('');
}

/** A period among others with a stray character between its digits ("2도026-04") or there twice: a slip in a copied block. */
function mistypedPeriod(source: string): string | undefined {
    let labels: unknown;
    try { labels = (JSON.parse(source) as { labels?: unknown } | null)?.labels; } catch { return undefined; }
    if (!Array.isArray(labels)) return undefined;
    const period = /^\d{4}(?:[-./]\d{1,2}){0,2}$/, texts = labels.filter((label): label is string => typeof label === 'string');
    if (texts.filter(text => period.test(text)).length < 2) return undefined;
    const slip = texts.find(text => /^\d+[^\d\-./]+\d/.test(text) && period.test(text.replace(/[^\d\-./]/g, '')));
    if (slip === undefined) {
        const second = labels.findIndex((label, i) => typeof label === 'string' && period.test(label) && labels.indexOf(label) < i);
        if (second < 0) return undefined;
        const label = labels[second] as string, first = labels.indexOf(label) + 1;
        return singleLine(L({
            ko: `labels에 두 번 있는 기간: "${label}"(${first}번째, ${second + 1}번째). 틀린 쪽을 맞는 기간으로 고친다`,
            en: `"${label}" is in labels twice (items ${first} and ${second + 1}); correct the wrong one`,
        }));
    }
    const right = slip.replace(/[^\d\-./]/g, '');
    return singleLine(L({ ko: `labels의 "${slip}"에 다른 글자가 끼었다. "${right}"로 고친다`, en: `"${slip}" in labels has a stray character; write "${right}"` }));
}

export function inspectChartBlocks(markdown: string, api: BlockImageApi, options: Pick<CaptureOptions, 'captureRenderedBlocks'>): InspectedChartBlock[] {
    const lines = stripObsidianComments(markdown, { keepLineCount: true });
    const visible: string[] = [];
    const sourceLines: number[] = [];
    for (const [index, line] of lines.entries()) {
        if (line === undefined) continue;
        sourceLines.push(index + 1);
        visible.push(line);
    }
    const stripped = visible.join('\n');
    let lineIndex = 0;
    let offset = 0;
    return scanRenderableBlocks(stripped, { languages: LANGUAGES, includeSvgFiles: false }).map((block, index) => {
        while (offset < block.start) {
            offset = stripped.indexOf('\n', offset) + 1;
            lineIndex++;
        }
        const language = block.hint === 'plotly' ? 'plotly' : 'chart-hands-static';
        const item = { language, line: sourceLines[lineIndex], block } as const;
        if (index >= MAX_CHART_BLOCKS) return { ...item, ok: false, reason: L({ ko: '한 노트에 20개까지 그린다', en: 'up to 20 charts per note' }) };
        if (language === 'plotly' && !options.captureRenderedBlocks) {
            return { ...item, ok: false, reason: L({ ko: '그림 캡처를 꺼 두었다', en: 'image capture is off' }) };
        }
        try {
            const checked = api.check(language, block.source);
            if (!checked.ok) return { ...item, ok: false, reason: singleLine(checked.reason), ...(checked.empty === true ? { empty: true as const } : {}) };
            const title = chartTitle(checked.title);
            const { width, height } = checked;
            const size = width !== undefined && height !== undefined && validDisplaySize(width, height)
                ? { width, height } : { width: 700, height: language === 'plotly' ? 450 : 420 };
            const slip = language === 'chart-hands-static' ? mistypedPeriod(block.source) : undefined;
            return { ...item, ...size, ok: true, ...(title ? { title } : {}), ...(slip ? { slip } : {}) };
        } catch (error) {
            return { ...item, ok: false, reason: singleLine(error) };
        }
    });
}

export function chartBlockLocation(chart: InspectedChartBlock, reason: string): string {
    return L({ ko: `${chart.line}줄(${reason})`, en: `line ${chart.line} (${reason})` });
}

function chartBlockFailure(chart: InspectedChartBlock, reason: string): string {
    return L({ ko: `${chart.language} 블록 ${chartBlockLocation(chart, reason)}을 그림으로 만들 수 없다.`,
        en: `Cannot render the ${chart.language} block at ${chartBlockLocation(chart, reason)} as an image.` });
}

export function plotlyUsesScreenCapture(options: CaptureOptions): boolean {
    return options.captureRenderedBlocks && options.captureThirdPartyRenderers
        && options.thirdPartyLanguages.some(language => language.trim().toLowerCase() === 'plotly');
}

/** Whether an agent's export stops at this block. Without screen capture a refused plotly block stays as code, but one with nothing to draw is a mistake. */
export function chartBlocksSaving(chart: InspectedChartBlock, options: CaptureOptions): boolean {
    return chart.ok ? chart.slip !== undefined : (chart.language === 'chart-hands-static' || chart.empty === true || plotlyUsesScreenCapture(options));
}

export function chartCaptureSuggestions(disabled: DisabledCapture[], charts: InspectedChartBlock[] | null, captureRenderedBlocks: boolean): DisabledCapture[] {
    if (!charts || captureRenderedBlocks) return disabled;
    const plotly: DisabledCapture = { hint: 'plotly', switches: ['captureRenderedBlocks'] };
    if (disabled.some(block => block.hint === 'plotly')) return disabled.map(block => block.hint === 'plotly' ? plotly : block);
    return [...disabled, ...charts.filter(chart => chart.language === 'plotly').map(() => plotly)];
}

export function assertChartBlocksExportable(charts: InspectedChartBlock[], options: CaptureOptions, frozen: boolean): void {
    const failures = charts.flatMap(chart => chart.language === 'chart-hands-static' && !chart.ok
        ? [chartBlockFailure(chart, chart.reason)] : []);
    if (frozen) {
        for (const chart of charts) if (chart.ok && chart.slip) failures.push(L({ ko: `차트 블록에 오타가 있어 저장하지 않았다: ${chartBlockLocation(chart, chart.slip)}. 노트를 고치고 다시 시도한다.`,
            en: `Not saved, because a chart block has a typing slip: ${chartBlockLocation(chart, chart.slip)}. Correct the note and try again.` }));
        const refusals = charts.flatMap(chart => chart.language === 'plotly' && !chart.ok && chartBlocksSaving(chart, options) ? [chartBlockLocation(chart, chart.reason)] : []);
        if (refusals.length) {
            const locations = refusals.join(', ');
            failures.push(L({ ko: `plotly 블록을 그림으로 만들 수 없어 저장하지 않았다: ${locations}. 이 블록을 지우거나 build_chart의 staticBlock으로 바꾸고 다시 시도한다.`,
                en: `Could not save because the plotly blocks could not be rendered as images: ${locations}. Remove these blocks or replace them with staticBlock from build_chart and try again.` }));
        }
    }
    if (failures.length) throw new Error(failures.join('\n'));
}

function validDisplaySize(width: number, height: number): boolean {
    return Number.isFinite(width) && Number.isFinite(height) && width >= 200 && width <= 2_000 && height >= 100 && height <= 2_000;
}

function validateImage(image: ChartImage): void {
    const { bytes, width, height } = image;
    if (!(bytes instanceof Uint8Array) || bytes.length < 33 || bytes.length > MAX_PNG_BYTES
        || PNG_SIGNATURE.some((value, index) => bytes[index] !== value)) {
        throw new Error(L({ ko: 'PNG 서명이 잘못되었거나 8 MiB 제한을 넘었다', en: 'invalid PNG signature or image exceeds 8 MiB' }));
    }
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const pngWidth = header.getUint32(16);
    const pngHeight = header.getUint32(20);
    if (header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452
        || pngWidth < 1 || pngWidth > 4_000 || pngHeight < 1 || pngHeight > 4_000 || pngWidth * pngHeight > 12_000_000) {
        throw new Error(L({ ko: 'PNG의 IHDR 또는 그림 크기가 잘못되었다', en: 'invalid PNG IHDR or pixel dimensions' }));
    }
    if (!validDisplaySize(width, height)
        || Math.abs(pngWidth * height / (pngHeight * width) - 1) > 0.01) {
        throw new Error(L({ ko: '표시 크기가 범위를 벗어나거나 PNG의 가로세로 비율과 다르다', en: 'display dimensions are out of range or the PNG aspect ratio differs' }));
    }
}

type TrialPicture = { block: RenderableBlock; width: number; height: number; title?: string };
const placeholderPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

export interface TrialPictures {
    markdown: string;
    assets: ReadonlyMap<string, CapturedAsset>;
}

function pictureReplacement(picture: TrialPicture, bytes: Uint8Array, nonce: string, assets: Map<string, CapturedAsset>) {
    const sequence = String(assets.size + 1).padStart(3, '0');
    const syntheticPath = `hwpx-render-${nonce}-${sequence}.png`;
    assets.set(syntheticPath, { bytes: Buffer.from(bytes), ext: 'png', displayWidthPx: picture.width, displayHeightPx: picture.height, sourceKind: 'img' });
    return { block: { ...picture.block, alt: picture.title || '' }, syntheticPath };
}

export function trialPictures(markdown: string, pictures: TrialPicture[]): TrialPictures {
    const assets = new Map<string, CapturedAsset>();
    const nonce = randomBytes(16).toString('hex');
    const replacements = pictures.map(picture => pictureReplacement(picture, placeholderPng, nonce, assets));
    return { markdown: spliceBlocks(markdown, replacements).markdown, assets };
}

export async function drawChartBlocks(
    strippedMarkdown: string, charts: InspectedChartBlock[], api: BlockImageApi, options: CaptureOptions,
    frozen: boolean, signal?: AbortSignal
): Promise<{ markdown: string; assets: Map<string, CapturedAsset>; rest: string }> {
    signal?.throwIfAborted();
    assertChartBlocksExportable(charts, options, frozen);
    const assets = new Map<string, CapturedAsset>();
    const replacements: Parameters<typeof spliceBlocks>[1] = [];
    if (!charts.some(chart => chart.ok)) return { markdown: strippedMarkdown, assets, rest: strippedMarkdown };

    const nonce = randomBytes(16).toString('hex');
    const stop = new AbortController();
    const renderSignal = stop.signal;
    // AbortSignal.any needs a newer Electron than the oldest installer this plugin supports.
    const forwardAbort = () => stop.abort(signal?.reason);
    signal?.addEventListener('abort', forwardAbort, { once: true });
    const timeoutError = new Error(L({ ko: '차트 렌더링 시간 60초를 넘었다', en: 'chart rendering exceeded 60 seconds' }));
    const deadline = performance.now() + TOTAL_TIMEOUT_MS;
    const timer = window.setTimeout(() => stop.abort(timeoutError), TOTAL_TIMEOUT_MS);
    let total = 0;
    try {
        for (const chart of charts) {
            if (!chart.ok) continue;
            try {
                if (performance.now() >= deadline) stop.abort(timeoutError);
                renderSignal.throwIfAborted();
                const image = await renderWithinBudget(api, chart, renderSignal);
                if (performance.now() >= deadline) stop.abort(timeoutError);
                renderSignal.throwIfAborted();
                validateImage(image);
                if (total + image.bytes.length > TOTAL_PNG_BYTES) {
                    throw new Error(L({ ko: '차트 PNG 합계가 32 MiB를 넘었다', en: 'chart PNGs exceed 32 MiB in total' }));
                }
                total += image.bytes.length;
                replacements.push(pictureReplacement({ block: chart.block, width: image.width, height: image.height,
                    title: chartTitle(image.title) || chart.title }, image.bytes, nonce, assets));
            } catch (error) {
                const failure = chartBlockFailure(chart, singleLine(error));
                if (frozen || signal?.aborted || chart.language === 'chart-hands-static') throw new Error(failure);
                console.warn(failure);
            }
        }
    } finally {
        window.clearTimeout(timer);
        signal?.removeEventListener('abort', forwardAbort);
    }
    return { markdown: spliceBlocks(strippedMarkdown, replacements).markdown, assets,
        rest: blankRenderableBlocks(strippedMarkdown, replacements.map(({ block }) => block)) };
}

async function renderWithinBudget(api: BlockImageApi, chart: InspectedChartBlock, signal: AbortSignal): Promise<ChartImage> {
    let abort: (() => void) | undefined;
    try {
        const cancelled = new Promise<never>((_, reject) => {
            abort = () => reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)));
            signal.addEventListener('abort', abort, { once: true });
        });
        return await Promise.race([cancelled, Promise.resolve().then(() => {
            signal.throwIfAborted();
            return api.render(chart.language, chart.block.source, signal);
        })]);
    } finally {
        if (abort) signal.removeEventListener('abort', abort);
    }
}
