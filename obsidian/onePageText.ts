import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConversionConfig } from '../src/config';
import { convertString } from '../src/converterApi';
import type { Locale } from '../src/locale';
import { readPageEstimate, SAFE_FILL } from './estimatedPages';

/** Amount of body text that fits on one page of a template: characters in Korean, words in English. 0 = does not fit. */
export interface OnePageText { text: number; withPicture: number }

// Three lengths, so that the place where one of them happens to wrap does not decide the result.
const SAMPLE = {
    ko: { title: '공원 이용 현황', heading: '현황', unit: 50, least: 100, count: (text: string) => text.length, sentences: [
        '공원 이용객은 주말 오후에 가장 많다.',
        '산책로 북쪽 구간은 그늘이 적어 여름철 이용이 줄어드는 것으로 나타났다.',
        '안내판 교체 작업은 두 차례로 나누어 진행하며 첫 번째 작업은 봄에, 두 번째 작업은 가을에 마친다.',
    ] },
    en: { title: 'River park report', heading: 'Status', unit: 10, least: 30, count: (text: string) => text.split(' ').length, sentences: [
        'Most visitors come on weekend afternoons.',
        'The northern part of the trail has little shade, so fewer people walk there in summer.',
        'New signs will be installed in two stages, and the first stage ends in spring while the second one ends in the following autumn.',
    ] },
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

/** Measured with trial conversions, because templates differ from no room at all to a thousand characters. An estimate: how the lines of the real text wrap moves it by a tenth or two. */
export async function measureOnePageText(templateBytes: Uint8Array, locale: Locale): Promise<OnePageText | null> {
    const { title, heading, unit, least, count, sentences } = SAMPLE[locale];
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hwpx-one-page-'));
    try {
        const template = path.join(root, 'template.hwpx'), output = path.join(root, 'output.hwpx');
        fs.writeFileSync(template, templateBytes);
        /** Where a report ends, in pages: a title, three headings and the sample sentences, each written `times` times. */
        const end = async (times: number, picture: boolean): Promise<number> => {
            const sections = sentences.map((text) => `## ${heading}\n\n${`- ${text}\n`.repeat(times)}`);
            await convertString(`# ${title}\n\n${picture ? '![Picture](picture.png)\n\n' : ''}${sections.join('\n')}`, output, {
                referenceDoc: template, config: new ConversionConfig(),
                imageAssetResolver: () => ({ bytes: PNG, ext: 'png', displayWidthPx: 760, displayHeightPx: 420 }) });
            const estimate = await readPageEstimate(output);
            return estimate ? estimate.fill.length - 1 + estimate.fill[estimate.fill.length - 1] : NaN;
        };
        const once = sentences.reduce((sum, text) => sum + count(text), 0);
        const short = await end(1, false);
        // A cover or a fixed back page: the end of the document says nothing about the page with the text.
        if (short > 1) return { text: 0, withPicture: 0 };
        const perUnit = (await end(4, false) - short) / (3 * once), pictured = await end(1, true);
        if (!(perUnit > 0) || !Number.isFinite(pictured)) return null;
        const room = (used: number): number => {
            const amount = Math.floor((once + (SAFE_FILL - used) / perUnit) / unit) * unit;
            return used > 1 || amount < least ? 0 : amount; // A sentence or two is no report.
        };
        return { text: room(short), withPicture: room(pictured) };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}
