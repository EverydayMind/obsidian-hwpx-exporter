/**
 * Table layout helpers: numeric cells and content-based column widths (plan 3.5).
 * Split out of markdownToHwpx.ts (plan 2.1).
 */

import type { PandocBlock } from '../types';
import { getPlainText } from './inlineText';
import { stripVariationSelectors } from './xmlText';

// A cell that holds only a number: 1,200 / -3.5 / 12% / ₩1,000 / 1,000원.
export const NUMERIC_CELL = /^[-+±]?[₩$€¥£]?\s?\d[\d,]*(?:\.\d+)?\s?(?:%|원|천원|백만원|억원|개|건|명|회|배)?$/;


const WIDE_CHAR = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/;

export interface CellTextMetrics {
    height: number;
    hangulRatio: number;
    latinRatio: number;
    hangulSpacing: number;
    latinSpacing: number;
    /** The Latin font draws `·` and curly quotes as wide as a Hangul syllable. */
    wideMarks?: boolean;
    /** The Latin font gives every letter, digit and mark one width. */
    fixedPitch?: boolean;
}

export interface CellMeasureInput {
    text: string;
    metrics: CellTextMetrics;
    marginLeft: number;
    marginRight: number;
}

/** Display width of text: wide (Hangul, CJK, fullwidth) characters count as two. */
export function displayWidth(text: string): number {
    let width = 0;
    for (const ch of text) {
        width += WIDE_CHAR.test(ch) ? 2 : 1;
    }
    return width;
}

/**
 * Character width in em: the widest over the fonts common in Korean documents, by class (font files, checked in Hangul 2024).
 * Counting every narrow character as a letter makes a table of six or more columns look too wide.
 */
function characterEm(ch: string, { wideMarks, fixedPitch }: CellTextMetrics): number {
    if (WIDE_CHAR.test(ch) || (wideMarks && ch > '~')) return 1.0;
    if (fixedPitch && ch <= '~') return 0.6;
    // Arrows, shapes, circled and Roman numbers, units and pictographs.
    if (ch.length > 1 || /[—…‰※\u2100-\u2E7F]/.test(ch)) return 1.0;
    if (/[.,:;·'‘’ijlI|]/.test(ch)) return 0.4;
    if (/[()[\]"“”!/]/.test(ch)) return 0.5;
    if (/[@WM%m]/.test(ch)) return 0.95;
    return /[\p{Lu}&w₩€#+=<>~±×÷-]/u.test(ch) ? 0.8 : 0.6;
}

/**
 * Estimated text width in HWPUNIT from a cell's character height, ratio and spacing.
 * `share` scales the characters whose width depends on the font.
 */
export function measureTextWidth(text: string, metrics: CellTextMetrics, share = 1): number {
    let total = 0;
    for (const ch of text) {
        const wide = WIDE_CHAR.test(ch);
        const ratio = wide ? metrics.hangulRatio : metrics.latinRatio;
        const spacing = wide ? metrics.hangulSpacing : metrics.latinSpacing;
        const em = characterEm(ch, metrics);
        total += Math.max(0, metrics.height * (ratio / 100) * (em < 1 ? em * share : em) + (metrics.height * spacing) / 100);
    }
    return total;
}

/**
 * Per-column minimum width to avoid breaking words (`need`, word width capped at 8 em) and widest single-line
 * cell width (`line`), both with the left/right margins and 2% for Hangul rounding.
 */
export function columnWordBounds(
    rows: CellMeasureInput[][],
    colCount: number,
    share = 1
): { need: number[]; line: number[] } {
    const need = Array.from({ length: colCount }, () => 0);
    const line = Array.from({ length: colCount }, () => 0);
    for (const row of rows) {
        const limit = Math.min(row.length, colCount);
        for (let col = 0; col < limit; col++) {
            const cell = row[col];
            const trimmed = cell.text.trim();
            if (!trimmed) continue;
            const margins = cell.marginLeft + cell.marginRight;
            const wholeLine = Math.ceil((measureTextWidth(trimmed, cell.metrics, share) + margins) * 1.02);
            if (wholeLine > line[col]) line[col] = wholeLine;
            const wordCap = 8 * cell.metrics.height;
            for (const word of trimmed.split(/\s+/)) {
                if (!word) continue;
                const wordWidth = Math.min(measureTextWidth(word, cell.metrics, share), wordCap);
                const required = Math.ceil((wordWidth + margins) * 1.02);
                if (required > need[col]) need[col] = required;
            }
        }
    }
    return { need, line };
}

function distributeProportionally(amount: number, capacities: number[]): number[] {
    const totalCapacity = capacities.reduce((sum, cap) => sum + cap, 0);
    if (amount <= 0 || totalCapacity <= 0) return capacities.map(() => 0);
    if (amount >= totalCapacity) return [...capacities];
    const exact = capacities.map((cap) => (amount * cap) / totalCapacity);
    const shares = exact.map((value, index) => Math.min(capacities[index], Math.floor(value)));
    const remainder = amount - shares.reduce((sum, share) => sum + share, 0);
    if (remainder > 0) {
        const order = capacities
            .map((cap, index) => ({ index, frac: exact[index] - shares[index], cap }))
            .filter((entry) => shares[entry.index] < entry.cap)
            .sort((a, b) => (b.frac - a.frac) || (b.cap - a.cap) || (a.index - b.index));
        for (let i = 0; i < remainder && i < order.length; i++) {
            shares[order[i].index] += 1;
        }
    }
    return shares;
}

/**
 * Widens columns whose longest word does not fit (`need[i] > widths[i]`) by taking width
 * from other columns in three ordered groups while keeping the total width exact.
 */
export function widenColumnsForWords(
    widths: number[],
    need: number[],
    line: number[]
): number[] {
    if (widths.length === 0) return [];
    const req = widths.map((_w, i) => Math.max(0, Math.ceil(need[i] ?? 0)));
    const fullLine = widths.map((_w, i) => Math.max(0, Math.ceil(line[i] ?? 0)));
    const deficits = widths.map((w, i) => Math.max(0, req[i] - w));
    const missing = deficits.reduce((sum, d) => sum + d, 0);
    if (missing <= 0) return [...widths];

    const result = [...widths];
    let remaining = missing;
    let taken = 0;

    const takeFromGroup = (capacities: number[]): void => {
        if (remaining <= 0) return;
        const available = capacities.reduce((sum, cap) => sum + cap, 0);
        if (available <= 0) return;
        const pull = Math.min(remaining, available);
        const shares = distributeProportionally(pull, capacities);
        for (let i = 0; i < result.length; i++) {
            result[i] -= shares[i];
        }
        remaining -= pull;
        taken += pull;
    };

    // (1) Single-line columns, down to max(need, line) so they stay on one line.
    takeFromGroup(result.map((w, i) =>
        deficits[i] === 0 && fullLine[i] <= widths[i]
            ? Math.max(0, w - Math.max(1, req[i], fullLine[i]))
            : 0
    ));
    // (2) Columns that already wrap across multiple lines, down to need.
    takeFromGroup(result.map((w, i) =>
        deficits[i] === 0 && fullLine[i] > widths[i]
            ? Math.max(0, w - Math.max(1, req[i]))
            : 0
    ));
    // (3) Any remaining donor width above need.
    takeFromGroup(result.map((w, i) =>
        deficits[i] === 0
            ? Math.max(0, w - Math.max(1, req[i]))
            : 0
    ));

    if (taken > 0) {
        const gains = distributeProportionally(taken, deficits);
        for (let i = 0; i < result.length; i++) {
            result[i] += gains[i];
        }
    }
    return result;
}

/**
 * Counts words with the widest form of their characters. When the table is too narrow for that but fits narrower forms,
 * down to 90% (what letters, digits and marks take in most fonts), it counts those.
 */
export function fitColumnWidthsToWords(
    widths: number[],
    rows: CellMeasureInput[][]
): number[] {
    const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
    const fits = (bounds: { need: number[] }) => sum(bounds.need) <= sum(widths);
    let chosen = columnWordBounds(rows, widths.length);
    if (!fits(chosen)) {
        const share = [0.98, 0.96, 0.94, 0.92, 0.9].find((value) => fits(columnWordBounds(rows, widths.length, value)));
        if (share) chosen = columnWordBounds(rows, widths.length, share);
    }
    return widenColumnsForWords(widths, chosen.need, chosen.line);
}


/** Column widths proportional to the longest cell text, each kept between 10% and 60% of the table. */
export function contentColumnWidths(rows: unknown[][], colCount: number, totalWidth: number): number[] {
    const longest = Array.from({ length: colCount }, () => 4);
    for (const cells of rows) {
        let col = 0;
        for (const raw of cells) {
            const cell = raw as [unknown, unknown, number, number, PandocBlock[]];
            const span = Math.max(1, cell[3] ?? 1);
            if (span === 1 && col < colCount) {
                const text = (cell[4] ?? []).map((blk) => (blk.t === 'Plain' || blk.t === 'Para' ? getPlainText(blk.c) : '')).join(' ');
                longest[col] = Math.max(longest[col], displayWidth(stripVariationSelectors(text).trim()));
            }
            col += span;
        }
    }
    const minRatio = Math.min(0.1, 1 / colCount);
    const maxRatio = Math.max(0.6, 1 / colCount);
    // Columns that hit a bound are fixed there; the rest share what is left by length.
    const fixed = new Map<number, number>();
    let ratios: number[] = [];
    for (let pass = 0; pass <= colCount; pass++) {
        const free = longest.map((_v, i) => i).filter((i) => !fixed.has(i));
        const remaining = 1 - [...fixed.values()].reduce((a, b) => a + b, 0);
        const freeSum = free.reduce((sum, i) => sum + longest[i], 0) || 1;
        ratios = longest.map((value, i) => fixed.get(i) ?? (value / freeSum) * remaining);
        const over = free.filter((i) => ratios[i] > maxRatio);
        const under = free.filter((i) => ratios[i] < minRatio);
        if (over.length === 0 && under.length === 0) break;
        over.forEach((i) => fixed.set(i, maxRatio));
        if (over.length === 0) under.forEach((i) => fixed.set(i, minRatio));
    }
    return ratios.map((r) => Math.round(r * totalWidth));
}
