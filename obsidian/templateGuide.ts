import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DOMParser, type Element } from '@xmldom/xmldom';
import { ConversionConfig } from '../src/config';
import { convertString } from '../src/converterApi';
import { loadTemplateZip, readTemplate } from '../src/hwpx/packaging';
import { formatMetaDate } from '../src/hwpx/inlineText';
import { localizer, type Locale } from '../src/locale';
import { children } from '../src/template-derive/xml';
import { inspectTemplateXml } from '../src/templateInspector';

/**
 * What a note looks like in one template: which Markdown becomes which part of
 * the document, with the symbols, numbers and boxes the template adds, and
 * where the frontmatter values go. Everything is read from trial conversions
 * and from the notes the template's author wrote above the rules, so it holds
 * for any template and nothing here knows a template by name.
 */

/** META_MARKER for text that is read from the XML already, where a name may hold < and >. */
const FIELD = /\{\{META:([^{}|]+?)(?:\|format=([^{}]*))?\}\}/g;
const MARKER = /\{\{([^{}\r\n]{1,60})\}\}/g;
const MAX_NOTE = 60;
const LEVELS = [1, 2, 3, 4, 5, 6];
const LIST_LEVELS = [1, 2, 3, 4];
/** Fixed text around a field is cut in the middle beyond this many characters. */
const MAX_FIXED_TEXT = 40;
/** The dates of the trial conversions: another one for each field, and none that a template would hold. */
const trialDate = (index: number) => `${1907 + index}-${String(index % 12 + 1).padStart(2, '0')}-${String(index % 28 + 1).padStart(2, '0')}`;
/** Styles measured one by one, and the length of the whole description: both keep a template with very many parts quick to read. */
const MAX_STYLES = 24;
const MAX_FIELDS = 60; // and as many lines that hold them
const MAX_GUIDE_CHARS = 5000;
const MAX_LINE_CHARS = 300;

/** One place of the converted document in which a sample word was found. */
interface Seen { text: string; cells: string[] | null; label: string; newPage: boolean; points: number; bold: boolean; color: string; underline: boolean; centered: boolean; boxed: boolean; order: number }

const kids = (element: Element, name: string) => children(element).filter((child) => child.localName === name);
const all = (element: Element, name: string) => Array.from(element.getElementsByTagNameNS('*', name));
/** The paragraph's place in a page header or footer, or none. */
function runningPart(paragraph: Element): '' | 'header' | 'footer' {
    for (let up = paragraph.parentNode as Element | null; up; up = up.parentNode as Element | null) if (up.localName === 'header' || up.localName === 'footer') return up.localName;
    return '';
}
const squeeze = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Text of a paragraph itself, without the tables and pictures it holds. */
function ownText(paragraph: Element): string {
    return kids(paragraph, 'run').flatMap((run) => kids(run, 't')).map((node) => node.textContent ?? '').join('');
}

class Rendered {
    private readonly fonts = new Map<string, Element>();
    private readonly shapes = new Map<string, Element>();
    private readonly fills = new Map<string, Element>();
    readonly found: { word: string; seen: Seen }[] = [];
    /** Every paragraph with text or a picture, in document order: page headers, footers and text boxes included. */
    readonly lines: { text: string; order: number; running: string }[] = [];
    private readonly orders = new Map<Element, number>();

    constructor(headerXml: string, sectionXml: string) {
        const parser = new DOMParser();
        const header = parser.parseFromString(headerXml, 'text/xml').documentElement!;
        for (const [name, map] of [['charPr', this.fonts], ['paraPr', this.shapes], ['borderFill', this.fills]] as const) {
            for (const element of all(header, name)) map.set(element.getAttribute('id') ?? '', element);
        }
        const section = parser.parseFromString(sectionXml, 'text/xml').documentElement!;
        for (const [order, paragraph] of all(section, 'p').entries()) {
            const text = squeeze(ownText(paragraph));
            this.orders.set(paragraph, order);
            if (text || kids(paragraph, 'run').some((run) => kids(run, 'pic').length > 0)) this.lines.push({ text, order, running: runningPart(paragraph) });
        }
        this.walk(kids(section, 'p'), null);
    }

    private visible(id: string | null): boolean {
        const fill = this.fills.get(id ?? '');
        if (!fill) return false;
        const sides = ['leftBorder', 'rightBorder', 'topBorder', 'bottomBorder'].map((name) => all(fill, name)[0]?.getAttribute('type') ?? 'NONE');
        const face = all(fill, 'winBrush')[0]?.getAttribute('faceColor') ?? 'none';
        return sides.filter((type) => type !== 'NONE').length >= 1 || !/^(none|#FFFFFF)$/i.test(face);
    }

    private walk(paragraphs: Element[], table: { cells: string[]; label: string; newPage: boolean; boxed: boolean; row: string[] } | null): void {
        for (const paragraph of paragraphs) {
            const text = ownText(paragraph), order = this.orders.get(paragraph) ?? 0, shape = this.shapes.get(paragraph.getAttribute('paraPrIDRef') ?? '');
            const newPage = paragraph.getAttribute('pageBreak') === '1' || (!!shape && all(shape, 'breakSetting')[0]?.getAttribute('pageBreakBefore') === '1');
            for (const match of text.matchAll(/Zq[a-z]+/g)) {
                const run = kids(paragraph, 'run').find((item) => kids(item, 't').some((node) => (node.textContent ?? '').includes(match[0]))) ?? kids(paragraph, 'run')[0];
                const font = this.fonts.get(run?.getAttribute('charPrIDRef') ?? '');
                const line = font && kids(font, 'underline')[0];
                this.found.push({ word: match[0], seen: {
                    text, cells: table?.cells ?? null, label: table?.label ?? '', newPage: newPage || !!table?.newPage,
                    points: Number(font?.getAttribute('height') ?? 0) / 100, bold: !!font && kids(font, 'bold').length > 0,
                    color: font?.getAttribute('textColor') ?? '#000000', underline: !!line && line.getAttribute('type') !== 'NONE',
                    centered: !!shape && all(shape, 'align')[0]?.getAttribute('horizontal') === 'CENTER',
                    boxed: !!table?.boxed || this.visible((shape && all(shape, 'border')[0]?.getAttribute('borderFillIDRef')) ?? null), order } });
            }
            for (const run of kids(paragraph, 'run')) {
                for (const tbl of kids(run, 'tbl')) {
                    const rows = kids(tbl, 'tr').map((row) => kids(row, 'tc'));
                    const text = (cell: Element) => squeeze(all(cell, 't').map((node) => node.textContent ?? '').join(''));
                    for (const row of rows) for (const [at, cell] of row.entries()) {
                        const cells = row.map(text);
                        this.walk(kids(kids(cell, 'subList')[0] ?? cell, 'p'), { cells, row: cells, label: cells.slice(0, at).filter((value) => value && !/Zq/.test(value)).at(-1) ?? '',
                            newPage: newPage || !!table?.newPage, boxed: !!table?.boxed || this.visible(cell.getAttribute('borderFillIDRef')) });
                    }
                }
            }
        }
    }

    at(word: string): Seen | null { return this.found.find((item) => item.word === word)?.seen ?? null; }
}

/** The line above a rule in the template says what the rule is for. */
export function readRuleNotes(sectionXml: string): Map<string, string> {
    const notes = new Map<string, string>();
    let above = '';
    for (const paragraph of kids(new DOMParser().parseFromString(sectionXml, 'text/xml').documentElement!, 'p')) {
        const own = squeeze(ownText(paragraph)), tables = kids(paragraph, 'run').flatMap((run) => kids(run, 'tbl'));
        if (!tables.length) { above = /\{\{/.test(own) ? '' : own || above; continue; }
        for (const match of squeeze(tables.map((tbl) => tbl.textContent ?? '').join(' ')).matchAll(MARKER)) {
            const name = match[1].split('|')[0].trim();
            if (above && [...above].length <= MAX_NOTE && !notes.has(name)) notes.set(name, above);
        }
        above = '';
    }
    return notes;
}

/** The table row a paragraph stands in: the innermost one. */
function rowOf(paragraph: Element): Element | null {
    let up = paragraph.parentNode as Element | null;
    while (up && up.localName !== 'tr') up = up.parentNode as Element | null;
    return up;
}

/** A line of the template that holds frontmatter fields, as the template prints it: a paragraph, or a whole table row. */
interface FieldLine { fields: { name: string; format: string }[]; print: (value: (field: string, format: string) => string) => string; paragraphs: ((value: (field: string, format: string) => string) => string)[]; running: '' | 'header' | 'footer' }

export function readFieldLines(sectionXml: string): FieldLine[] {
    const out: FieldLine[] = [], rows = new Map<Element, FieldLine>();
    const cut = (text: string) => [...text].length > MAX_FIXED_TEXT ? `${[...text].slice(0, 15).join('')} … ${[...text].slice(-15).join('')}` : text;
    const filler = (text: string, shorten: boolean) => (value: (field: string, format: string) => string): string => {
        const parts: string[] = [];
        let from = 0;
        const fixed = (piece: string) => parts.push(shorten ? cut(piece) : piece);
        for (const match of text.matchAll(FIELD)) { fixed(text.slice(from, match.index)); parts.push(value(match[1].trim(), match[2] ?? '')); from = match.index + match[0].length; }
        fixed(text.slice(from));
        return squeeze(parts.join(''));
    };
    for (const paragraph of all(new DOMParser().parseFromString(sectionXml, 'text/xml').documentElement!, 'p')) {
        const text = ownText(paragraph), fields = [...text.matchAll(FIELD)].map((match) => ({ name: match[1].trim(), format: match[2] ?? '' }));
        if (!fields.length) continue;
        const row = rowOf(paragraph);
        const known = row && rows.get(row);
        if (known) { known.fields.push(...fields); known.paragraphs.push(filler(text, false)); continue; }
        // The other cells of the row are what names the value ("Department | …").
        const cells = row && kids(row, 'tc').map((cell) => all(cell, 'p').filter((inner) => rowOf(inner) === row).map(ownText).filter((own) => own.trim()).join(' / ')).filter(Boolean);
        const line: FieldLine = { fields, running: runningPart(paragraph), paragraphs: [filler(text, false)], print: filler(cells ? cells.join(' | ') : text, true) };
        if (row) rows.set(row, line);
        out.push(line);
    }
    return out;
}

export async function describeTemplateGuide(templateBytes: Uint8Array, locale: Locale, config: ConversionConfig = new ConversionConfig()): Promise<string[] | null> {
    const L = localizer(locale);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hwpx-guide-'));
    try {
        const template = path.join(root, 'template.hwpx'), output = path.join(root, 'output.hwpx');
        fs.writeFileSync(template, templateBytes);
        const { headerXml, sectionXml } = await readTemplate(template);
        const rules = new Set(inspectTemplateXml(headerXml, sectionXml).markers.map((rule) => rule.marker.slice(2, -2)));
        const fieldLines = readFieldLines(sectionXml), notes = readRuleNotes(sectionXml);
        // A property is one key whatever its case; it is a date when any of its places gives a date format.
        const fields = [...new Map(fieldLines.flatMap((item) => item.fields).map(({ name }) => [name.toLowerCase(), name] as const).reverse()).values()].reverse();
        const dates = new Set(fieldLines.flatMap((item) => item.fields).filter(({ format }) => format).map(({ name }) => name.toLowerCase()));
        const dated = (field: string) => dates.has(field.toLowerCase());
        const render = async (markdown: string, values = false): Promise<Rendered> => {
            const front = fields.map((field, i) => `${JSON.stringify(field)}: ${values ? (dated(field) ? trialDate(i) : `Zqf${letters(i)}`) : '""'}`);
            await convertString(`---\n${front.join('\n')}\n---\n\n${markdown}`, output, { referenceDoc: template, config });
            const zip = await loadTemplateZip(fs.readFileSync(output));
            return new Rendered(await zip.files['Contents/header.xml'].async('string'), await zip.files['Contents/section0.xml'].async('string'));
        };

        /** What the template puts beside the text of a part by itself: a symbol, a number, or the cells of a heading table. */
        const word = L({ ko: '글', en: 'text' });
        const added = (seen: Seen, key: string): [string, string] => {
            const cells = (seen.cells ?? []).filter(Boolean);
            const [before = '', after = ''] = (cells.length > 1 ? cells.map((cell) => cell.replace(key, `${key} `)).join(' ') : seen.text).split(key).map(squeeze);
            return [before, after];
        };
        const shown = (seen: Seen | null, name: string, again?: Seen | null): string => {
            if (!seen) return '';
            const [before, after] = added(seen, name), next = again ? added(again, `${name}b`)[0] : before;
            return [
                ...(before && next !== before ? [L({ ko: `저절로 붙는 번호 "${before}", "${next}" …`, en: `numbered by itself "${before}", "${next}" …` })]
                    : before ? [L({ ko: `저절로 붙는 기호 "${before}"`, en: `gets "${before}" by itself` })] : []),
                ...(after ? [L({ ko: `뒤에 저절로 붙는 글 "${after}"`, en: `followed by "${after}" by itself` })] : []),
            ].join(', ');
        };
        const looks = (seen: Seen | null, first?: Seen | null): string[] => !seen ? [] : [
            ...(seen.newPage ? [first && !first.newPage ? L({ ko: '문서 맨 앞이 아니면 새 쪽', en: 'on a new page unless it comes first' }) : L({ ko: '새 쪽에서 시작', en: 'on a new page' })] : []),
            ...(seen.boxed ? [L({ ko: '띠·상자', en: 'band or box' })] : []),
            ...(seen.centered ? [L({ ko: '가운데', en: 'centered' })] : []),
            `${seen.points}pt${seen.bold ? L({ ko: ' 굵게', en: ' bold' }) : ''}`];
        const line = (write: string, seen: Seen | null, name: string, rule: string, again?: Seen | null, first?: Seen | null): string => {
            const note = notes.get(rule);
            return `- ${write} → ${[shown(seen, name, again), ...looks(again ?? seen, first), ...(note ? [note] : [])].filter(Boolean).join(', ')}`;
        };

        // The first of each level stands under the first of the level above, and the second follows it: 1., 1.1., … 1.2., 2.
        const head = (n: number, second: string) => `${'#'.repeat(n)} Zqh${letters(n)}${second}\n\nZqx`;
        const heads = await render(`Zqbody\n\n${[...LEVELS.map((n) => head(n, '')), ...[...LEVELS].reverse().map((n) => head(n, 'b'))].join('\n\n')}\n`);
        const lists = await render(`Zqbody\n\n${LIST_LEVELS.map((n) => `${'  '.repeat(n - 1)}- Zql${letters(n)}`).join('\n')}\n\nZqx\n\n${LIST_LEVELS.map((n) => `${'   '.repeat(n - 1)}1. Zqo${letters(n)}`).join('\n')}\n\n> Zqquote\n\nZqx **Zqstrong** Zqx ==Zqmark==\n`);
        const under = new Map<number, string>();
        for (const n of LEVELS) if (rules.has(`H${n}`)) under.set(n, squeeze((await render(`Zqbody\n\n${'#'.repeat(n)} Zqh\n\n- Zql\n`)).at('Zql')?.text.replace('Zql', '') ?? ''));
        const lead = await render('> Zqlead\n\nZqbody\n'), leadTitled = await render('# Zqh\n\n> Zqlead\n\nZqbody\n');

        const out: string[] = [];
        const body = lists.at('Zqbody'), H = (n: number) => heads.at(`Zqh${letters(n)}`);
        const absent: string[] = [];
        const whole = (seen: Seen | null, name: string, again?: Seen | null) => [shown(seen, name, again), ...looks(seen)].join();
        const plain = body && whole({ ...body, newPage: false }, 'Zqbody');
        const heading = (n: number) => whole(H(n), `Zqh${letters(n)}`, heads.at(`Zqh${letters(n)}b`));
        for (let n = 1; n <= 6; n++) {
            if (!rules.has(`H${n}`) || heading(n) === plain) { absent.push(`\`${'#'.repeat(n)}\``); continue; }
            let last = n;
            while (last < 6 && rules.has(`H${last + 1}`) && heading(last + 1) === heading(n) && !notes.has(`H${last + 1}`)) last++;
            out.push(line(`\`${'#'.repeat(n)}\`${last > n ? `~\`${'#'.repeat(last)}\`` : ''}`, H(n), `Zqh${letters(n)}`, `H${n}`, heads.at(`Zqh${letters(n)}b`), n === 1 ? leadTitled.at('Zqh') : null));
            n = last;
        }
        out.push(line(L({ ko: '보통 문단', en: 'plain paragraph' }), body && { ...body, newPage: false }, 'Zqbody', 'BODY'));
        const symbols = (kind: string) => LIST_LEVELS.map((n) => squeeze(lists.at(`Zq${kind}${letters(n)}`)?.text.replace(`Zq${kind}${letters(n)}`, '') ?? ''));
        if ([...rules].some((name) => /^LIST_BULLET_/.test(name))) {
            const bullets = symbols('l'), starts = [...under].filter(([, symbol]) => symbol && symbol !== bullets[0]);
            out.push(L({ ko: `- \`-\` 목록 → 저절로 붙는 기호 단계마다 ${bullets.join(' , ')}${starts.length ? ` (${starts.map(([n, symbol]) => `\`${'#'.repeat(n)}\` 아래에서는 ${symbol}부터`).join(', ')})` : ''}`,
                en: `- \`-\` list → symbols by level ${bullets.join(' , ')}, added by itself${starts.length ? ` (${starts.map(([n, symbol]) => `under \`${'#'.repeat(n)}\` it starts from ${symbol}`).join(', ')})` : ''}` }));
        } else absent.push(L({ ko: '`-` 목록', en: '`-` list' }));
        if ([...rules].some((name) => /^LIST_ORDERED_/.test(name))) out.push(L({ ko: `- \`1.\` 목록 → 저절로 붙는 번호 단계마다 ${symbols('o').join(' , ')}`, en: `- \`1.\` list → numbers by level ${symbols('o').join(' , ')}, added by itself` }));
        else absent.push(L({ ko: '`1.` 목록', en: '`1.` list' }));
        const quote = lists.at('Zqquote');
        for (const doc of [lead, leadTitled]) {
            const found = doc.at('Zqlead'), seen = found && { ...found, newPage: false }, where = L({ ko: '본문 맨 앞의 인용문', en: 'a quote before all other text' });
            if (seen && quote && whole(seen, 'Zqlead') !== whole(quote, 'Zqquote')) {
                const rule = [...rules].find((name) => /^QUOTE:/.test(name)) ?? '';
                out.push(line(`${where}(\`>\`)`, seen, 'Zqlead', rule)); break;
            }
        }
        if (rules.has('QUOTE')) out.push(line(L({ ko: '그 밖의 인용문(`>`)', en: 'other quotes (`>`)' }), quote, 'Zqquote', '')); else absent.push(L({ ko: '`>` 인용문', en: '`>` quote' }));
        const styles = [...rules].map((rule) => ({ rule, variant: /^(H[1-6]|BODY):([^\s:]+)$/.exec(rule) })).filter(({ variant }) => variant && !/[0-9]|^[가-하]?[.)]/.test(variant[2]));
        for (const { rule, variant } of styles.slice(0, MAX_STYLES)) {
            if (!variant) continue;
            const mark = variant[1] === 'BODY' ? '' : `${'#'.repeat(Number(variant[1][1]))} `;
            const seen = (await render(`Zqbody\n\n<!-- hwpx:style=${variant[2]} -->\n${mark}Zqv\n`)).at('Zqv');
            const what = mark ? `\`${mark.trim()}\`` : L({ ko: '문단', en: 'paragraph' });
            out.push(line(L({ ko: `바로 윗줄에 \`<!-- hwpx:style=${variant[2]} -->\`를 둔 ${what}`, en: `${what} with \`<!-- hwpx:style=${variant[2]} -->\` on the line above` }), seen, 'Zqv', rule));
        }
        if (styles.length > MAX_STYLES) out.push(L({ ko: `- 그 밖의 스타일: ${styles.length - MAX_STYLES}개는 적지 않았다.`, en: `- Other styles: ${styles.length - MAX_STYLES} not listed.` }));
        for (const [rule, write, name] of [['STRONG', '**', 'Zqstrong'], ['HIGHLIGHT', '==', 'Zqmark']] as const) {
            const seen = lists.at(name);
            if (rules.has(rule) && seen && body && (seen.color !== body.color || seen.underline)) out.push(`- \`${write}${word}${write}\` → ${[seen.bold ? L({ ko: '굵게', en: 'bold' }) : '', seen.color !== body.color ? L({ ko: `글자색 ${seen.color}`, en: `color ${seen.color}` }) : '', seen.underline ? L({ ko: '밑줄', en: 'underlined' }) : ''].filter(Boolean).join(', ')}`);
        }
        if (![...rules].some((name) => name.startsWith('CELL_'))) absent.push(L({ ko: '표', en: 'table' }));

        const filled = fields.length ? await render('Zqbody\n', true) : null, start = (filled ?? lists).at('Zqbody'), cover = !!start?.newPage && (filled ?? lists).lines.some((seen) => !seen.running && seen.order < start.order);
        const sample = (field: string, format: string) => {
            const index = Math.max(0, fields.findIndex((name) => name.toLowerCase() === field.toLowerCase()));
            return !dated(field) ? `Zqf${letters(index)}` : format ? formatMetaDate(trialDate(index), format) : trialDate(index);
        };
        // Only what the converted document really holds is told: a paragraph the body replaces takes its fields with it.
        const free = [...filled?.lines ?? []];
        const found = fieldLines.map((item) => {
            const orders: number[] = [];
            for (const print of item.paragraphs) {
                const index = free.findIndex((seen) => seen.running === item.running && seen.text === print(sample));
                if (index >= 0) orders.push(free.splice(index, 1)[0].order);
            }
            return { item, order: orders.length ? Math.min(...orders) : undefined, printed: orders.length > 0 };
        });
        for (const entry of found) if (!entry.printed) {
            const left = free.find((seen) => seen.running === entry.item.running && entry.item.fields.some(({ name, format }) => seen.text.includes(sample(name, format))));
            if (left) Object.assign(entry, { printed: true, order: left.order });
        }
        const printed = found.filter((entry) => entry.printed), used = new Set(printed.flatMap(({ item }) => item.fields.map(({ name }) => name.toLowerCase())));
        const names = fields.filter((field) => used.has(field.toLowerCase()));
        const describeFields = (limit: number): string[] => {
            const shownNames = names.slice(0, limit), kept = new Set(shownNames.map((name) => name.toLowerCase())), days = shownNames.filter(dated), lines: string[] = [];
            const groups = new Map<string, string[]>();
            let told = 0, untold = 0;
            for (const { item, order } of printed) {
                if (!item.fields.some(({ name }) => kept.has(name.toLowerCase()))) continue;
                const place = item.running === 'header' ? L({ ko: '머리말', en: 'page header' }) : item.running === 'footer' ? L({ ko: '꼬리말', en: 'page footer' })
                    : order === undefined || !start ? '' : order > start.order ? L({ ko: '문서 끝', en: 'end' }) : cover ? L({ ko: '표지', en: 'cover' }) : L({ ko: '문서 앞', en: 'beginning' });
                const whole = item.print((field) => `〈${field}〉`), text = `\`${whole.length > MAX_LINE_CHARS ? `${whole.slice(0, MAX_LINE_CHARS)} …` : whole}\``, group = groups.get(place) ?? groups.set(place, []).get(place)!;
                if (group.includes(text)) continue;
                if (told < limit) { group.push(text); told++; } else untold++;
            }
            lines.push(L({ ko: '- 칸: 서식은 노트 맨 위 frontmatter의 값을 아래 줄의 〈 〉 자리에 그대로 인쇄한다. 줄의 다른 글이 그 칸의 뜻을 알려 준다.', en: '- Fields: the template prints the frontmatter values at the top of the note, as written, in place of 〈 〉 in the lines below. The other text of a line tells what the field is for.' }));
            for (const [place, texts] of groups) if (texts.length) lines.push(`  - ${place ? `${place}: ` : ''}${texts.join(', ')}`);
            if (names.length > shownNames.length) lines.push(L({ ko: `  - 칸이 ${names.length}개라 앞의 ${shownNames.length}개만 적었다.`, en: `  - There are ${names.length} fields; only the first ${shownNames.length} are listed.` }));
            else if (untold) lines.push(L({ ko: `  - 이 칸들이 인쇄되는 줄이 ${untold}개 더 있다.`, en: `  - These fields are printed in ${untold} more lines.` }));
            // The dates come first, where notes have their date property. The form names every field once.
            const form = [...days, ...shownNames.filter((field) => !dated(field))];
            lines.push(L({ ko: `- 노트는 아래 틀로 시작한다. 볼트의 노트가 쓰는 다른 속성은 틀의 끝에 더한다. 자료에 값이 없는 칸은 콜론 뒤를 비워 둔다. 빈 칸은 빈 채로 인쇄된다.${days.length ? ` ${days.join(', ')}에는 이 문서의 날짜를 적는다. 인쇄할 때 서식이 정한 날짜 꼴로 바뀐다.` : ''}`,
                en: `- Start the note with this form. Add other properties that the Vault's notes use at its end. Leave nothing after the colon when the source has no value; the field is then printed empty.${days.length ? ` ${days.join(', ')}: the date of this document. The template prints it in its own date format.` : ''}` }),
                '---', ...form.map((field) => `${plainKey(field) ? field : JSON.stringify(field)}:${dated(field) ? ' YYYY-MM-DD' : ''}`), '---');
            if (names.some((field) => field.toLowerCase() === 'title')) lines.push(L({ ko: '- 문서 제목은 title 칸에 적고 본문에 되풀이하지 않는다.', en: '- The document title goes in the title field and is not repeated in the body.' }));
            return lines;
        };
        if (cover) out.unshift(L({ ko: '- 표지가 따로 있고 본문은 다음 쪽에서 시작한다.', en: '- There is a cover page; the body starts on the next page.' }));
        if (absent.length) out.push(L({ ko: `- 이 서식에 따로 모양이 없는 것: ${absent.join(', ')}. 되도록 쓰지 않는다.`, en: `- Without a look of their own in this template: ${absent.join(', ')}. Avoid them.` }));
        if (!names.length) return out;
        let limit = MAX_FIELDS, lines = describeFields(limit);
        while (limit > 10 && [...lines, ...out].join('\n').length > MAX_GUIDE_CHARS) lines = describeFields(limit -= 10);
        return [...lines, ...out];
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

/** Whether YAML reads the name as text without quotes: not a number, and none of its words for true, false and nothing. */
function plainKey(name: string): boolean {
    return /^[\p{L}_][\p{L}\p{N}_ -]*$/u.test(name) && !/^(null|true|false|yes|no|on|off|y|n)$/i.test(name);
}

/** 0 → a, 1 → b, … 26 → aa: sample words must not hold digits, which the converter reads as numbering. */
function letters(n: number): string {
    let text = '';
    for (let left = n; ; left = Math.floor(left / 26) - 1) { text = String.fromCharCode(97 + left % 26) + text; if (left < 26) return text; }
}
