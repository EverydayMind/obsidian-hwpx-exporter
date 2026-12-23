import { loadTemplateZip } from '../src/hwpx/packaging';
import fs from 'node:fs';
import { localizer, type Locale } from '../src/locale';
import { estimatePages, type HeightUse } from '../src/pageEstimate';

export interface PageEstimate { fill: number[]; use: HeightUse }

/** Fill of every page. Each section of the document starts on a new page. */
export async function readPageEstimate(output: string): Promise<PageEstimate | null> {
    try {
        const zip = await loadTemplateZip(fs.readFileSync(output));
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

/** The last page is so full that a line or two may land on another page. */
export const mayRunOver = ({ fill }: PageEstimate): boolean => fill.length <= 8 && fill[fill.length - 1] >= NEARLY_FULL;

/** What fills the pages and how much has to go to save one: without it a model cuts blindly and checks again and again. */
function describeHeightUse({ fill, use }: PageEstimate, locale: Locale): string {
    const L = localizer(locale), percent = (value: number) => Math.round(value * 100), target = fill.length - 1;
    const { pictures, tables, text, blank } = use, total = pictures.height + tables.height + text.height + blank.height;
    const parts = [
        ...(pictures.count ? [L({ ko: `그림 ${pictures.count}개 ${percent(pictures.height)}%`, en: `${pictures.count} ${pictures.count === 1 ? 'picture' : 'pictures'} ${percent(pictures.height)}%` })] : []),
        ...(tables.count ? [L({ ko: `표 ${tables.count}개 ${percent(tables.height)}%`, en: `${tables.count} ${tables.count === 1 ? 'table' : 'tables'} ${percent(tables.height)}%` })] : []),
        ...(text.count ? [L({ ko: `글 ${text.count}줄 ${percent(text.height)}%`, en: `${text.count} ${text.count === 1 ? 'line' : 'lines'} of text ${percent(text.height)}%` })] : []),
        ...(percent(blank.height) ? [L({ ko: `빈 줄 ${percent(blank.height)}%`, en: `empty lines ${percent(blank.height)}%` })] : []),
    ];
    // Both line counts are given: an amount to cut alone is harder to aim for.
    const fit = (pages: number, cut: number) => {
        const left = text.count - Math.ceil(cut * text.count / text.height), share = Math.ceil(cut * 100 - 1e-6);
        // Only for a large cut; for a small one the advice makes no difference.
        const rewrite = left > 0 && left <= text.count * 0.65 ? L({ ko: ' 한 문단씩 고쳐서는 잘 줄지 않으니, 본문 전체를 그 줄 수에 맞게 다시 써서 한 번에 바꾼다.',
            en: ' Editing one paragraph at a time rarely gets there: write the whole text again to that many lines and replace it in one go.' }) : '';
        return L({ ko: ` ${pages}쪽에 확실히 넣으려면 ${left > 0 ? `글을 ${text.count}줄에서 ${left}줄로` : `적어도 ${share}%를`} 줄여야 한다.${rewrite}`,
            en: ` To be sure of ${pages} ${pages === 1 ? 'page' : 'pages'}, cut ${left > 0 ? `the text from ${text.count} lines to ${left}` : `at least ${share}%`}.${rewrite}` });
    };
    const spare = 1 - SAFE_FILL;
    const saving = (mayRunOver({ fill, use }) && !(target && use.fixedBreaks) ? fit(fill.length, fill[target] - SAFE_FILL) : '')
        + (target < 1 || use.fixedBreaks || total <= target ? '' : fit(target, total - target + spare));
    return L({ ko: ` 차지하는 높이(한 쪽이 100%): 모두 ${percent(total)}% = ${parts.join(' + ')}.`,
        en: ` Height used (one page is 100%): ${percent(total)}% in all = ${parts.join(' + ')}.` }) + saving;
}

export function describePageEstimate(estimate: PageEstimate, omitted: number, locale: Locale): string {
    const L = localizer(locale), { fill } = estimate;
    const pages = fill.length;
    const lastPercent = Math.round(fill[pages - 1] * 100);
    const over = omitted === 0 && mayRunOver(estimate);
    const length = L({ ko: `예상 분량: ${over ? `${pages}~${pages + 1}` : pages}쪽(추정).`,
        en: `Estimated length: ${over ? `${pages} to ${pages + 1}` : pages} ${pages === 1 && !over ? 'page' : 'pages'} (estimate).` });
    const warning = over ? L({ ko: ' 마지막 쪽이 거의 차서 한두 줄이 다음 쪽으로 넘어갈 수 있다.', en: ' The last page is almost full, so a line or two may run over to another page.' }) : '';
    const details = pages > 8
        ? L({ ko: `마지막 쪽은 ${lastPercent}% 찬다.`, en: `The last page is ${lastPercent}% full.` })
        : L({ ko: `찬 정도: ${fill.map((value, i) => `${i + 1}쪽 ${Math.round(value * 100)}%`).join(', ')}.`,
            en: `Filled: ${fill.map((value, i) => `page ${i + 1} ${Math.round(value * 100)}%`).join(', ')}.` });
    const omission = omitted === 0 ? '' : L({ ko: ` 크기를 아직 모르는 그림 ${omitted}개는 뺀 값이다.`,
        en: omitted === 1 ? ' 1 picture whose size is not known yet is not counted.' : ` ${omitted} pictures whose size is not known yet are not counted.` });
    return `${length} ${details}${warning}${omission || (over || (pages > 1 && pages <= 8) ? describeHeightUse(estimate, locale) : '')}`;
}
