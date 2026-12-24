import { loadTemplateZip } from '../src/hwpx/packaging';
import fs from 'node:fs';
import { localizer, type Locale } from '../src/locale';
import { estimatePages, type HeightUse } from '../src/pageEstimate';

export interface PageEstimate { fill: number[]; use: HeightUse }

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
        return { fill: all.flatMap(estimate => estimate.fill), use: { pictures: total('pictures'), tables: total('tables'), text: total('text'), blank: total('blank'),
            fixedBreaks: all.length > 1 || all[0].use.fixedBreaks } };
    } catch {
        return null;
    }
}

// Hangul can break lines a little differently, so the estimate may be a line or two off (one line of 15 pt is about 3% of a page).
const NEARLY_FULL = 0.95;
export const SAFE_FILL = 0.94;
// Fewer lines than this beside the pictures and tables is no page a user would ask for.
const MIN_PAGE_LINES = 6;

/** The last page is so full that a line or two may land on another page. */
export const mayRunOver = ({ fill }: PageEstimate): boolean => fill.length <= 8 && fill[fill.length - 1] >= NEARLY_FULL;

/** How much has to go to be sure of that many pages: in percent of a page, and as the lines of text left if only text is cut. */
function cutAmount({ fill, use }: PageEstimate, pages: number): { left: number; share: number } {
    const total = use.pictures.height + use.tables.height + use.text.height + use.blank.height;
    const cut = pages === fill.length ? fill[fill.length - 1] - SAFE_FILL : total - pages + 1 - SAFE_FILL;
    return { left: use.text.count - Math.ceil(cut * use.text.count / use.text.height), share: Math.ceil(cut * 100 - 1e-6) };
}

/** The lines of text left if a note of three or four pages is cut to one, or 0 when text alone cannot do it. */
function onePageLines(estimate: PageEstimate): number {
    const { fill, use } = estimate, left = fill.length > 2 && fill.length <= 4 && !use.fixedBreaks ? cutAmount(estimate, 1).left : 0;
    return left >= MIN_PAGE_LINES ? left : 0;
}

/** The first sentence about the length, also part of a save report. */
export function pageEstimateSentence(estimate: PageEstimate, omitted: number, locale: Locale): string {
    const L = localizer(locale), pages = estimate.fill.length;
    const over = omitted === 0 && mayRunOver(estimate);
    return L({ ko: `예상 분량: ${over ? `${pages}~${pages + 1}` : pages}쪽(추정).`,
        en: `Estimated length: ${over ? `${pages} to ${pages + 1}` : pages} ${pages === 1 && !over ? 'page' : 'pages'} (estimate).` });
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

/** Why such a note is not saved yet. At most 300 characters: the host cuts the rest. */
export function pagesOverText(estimate: PageEstimate, locale: Locale, limit?: number): string {
    const L = localizer(locale), { fill, use } = estimate, pages = fill.length, target = limit ?? Math.max(1, pages - 1);
    const { left, share } = cutAmount(estimate, target);
    const filled = pages > 4 ? '' : fill.map((value, i) => L({ ko: `${i + 1}쪽 ${Math.round(value * 100)}%`, en: `page ${i + 1} ${Math.round(value * 100)}%` })).join(', ');
    const one = limit === undefined ? onePageLines(estimate) : 0;
    const cut = one ? L({ ko: `글을 ${use.text.count}줄에서 ${one}줄로(${target}쪽이면 ${share > 0 ? `${left}줄로` : `${use.text.count}줄보다 적게`})`,
        en: `the text from ${use.text.count} lines to ${one} (${target} pages: ${share > 0 ? left : `below ${use.text.count}`})` })
        : share <= 0 ? L({ ko: '글을 더', en: 'the note further' })
        : left > 0 ? L({ ko: `글을 ${use.text.count}줄에서 ${left}줄로`, en: `the text from ${use.text.count} lines to ${left}` })
            : L({ ko: `적어도 ${share}%를`, en: `at least ${share}% of a page` });
    // Trimming words rarely saves a line.
    const whole = share > 0 && left > 0 && use.text.count - left > 2 ? L({ ko: ' 문구를 다듬는 것으로는 모자라니 절이나 항목을 통째로 빼세요.', en: one ? '' : ' Drop a whole section or item.' }) : '';
    // The pause is not a refusal, and says so.
    const goOn = L({ ko: ' 사용자에게 묻지 말고 지금 이어서 하세요.', en: ' Do not ask the user.' });
    if (limit !== undefined) {
        const inPages = filled ? L({ ko: `(${filled})`, en: ` (${filled})` }) : '';
        const over = pages === limit ? L({ ko: `노트의 마지막 쪽이 거의 차서 max_pages ${limit}쪽을 넘을 수 있습니다`, en: `the last page of the note is almost full and may run over max_pages ${limit}` })
            : L({ ko: `노트가 ${pages}쪽(추정)이라 max_pages ${limit}쪽을 넘습니다`, en: `the note has ${pages} pages (estimate), more than max_pages ${limit}` });
        return L({ ko: `아직 저장하지 않았습니다. ${over}${inPages}. ${cut} 줄이고 export_note를 다시 부르세요.${whole}${goOn} 더 줄일 수 없으면 같은 호출을 그대로 다시 보내세요. 그러면 저장합니다.`,
            en: `Not saved yet: ${over}${inPages}. Cut ${cut} and call export_note again.${whole}${goOn} If it cannot be cut further, repeat the same call to save.` });
    }
    return pages === 1
        ? L({ ko: `아직 저장하지 않았습니다. 고친 노트가 여전히 1~2쪽(추정)입니다(${filled}). 사용자가 1쪽을 정했으면 ${cut} 줄이고 export_note를 다시 부르세요.${whole}${goOn} 2쪽으로 넘어가도 되면 같은 호출을 그대로 다시 보내세요. 그러면 저장합니다.`,
            en: `Not saved yet: the revised note still has 1 to 2 pages (estimate; ${filled}). If the user asked for 1 page, cut ${cut} and call export_note again.${whole}${goOn} If a second page is fine, repeat the same call to save.` })
        : L({ ko: `아직 저장하지 않았습니다. 고친 노트가 여전히 ${pages}쪽(추정)입니다(${filled}). 사용자가 ${one ? 1 : target}쪽을 정했으면 ${cut} 줄이고 export_note를 다시 부르세요.${whole}${goOn} ${pages}쪽이어도 되면 같은 호출을 그대로 다시 보내세요. 그러면 저장합니다.`,
            en: `Not saved yet: the revised note still has ${pages} pages (estimate; ${filled}). If the user asked for ${one ? 1 : target} page${one || target === 1 ? '' : 's'}, cut ${cut} and call export_note again.${whole}${goOn} If ${pages} pages are fine, repeat the same call to save.` });
}

/** What fills the pages and how much has to go to save one: without it a model cuts blindly and checks again and again. */
function describeHeightUse({ fill, use }: PageEstimate, locale: Locale, limit?: number): string {
    const L = localizer(locale), percent = (value: number) => Math.round(value * 100), target = fill.length - 1;
    const { pictures, tables, text, blank } = use, total = pictures.height + tables.height + text.height + blank.height;
    const parts = [
        ...(pictures.count ? [L({ ko: `그림 ${pictures.count}개 ${percent(pictures.height)}%`, en: `${pictures.count} ${pictures.count === 1 ? 'picture' : 'pictures'} ${percent(pictures.height)}%` })] : []),
        ...(tables.count ? [L({ ko: `표 ${tables.count}개 ${percent(tables.height)}%`, en: `${tables.count} ${tables.count === 1 ? 'table' : 'tables'} ${percent(tables.height)}%` })] : []),
        ...(text.count ? [L({ ko: `글 ${text.count}줄 ${percent(text.height)}%`, en: `${text.count} ${text.count === 1 ? 'line' : 'lines'} of text ${percent(text.height)}%` })] : []),
        ...(percent(blank.height) ? [L({ ko: `빈 줄 ${percent(blank.height)}%`, en: `empty lines ${percent(blank.height)}%` })] : []),
    ];
    // Both line counts are given: an amount to cut alone is harder to aim for.
    let told = false;
    const fit = (pages: number) => {
        const { left, share } = cutAmount({ fill, use }, pages);
        // Only for a large cut; for a small one the advice makes no difference.
        const large = !told && left > 0 && left <= text.count * 0.65;
        told ||= large;
        const rewrite = large ? L({ ko: ' 한 문단씩 고쳐서는 잘 줄지 않으니, 본문 전체를 그 줄 수에 맞게 다시 써서 한 번에 바꾼다.',
            en: ' Editing one paragraph at a time rarely gets there: write the whole text again to that many lines and replace it in one go.' }) : '';
        return L({ ko: ` ${pages}쪽에 확실히 넣으려면 ${left > 0 ? `글을 ${text.count}줄에서 ${left}줄로` : `적어도 ${share}%를`} 줄여야 한다.${rewrite}`,
            en: ` To be sure of ${pages} ${pages === 1 ? 'page' : 'pages'}, cut ${left > 0 ? `the text from ${text.count} lines to ${left}` : `at least ${share}%`}.${rewrite}` });
    };
    // The cut for one page comes first, then the cut for one page fewer.
    const saving = limit !== undefined ? overLimit({ fill, use }, limit) ? fit(limit) : ''
        : (onePageLines({ fill, use }) ? fit(1) : '') + (mayRunOver({ fill, use }) && !(target && use.fixedBreaks) ? fit(fill.length) : '')
        + (target < 1 || use.fixedBreaks || total <= target ? '' : fit(target));
    return L({ ko: ` 차지하는 높이(한 쪽이 100%): 모두 ${percent(total)}% = ${parts.join(' + ')}.`,
        en: ` Height used (one page is 100%): ${percent(total)}% in all = ${parts.join(' + ')}.` }) + saving;
}

export function describePageEstimate(estimate: PageEstimate, omitted: number, locale: Locale, limit?: number): string {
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
    return `${length} ${details}${warning}${omission || (over || (pages > 1 && pages <= 8) ? describeHeightUse(estimate, locale, limit) : '')}`;
}
