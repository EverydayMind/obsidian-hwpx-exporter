import { loadTemplateZip } from '../src/hwpx/packaging';
import fs from 'node:fs';
import { localizer, type Locale } from '../src/locale';
import { estimatePages, type HeightUse } from '../src/pageEstimate';

export interface PageEstimate { fill: number[]; use: HeightUse; written?: { text: string; lines: number }[] }

export function textSections(written: NonNullable<PageEstimate['written']>, headings: { text: string; level: number }[], locale: Locale): { text: string; lines: number }[] | undefined {
    const level = [...new Set(headings.map(heading => heading.level))].sort((a, b) => a - b)
        .find(value => headings.filter(heading => heading.level === value).length >= 2);
    if (level === undefined) return;
    const selected = headings.filter(heading => heading.level === level);
    if (selected.length > 12) return;
    const matches: number[] = [];
    for (const heading of selected) {
        const text = heading.text.trim().replace(/\s+/g, ' ');
        const unnumbered = text.replace(/^(?:\d+|[\uac00-\ud7a3]|[ivxlcdm]+)[.)]\s+/i, '');
        const index = written.findIndex((paragraph, i) => i > (matches.at(-1) ?? -1)
            && !!unnumbered && (paragraph.text.endsWith(text) || paragraph.text.endsWith(unnumbered)));
        if (index < 0) return;
        matches.push(index);
    }
    const lines = (start: number, end: number) => written.slice(start, end).reduce((sum, paragraph) => sum + paragraph.lines, 0);
    const header = lines(0, matches[0]);
    const L = localizer(locale);
    const sections = [
        ...(header ? [{ text: L({ ko: '제목·머리글', en: 'title and header lines' }), lines: header }] : []),
        ...selected.map((heading, i) => ({ text: [...heading.text].length > 30 ? [...heading.text].slice(0, 30).join('') + '…' : heading.text,
            lines: lines(matches[i], matches[i + 1] ?? written.length) })),
    ];
    return sections.length <= 12 ? sections : undefined;
}

/** Fill of every page. Each section of the document starts on a new page. */
export async function readPageEstimate(output: string | Uint8Array): Promise<PageEstimate | null> {
    try {
        const zip = await loadTemplateZip(typeof output === 'string' ? fs.readFileSync(output) : Buffer.from(output));
        const read = (name: string) => zip.files[name].async('string');
        const headerXml = await read('Contents/header.xml');
        const sections = Object.keys(zip.files).filter(name => /^Contents\/section\d+\.xml$/.test(name))
            .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
        const all: PageEstimate[] = [];
        for (const name of sections) {
            const estimate = estimatePages(headerXml, await read(name));
            if (!estimate) return null;
            all.push(estimate);
        }
        if (!all.length) return null;
        const total = (kind: 'pictures' | 'tables' | 'text' | 'blank') => ({
            count: all.reduce((sum, { use }) => sum + use[kind].count, 0), height: all.reduce((sum, { use }) => sum + use[kind].height, 0) });
        return { fill: all.flatMap(estimate => estimate.fill), written: all.flatMap(estimate => estimate.written ?? []), use: { pictures: { ...total('pictures'), each: all.flatMap(({ use }) => use.pictures.each ?? []) }, tables: total('tables'), text: total('text'), blank: total('blank'),
            fixedBreaks: all.length > 1 || all[0].use.fixedBreaks } };
    } catch {
        return null;
    }
}

// Hangul can break lines a little differently, so the estimate may be a line or two off (one line of 15 pt is about 3% of a page).
const NEARLY_FULL = 0.95;
export const SAFE_FILL = 0.94;
/** So often a note is to be cut to the length that was set. After that the file is made as it is: the user can shorten it, and a model that went on cutting ended without a file. */
export const MOST_CUTS = 2;
/** The highest max_pages that a call can give. */
export const MOST_PAGES = 99;
// Fewer lines than this beside the pictures and tables is no page a user would ask for.
const MIN_PAGE_LINES = 6;

/** The last page is so full that a line or two may land on another page. */
export const mayRunOver = ({ fill }: PageEstimate): boolean => fill.length <= 8 && fill[fill.length - 1] >= NEARLY_FULL;

/** What leaving out this many pictures saves at least: which of them can go is not known here. */
const savedWithout = ({ count, height, each }: HeightUse['pictures'], out: number): number => each?.length === count
    ? [...each].sort((a, b) => a - b).slice(0, out).reduce((sum, one) => sum + one, 0) : out && out * height / count;

/** How much has to go to be sure of that many pages: in percent of a page, and as the lines of text left if only text is cut (besides some pictures). */
function cutAmount({ fill, use }: PageEstimate, pages: number, picturesOut = 0): { left: number; share: number } {
    const total = use.pictures.height + use.tables.height + use.text.height + use.blank.height;
    const cut = (pages === fill.length ? fill[fill.length - 1] - SAFE_FILL : total - pages + 1 - SAFE_FILL) - savedWithout(use.pictures, picturesOut);
    return { left: use.text.count && use.text.count - Math.ceil(cut * use.text.count / use.text.height), share: Math.ceil(cut * 100 - 1e-6) };
}

/** Pages that start on purpose do not go away with the text. */
const startsPages = ({ fill, use }: PageEstimate, pages: number): boolean => use.fixedBreaks && pages < fill.length;

/** Text alone cannot take a whole page off, but it can beside fewer pictures: the fewest to leave out, and the lines of text then left. */
function leavingPicturesOut(estimate: PageEstimate, pages: number): { pictures: number; lines: number } | undefined {
    const { pictures, text, fixedBreaks } = estimate.use;
    if (pages >= estimate.fill.length || fixedBreaks || !text.count || cutAmount(estimate, pages).left >= Math.min(MIN_PAGE_LINES, text.count / 2)) return;
    for (let out = 1; out < pictures.count; out++) {
        const { left, share } = cutAmount(estimate, pages, out);
        if (share <= 0 || left >= MIN_PAGE_LINES) return { pictures: out, lines: Math.min(text.count, left) };
    }
}

/** The lines of text left if a note of three or four pages is cut to one, or 0 when text alone cannot do it. */
function onePageLines(estimate: PageEstimate): number {
    const { fill, use } = estimate, left = fill.length > 2 && fill.length <= 4 && !use.fixedBreaks ? cutAmount(estimate, 1).left : 0;
    return left >= MIN_PAGE_LINES ? left : 0;
}

/** What takes up the pages, without the empty lines of the template. */
function heightParts({ pictures, tables, text }: HeightUse, locale: Locale): string[] {
    const L = localizer(locale), percent = (value: number) => Math.round(value * 100);
    return [
        ...(pictures.count ? [L({ ko: `그림 ${pictures.count}개 ${percent(pictures.height)}%`, en: `${pictures.count} ${pictures.count === 1 ? 'picture' : 'pictures'} ${percent(pictures.height)}%` })] : []),
        ...(tables.count ? [L({ ko: `표 ${tables.count}개 ${percent(tables.height)}%`, en: `${tables.count} ${tables.count === 1 ? 'table' : 'tables'} ${percent(tables.height)}%` })] : []),
        ...(text.count ? [L({ ko: `글 ${text.count}줄 ${percent(text.height)}%`, en: `${text.count} ${text.count === 1 ? 'line' : 'lines'} of text ${percent(text.height)}%` })] : []),
    ];
}

/** The first sentence about the length, also part of a save report. */
export function pageEstimateSentence(estimate: PageEstimate, omitted: number, locale: Locale): string {
    const L = localizer(locale), pages = estimate.fill.length;
    const over = omitted === 0 && mayRunOver(estimate);
    return L({ ko: `예상 분량: ${over ? `${pages}~${pages + 1}` : pages}쪽(추정).`,
        en: `Estimated length: ${over ? `${pages} to ${pages + 1}` : pages} ${pages === 1 && !over ? 'page' : 'pages'} (estimate).` });
}

/** For the save report of a note that is longer than the length that was set. Without it most answers called a two-page file "one page". */
export function overLimitSentence({ fill }: PageEstimate, limit: number, locale: Locale): string {
    return fill.length <= limit ? '' : localizer(locale)({ ko: ` 정한 ${limit}쪽을 넘는다. 사용자에게 이 쪽수를 알린다.`,
        en: ` That is over the ${limit} ${limit === 1 ? 'page that was' : 'pages that were'} set: tell the user this length.` });
}

/** The note has more pages than the user set, or a line or two may land on one more. */
export const overLimit = (estimate: PageEstimate, limit: number, unsure = false): boolean =>
    estimate.fill.length > limit || (estimate.fill.length === limit && !unsure && mayRunOver(estimate));

const cuttableHeight = ({ text, tables, blank }: HeightUse): number => text.height + tables.height + blank.height;

/** A note that was cut after a check, and still runs to a second or third page. After a pause any change that adds nothing counts as a cut. */
export function shortenedButOver(checked: PageEstimate, { fill, use }: PageEstimate, paused = false): boolean {
    return !use.fixedBreaks && fill.length <= 3 && (fill.length > 1 || mayRunOver({ fill, use }))
        && (cuttableHeight(checked.use) - cuttableHeight(use) > (paused ? -0.05 : 0.05) || use.pictures.count < checked.use.pictures.count);
}

const newPages = (locale: Locale) => localizer(locale)({ ko: '새 쪽에서 시작하는 제목이나 템플릿이 있어', en: 'A # heading or the template starts a new page' });
const lowerHeadings = (locale: Locale) => localizer(locale)({ ko: '둘째부터의 # 제목은 ##로 낮추', en: 'urn every # heading but the first into ##' });
// The host cuts a longer text, and the end of it says how to save.
const MOST_CHARACTERS = 300;

/** Why such a note is not saved yet. */
export function pagesOverText(estimate: PageEstimate, locale: Locale, limit?: number): string {
    const L = localizer(locale), { fill, use } = estimate, pages = fill.length, target = limit ?? Math.max(1, pages - 1), starts = startsPages(estimate, target);
    const { left, share } = cutAmount(estimate, target), lines = use.text.count;
    const percent = fill.map((value) => `${Math.round(value * 100)}%`);
    const one = limit === undefined ? onePageLines(estimate) : 0, out = one ? undefined : leavingPicturesOut(estimate, target);
    const beyond = !one && !out && share > 0 && left <= 0;
    const filled = pages > 4 ? '' : L({ ko: percent.map((value, i) => `${i + 1}쪽 ${value}`).join(', '), en: out || beyond ? '' : `filled ${percent.join(', ')}` });
    // A percentage alone does not say that the pictures fill the page: a model cut the text, gave up and saved two pages.
    const parts = heightParts(use, locale);
    const taken = Math.round(use.pictures.height * 100);
    const why = starts ? L({ ko: ` ${newPages('ko')} 글만 줄여서는 쪽이 줄지 않을 수 있습니다.`, en: ` ${newPages('en')}, whatever the length.` })
        : out ? L({ ko: ` 그림 ${use.pictures.count}개가 ${taken}%를 차지해 글만 줄${left > 0 ? `이면 ${left}줄밖에 남지` : '여서는 들어가지'} 않습니다.`, en: ` ${use.pictures.count} pictures take ${taken}% of a page.` })
        : beyond ? L({ ko: ` 차지하는 높이: ${parts.join(', ')}.`, en: ` Height used: ${parts.join(', ')}.` }) : '';
    const amount = one ? L({ ko: `글을 ${lines}줄에서 ${one}줄로(${target}쪽이면 ${share > 0 ? `${left}줄로` : `${lines}줄보다 적게`})`,
        en: `the text from ${lines} lines to ${one} (${target} pages: ${share > 0 ? left : `below ${lines}`})` })
        : share <= 0 ? L({ ko: '글을 더', en: 'the note further' })
        : left > 0 ? L({ ko: `글을 ${lines}줄에서 ${left}줄로`, en: `the text from ${lines} lines to ${left}` })
            : L({ ko: `적어도 ${share}%를`, en: `at least ${share}% of a page` });
    const cut = starts ? L({ ko: `${lowerHeadings('ko')}고${share > 0 ? ` ${amount} 줄이고` : ''}`, en: `t${lowerHeadings('en')}${share > 0 ? `, cut ${amount}` : ''}` })
        : !out ? L({ ko: `${amount} 줄이고`, en: `cut ${amount}` })
        : out.lines < lines ? L({ ko: `요청하지 않은 그림 ${out.pictures}개와 덜 중요한 절을 통째로 빼서 글을 ${lines}줄에서 ${out.lines}줄로 줄이고`, en: `drop ${out.pictures} not asked for, cut the text from ${lines} lines to ${out.lines}` })
            : L({ ko: `요청하지 않은 그림 ${out.pictures}개를 빼고`, en: `drop ${out.pictures} not asked for` });
    // Trimming words rarely saves a line.
    const whole = !out && !starts && share > 0 && left > 0 && lines - left > 2 ? L({ ko: ' 문구를 다듬는 것으로는 모자라니 절이나 항목을 통째로 빼세요.', en: one ? '' : ' Drop a whole section or item.' }) : '';
    // The pause is not a refusal. A model that only read "not saved yet" ended the turn with a report of a failed save, so the text says that there is no file.
    const none = L({ ko: '아직 저장하지 않아 이 한글 파일은 없습니다.', en: 'No new .hwpx yet:' });
    const goOn = L({ ko: ' 파일 없이 답을 끝내지 마세요.', en: ' Do not finish without it.' });
    const fitting = (compose: (why: string, filled: string) => string) => [[why, filled], [why, ''], ['', '']]
        .map(([because, shown]) => compose(because, shown)).find((text, i) => i === 2 || text.length <= MOST_CHARACTERS) as string;
    if (limit !== undefined) {
        const over = pages === limit ? L({ ko: `노트의 마지막 쪽이 거의 차서 max_pages ${limit}쪽을 넘을 수 있습니다`, en: `the last page is almost full and may run over max_pages ${limit}` })
            : L({ ko: `노트가 ${pages}쪽(추정)이라 max_pages ${limit}쪽을 넘습니다`, en: `the note has ${pages} pages (estimate), more than max_pages ${limit}` });
        // The way out of a longer note names its length. With "repeat the same call to save" a model gave up at once: it only left max_pages out.
        const otherwise = pages === limit ? L({ ko: '더 줄일 수 없으면 같은 호출을 그대로 다시 보내세요. 그러면 지금 쪽수대로 저장합니다.', en: 'If nothing more can go, repeat the same call to save.' })
            : L({ ko: `사용자가 ${pages}쪽도 괜찮다고 했${out ? '거나 그림을 모두 원했' : ''}으면 max_pages${pages > MOST_PAGES ? ' 없이' : `를 ${pages}쪽으로 바꿔`} 부르세요.`,
                en: `If the user accepts ${pages} pages${out ? ' or wants every picture' : ''}, call it with${pages > MOST_PAGES ? 'out max_pages' : ` max_pages ${pages}`}.` });
        return fitting((because, shown) => L({ ko: `${none} ${over}${shown && `(${shown})`}.${because} ${out ? '사용자가 ' : ''}${cut} export_note를 다시 부르세요.${whole} ${otherwise}${goOn}`,
            en: `${none} ${over}${shown && ` (${shown})`}.${because} ${cut[0].toUpperCase()}${cut.slice(1)} and call export_note again.${whole} ${otherwise}${goOn}` }));
    }
    const range = mayRunOver(estimate) ? L({ ko: `${pages}~${pages + 1}`, en: `${pages} to ${pages + 1}` }) : String(pages), wanted = one ? 1 : target;
    const fine = pages === 1 ? L({ ko: '2쪽으로 넘어가도', en: 'a second page is' }) : L({ ko: `${range}쪽이어도`, en: `${range} pages are` });
    return fitting((because, shown) => L({ ko: `${none} 고친 노트가 여전히 ${range}쪽(추정)입니다${shown && `(${shown})`}.${because} 사용자가 ${wanted}쪽을 정했으면 ${cut} export_note를 다시 부르세요.${whole} ${fine} 되면 같은 호출을 그대로 다시 보내세요. 그러면 저장합니다.${goOn}`,
        en: `${none} the note still has ${range} pages (estimate${shown && `; ${shown}`}).${because} If the user asked for ${wanted} page${wanted === 1 ? '' : 's'}, ${cut} and call export_note again.${whole} If ${fine} fine, repeat the same call to save.${goOn}` }));
}

/** What fills the pages and how much has to go to save one: without it a model cuts blindly and checks again and again. */
function describeHeightUse({ fill, use }: PageEstimate, locale: Locale, limit?: number, sections?: { text: string; lines: number }[]): string {
    const L = localizer(locale), percent = (value: number) => Math.round(value * 100), target = fill.length - 1;
    const { pictures, tables, text, blank } = use, total = pictures.height + tables.height + text.height + blank.height;
    const parts = [
        ...heightParts(use, locale),
        ...(percent(blank.height) ? [L({ ko: `빈 줄 ${percent(blank.height)}%`, en: `empty lines ${percent(blank.height)}%` })] : []),
    ];
    // Both line counts are given: an amount to cut alone is harder to aim for.
    let told = false;
    let firstFit = true;
    const fit = (pages: number) => {
        const inPages = L({ ko: `${pages}쪽`, en: `${pages} ${pages === 1 ? 'page' : 'pages'}` });
        if (startsPages({ fill, use }, pages)) return L({ ko: ` ${newPages('ko')} 글만 줄여서는 ${inPages}이 되지 않을 수 있다. ${lowerHeadings('ko')}면 이어진다.`,
            en: ` ${newPages('en')}, so cutting text may not get to ${inPages}. T${lowerHeadings('en')} to join them.` });
        // Only for a length that was set: nothing else asks for fewer pictures.
        const out = limit === undefined ? undefined : leavingPicturesOut({ fill, use }, pages);
        const { left, share } = out ? { left: out.lines, share: 0 } : cutAmount({ fill, use }, pages);
        // A picture or table that did not fit left room behind, so no amount can be named.
        if (!out && share <= 0) return L({ ko: ` ${inPages}에 확실히 넣으려면 글을 더 줄여야 한다.`, en: ` To be sure of ${inPages}, cut the note further.` });
        // Only for a large cut; for a small one the advice makes no difference.
        const large = !told && left > 0 && left <= text.count * 0.65;
        told ||= large;
        const showSections = firstFit && left > 0 && sections?.length;
        firstFit = false;
        const sectionText = showSections ? (() => {
            const list = sections.map(section => `"${section.text}" ${section.lines}`).join(', ');
            return L({ ko: ` 지금 글의 줄 수(제목 줄 포함): ${list}.`, en: ` Lines of text now (heading included): ${list}.` })
                + (large ? L({ ko: ' 줄 수를 맞추려면 덜 중요한 절을 제목까지 통째로 빼거나 합친다.', en: ' To meet the number, drop or merge whole sections, heading included.' }) : '');
        })() : '';
        const rewrite = large ? L({ ko: ' 한 문단씩 고쳐서는 잘 줄지 않으니, 본문 전체를 그 줄 수에 맞게 다시 써서 한 번에 바꾼다.',
            en: ' Editing one paragraph at a time rarely gets there: write the whole text again to that many lines and replace it in one go.' }) : '';
        if (out) return L({ ko: ` 그림을 모두 두면 글만 줄여서는 ${inPages}에 넣기 어렵다. ${inPages}에 확실히 넣으려면 사용자가 요청하지 않은 그림 ${out.pictures}개를 빼${left < text.count ? `고 글을 ${text.count}줄에서 ${left}줄로 줄여` : ''}야 한다.${sectionText}${rewrite}`,
            en: ` With every picture kept, cutting text hardly gets to ${inPages}. To be sure of it, leave out ${out.pictures} ${out.pictures === 1 ? 'picture' : 'pictures'} the user did not ask for${left < text.count ? ` and cut the text from ${text.count} lines to ${left}` : ''}.${sectionText}${rewrite}` });
        return L({ ko: ` ${inPages}에 확실히 넣으려면 ${left > 0 ? `글을 ${text.count}줄에서 ${left}줄로` : `적어도 ${share}%를`} 줄여야 한다.${sectionText}${rewrite}`,
            en: ` To be sure of ${inPages}, cut ${left > 0 ? `the text from ${text.count} lines to ${left}` : `at least ${share}%`}.${sectionText}${rewrite}` });
    };
    // The cut for one page comes first, then the cut for one page fewer.
    const saving = limit !== undefined ? overLimit({ fill, use }, limit) ? fit(limit) : ''
        : (onePageLines({ fill, use }) ? fit(1) : '') + (mayRunOver({ fill, use }) && !(target && use.fixedBreaks) ? fit(fill.length) : '')
        + (target < 1 || use.fixedBreaks || total <= target ? '' : fit(target));
    return L({ ko: ` 차지하는 높이(한 쪽이 100%): 모두 ${percent(total)}% = ${parts.join(' + ')}.`,
        en: ` Height used (one page is 100%): ${percent(total)}% in all = ${parts.join(' + ')}.` }) + saving;
}

export function describePageEstimate(estimate: PageEstimate, omitted: number, locale: Locale, limit?: number, sections?: { text: string; lines: number }[]): string {
    const L = localizer(locale), { fill } = estimate;
    const pages = fill.length;
    const lastPercent = Math.round(fill[pages - 1] * 100);
    const over = omitted === 0 && mayRunOver(estimate);
    const length = pageEstimateSentence(estimate, omitted, locale);
    const warning = over ? L({ ko: ' 마지막 쪽이 거의 차서 한두 줄이 다음 쪽으로 넘어갈 수 있다.', en: ' The last page is almost full, so a line or two may run over to another page.' }) : '';
    const details = pages > 8
        ? L({ ko: `마지막 쪽은 ${lastPercent}% 찬다.`, en: `The last page is ${lastPercent}% full.` })
        : L({ ko: `찬 정도: ${fill.map((value, i) => `${i + 1}쪽 ${Math.round(value * 100)}%`).join(', ')}.`,
            en: `Filled: ${fill.map((value, i) => `page ${i + 1} ${Math.round(value * 100)}%`).join(', ')}.` });
    const omission = omitted === 0 ? '' : L({ ko: ` 크기를 아직 모르는 그림 ${omitted}개는 뺀 값이다.`,
        en: omitted === 1 ? ' 1 picture whose size is not known yet is not counted.' : ` ${omitted} pictures whose size is not known yet are not counted.` });
    return `${length} ${details}${warning}${omission || (over || (pages > 1 && pages <= 8) ? describeHeightUse(estimate, locale, limit, sections) : '')}`;
}
