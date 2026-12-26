import { DOMParser, type Element } from '@xmldom/xmldom';
import { children } from './template-derive/xml';

interface CharShape {
    height: number;
    wide: number;
    space: number;
    narrow: number;
    latin: number;
}

interface ParagraphShape {
    left: number;
    right: number;
    indent: number;
    before: number;
    after: number;
    spacingType: string;
    spacing: number;
    keepWord: boolean;
    breakBefore: boolean;
    keepNext: boolean;
}

interface ParagraphLayout {
    shape: ParagraphShape;
    heights: number[];
    breakBefore: boolean;
    pictures: number[];
    tables: number[];
    lines: number;
    /** Has text of its own; a paragraph without any is an empty line. */
    written: boolean;
    text: string;
}

/** What takes up the height of a section, as parts of one page. Spacing counts with the block it belongs to. */
export interface HeightUse {
    /** `each` holds the heights of the single pictures. */
    pictures: { count: number; height: number; each?: number[] };
    tables: { count: number; height: number };
    text: { count: number; height: number };
    /** Empty lines, mostly the template's own. */
    blank: { count: number; height: number };
    /** The template or the note starts a page on purpose, so less content does not always mean fewer pages. */
    fixedBreaks: boolean;
}

const objects = new Set(['tbl', 'pic', 'rect', 'container', 'equation']);
const narrow = '.,:;\'"!|il()[]·';
const descendants = (element: Element, name: string) => Array.from(element.getElementsByTagNameNS('*', name));
const first = (element: Element, name: string) => element.getElementsByTagNameNS('*', name).item(0);
const direct = (element: Element, name: string) => children(element).find(child => child.localName === name);
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

function required<T>(value: T | null | undefined): T {
    if (value == null) throw new Error();
    return value;
}

function number(element: Element, name: string): number {
    const value = element.getAttribute(name);
    if (!value?.trim() || !Number.isFinite(Number(value))) throw new Error();
    return Number(value);
}

function charShape(element: Element): CharShape {
    const height = number(element, 'height');
    const ratio = required(first(element, 'ratio'));
    const spacing = required(first(element, 'spacing'));
    const latin = number(ratio, 'latin') / 100;
    const latinSpacing = number(spacing, 'latin') / 100;
    if (height <= 0) throw new Error();
    return {
        height,
        wide: height * (number(ratio, 'hangul') + number(spacing, 'hangul')) / 100 * 0.97,
        space: height * (0.5 * latin + latinSpacing),
        narrow: height * (0.34 * latin + latinSpacing),
        latin: height * (0.55 * latin + latinSpacing),
    };
}

function paragraphShape(element: Element): ParagraphShape {
    const active = descendants(element, 'case').find(item => first(item, 'lineSpacing')) ?? element;
    const margin = (name: string) => {
        const item = first(active, name);
        return item ? Math.trunc(number(item, 'value')) : 0;
    };
    const lineSpacing = first(active, 'lineSpacing');
    const spacingType = lineSpacing?.getAttribute('type') ?? 'PERCENT';
    const spacing = lineSpacing ? number(lineSpacing, 'value') : 160;
    if (spacingType === 'PERCENT' && spacing <= 0) throw new Error();
    const breaks = first(element, 'breakSetting');
    return {
        left: margin('left'), right: margin('right'), indent: margin('intent'),
        before: margin('prev'), after: margin('next'), spacingType, spacing,
        keepWord: breaks?.getAttribute('breakNonLatinWord') === 'KEEP_WORD',
        breakBefore: breaks?.getAttribute('pageBreakBefore') === '1',
        keepNext: breaks?.getAttribute('keepWithNext') === '1',
    };
}

function charWidth(char: string, point: number, shape: CharShape): number {
    if ((point >= 0x1100 && point <= 0x11ff) || (point >= 0x2e80 && point <= 0xd7a3)
        || (point >= 0xf900 && point <= 0xfaff) || (point >= 0xff00 && point <= 0xff60)) return shape.wide;
    if (char === ' ') return shape.space;
    return narrow.includes(char) ? shape.narrow : shape.latin;
}

class Layout {
    private readonly chars = new Map<string, CharShape>();
    private readonly paragraphs = new Map<string, ParagraphShape>();

    constructor(header: Element) {
        for (const element of descendants(header, 'charPr')) this.chars.set(required(element.getAttribute('id')), charShape(element));
        for (const element of descendants(header, 'paraPr')) this.paragraphs.set(required(element.getAttribute('id')), paragraphShape(element));
    }

    paragraph(paragraph: Element, width: number, splitTable = false): ParagraphLayout {
        const shape = required(this.paragraphs.get(required(paragraph.getAttribute('paraPrIDRef'))));
        const runs = children(paragraph).filter(child => child.localName === 'run').map(run => ({
            font: required(this.chars.get(required(run.getAttribute('charPrIDRef')))),
            nodes: children(run),
        }));
        const available = width - shape.left - shape.right;
        let size = 0;
        for (const run of runs) if (run.nodes.length) size = Math.max(size, run.font.height);
        size ||= runs[0]?.font.height ?? 1000;
        const lineHeight = (height: number) => shape.spacingType === 'PERCENT' ? height * shape.spacing / 100
            : shape.spacingType === 'FIXED' ? shape.spacing : height + shape.spacing;

        let heights: number[] = [];
        let x = Math.max(0, shape.indent);
        let currentHeight = 0;
        let wordWidth = 0;
        const pictures: number[] = [], tables: number[] = [];
        let written = false;
        let text = '';
        let splittableRows: number[] | undefined;
        const newLine = () => {
            heights.push(lineHeight(currentHeight || size));
            x = currentHeight = wordWidth = 0;
        };
        for (const { font, nodes } of runs) for (const node of nodes) {
            if (node.localName === 't') {
                for (let piece = node.firstChild; piece; piece = piece.nextSibling) {
                    if (piece.nodeName.split(':').pop() === 'lineBreak') { newLine(); text += ' '; }
                    if (piece.nodeType !== 3 && piece.nodeType !== 4) continue;
                    text += piece.nodeValue ?? '';
                    for (const char of piece.nodeValue ?? '') {
                        const point = char.codePointAt(0) ?? 0;
                        const advance = charWidth(char, point, font);
                        const breakable = char === ' ' || (!shape.keepWord && point >= 0x1100);
                        if (x + advance > available && char !== ' ') {
                            heights.push(lineHeight(currentHeight || size));
                            x = breakable ? 0 : Math.min(wordWidth, available / 2);
                            currentHeight = font.height;
                        }
                        x += advance;
                        written ||= char.trim() !== '';
                        currentHeight = Math.max(currentHeight, font.height);
                        wordWidth = breakable ? 0 : wordWidth + advance;
                    }
                }
            } else if (node.localName && objects.has(node.localName)) {
                const dimensions = required(direct(node, 'sz'));
                const margin = direct(node, 'outMargin');
                const outerHeight = margin ? number(margin, 'top') + number(margin, 'bottom') : 0;
                const rows = node.localName === 'tbl' ? this.rows(node) : undefined;
                if (rows) {
                    if (splitTable && ['CELL', 'TABLE'].includes(node.getAttribute('pageBreak') ?? '')) splittableRows = rows;
                }
                if (x > 1) newLine();
                heights.push((rows ? sum(rows) : number(dimensions, 'height')) + outerHeight + lineHeight(size) - size);
                if (rows) tables.push(heights[heights.length - 1]);
                else if (node.localName === 'pic') pictures.push(heights[heights.length - 1]);
                x = currentHeight = wordWidth = 0;
            }
        }
        if (x > 0 || !heights.length) newLine();
        const lines = heights.length - tables.length - pictures.length;
        if (tables.length === 1 && heights.length === 1 && splittableRows) {
            heights = [...splittableRows, Math.max(0, heights[0] - sum(splittableRows))];
        }
        return { shape, heights, breakBefore: shape.breakBefore || paragraph.getAttribute('pageBreak') === '1', pictures, tables, lines, written, text: text.trim().replace(/\s+/g, ' ').slice(0, 200) };
    }

    private rows(table: Element): number[] {
        const defaultMargin = direct(table, 'inMargin');
        return children(table).filter(child => child.localName === 'tr').map(row => {
            let height = 0;
            for (const cell of children(row)) {
                if (cell.localName !== 'tc') continue;
                const span = direct(cell, 'cellSpan');
                if (span && number(span, 'rowSpan') !== 1) continue;
                const size = required(direct(cell, 'cellSz'));
                const margin = required(cell.getAttribute('hasMargin') === '1' ? direct(cell, 'cellMargin') : defaultMargin ?? direct(cell, 'cellMargin'));
                const width = number(size, 'width') - number(margin, 'left') - number(margin, 'right');
                let content = number(margin, 'top') + number(margin, 'bottom');
                let last: ParagraphLayout | undefined;
                for (const paragraph of children(required(direct(cell, 'subList')))) {
                    if (paragraph.localName !== 'p') continue;
                    last = this.paragraph(paragraph, width);
                    content += sum(last.heights) + last.shape.before + last.shape.after;
                }
                if (last?.shape.spacingType === 'PERCENT') {
                    const line = last.heights[last.heights.length - 1];
                    content -= line - line * 100 / last.shape.spacing;
                }
                height = Math.max(height, content, number(size, 'height'));
            }
            return height;
        });
    }
}

/** Estimate occupied height on each page of a portrait, single-column section. */
export function estimatePages(headerXml: string, sectionXml: string): { fill: number[]; use: HeightUse; written: { text: string; lines: number }[] } | null {
    try {
        const parser = new DOMParser({ onError: () => { throw new Error(); } });
        const header = required(parser.parseFromString(headerXml, 'application/xml').documentElement);
        const section = required(parser.parseFromString(sectionXml, 'application/xml').documentElement);
        const page = required(first(section, 'pagePr'));
        if (page.getAttribute('landscape') !== 'WIDELY' || descendants(section, 'colPr').some(col => number(col, 'colCount') > 1)) return null;
        const margin = required(first(page, 'margin'));
        const marginSize = (...names: string[]) => sum(names.map(name => number(margin, name)));
        const width = number(page, 'width') - marginSize('left', 'right', 'gutter');
        const height = number(page, 'height') - marginSize('top', 'bottom', 'header', 'footer');
        if (width <= 0 || height <= 0) return null;

        const layout = new Layout(header);
        const paragraphs = children(section).filter(child => child.localName === 'p').map(p => layout.paragraph(p, width, true));
        if (!paragraphs.length) return null;
        const fill: number[] = [];
        let y = 0;
        const nextPage = () => {
            fill.push(Math.max(0, Math.min(1, y / height)));
            y = 0;
        };
        for (let i = 0; i < paragraphs.length; i++) {
            const { shape, heights, breakBefore } = paragraphs[i];
            if (breakBefore && y > 0) nextPage();
            if (shape.keepNext && y > 0 && !paragraphs[i - 1]?.shape.keepNext) {
                let need = 0;
                let after = 0;
                let j = i;
                do {
                    const next = paragraphs[j++];
                    need += after + next.shape.before + sum(next.heights);
                    after = next.shape.after;
                } while (paragraphs[j]?.shape.keepNext && !paragraphs[j].breakBefore);
                const following = paragraphs[j];
                if (following && !following.breakBefore) need += after + following.shape.before + following.heights[0];
                if (y + need > height) nextPage();
            }
            if (y > 0) y += shape.before;
            for (let line of heights) {
                if (!Number.isFinite(line) || Math.ceil(line / height) >= 2 ** 32) return null;
                if (y + line > height && y > 0) nextPage();
                while (line > height) {
                    fill.push(1);
                    line -= height;
                }
                y += line;
            }
            y += shape.after;
        }
        nextPage();
        const none = () => ({ count: 0, height: 0 });
        const use: HeightUse = { pictures: { ...none(), each: paragraphs.flatMap(paragraph => paragraph.pictures).map(picture => picture / height) }, tables: none(), text: none(), blank: none(),
            fixedBreaks: paragraphs.slice(1).some(paragraph => paragraph.breakBefore) };
        for (const [i, { shape, heights, pictures, tables, lines, written }] of paragraphs.entries()) {
            const add = (kind: 'pictures' | 'tables' | 'text' | 'blank', count: number, size: number) => {
                use[kind].count += count;
                use[kind].height += size / height;
            };
            // Space above the first paragraph and below the last one takes no room, as in the layout above.
            const spacing = (i ? shape.before : 0) + (i < paragraphs.length - 1 ? shape.after : 0);
            add('pictures', pictures.length, sum(pictures) + (lines || tables.length ? 0 : spacing));
            add('tables', tables.length, sum(tables) + (lines || !tables.length ? 0 : spacing));
            add(written ? 'text' : 'blank', lines, sum(heights) - sum(pictures) - sum(tables) + (lines ? spacing : 0));
        }
        return { fill, use, written: paragraphs.filter(p => p.written).map(({ text, lines }) => ({ text, lines })) };
    } catch {
        return null;
    }
}
