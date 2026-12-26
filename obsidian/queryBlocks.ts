import { ConversionReportCollector, type ConversionReport, type QueryResults } from '../src/conversionReport';
import { scanRenderableBlocks, type RenderableBlock } from '../src/renderableBlocks';
import { L, localizer, type Locale } from '../src/locale';

/** What is used here of the API that the Dataview plugin publishes. */
export interface DataviewApi {
    query(source: string, originFile: string): Promise<{ successful: boolean; value?: QueryResult; error?: unknown }>;
    markdownTaskList(values: unknown[]): string;
    value: { toString(value: unknown, settings?: unknown): string };
    settings?: unknown;
}

interface QueryResult { type: string; headers?: string[]; values?: unknown }
export type QueryAnswer = { markdown: string; rows: number } | { error: string };

export interface AnsweredQueries {
    markdown: string;
    /** Rows, items or tasks of each block that was replaced. */
    rows: number[];
    /** Why the other blocks keep their query text. */
    errors: string[];
}

/** Null while Dataview is absent, still indexing, or of a version without these functions. */
export function dataviewApi(plugin: unknown): DataviewApi | null {
    const { api, index } = (plugin ?? {}) as { api?: Partial<DataviewApi>; index?: { initialized?: unknown } };
    return index?.initialized === true && typeof api?.query === 'function'
        && typeof api.markdownTaskList === 'function' && !!api.value && Object.prototype.hasOwnProperty.call(api.value, 'toString') ? api as DataviewApi : null;
}

/** An API that answers no query, for a Vault whose results an agent may not carry into a file. */
const refusingApi = (api: DataviewApi): DataviewApi => ({ ...api, query: async () => ({ successful: false, error: L({
    ko: 'AI 비공개로 정한 문서의 색인 노트가 Vault에 있어, 에이전트가 내보낼 때는 질의 결과를 넣지 않는다(사용자가 직접 내보내면 들어간다)',
    en: 'the Vault has the index note of a document kept private from the AI, so an export by an agent does not include query results (an export by the user does)',
}) }) });

/**
 * Puts the present result of each Dataview query where its block stands, as the note shows it in
 * Obsidian; the block itself would only bring the text of the query into the document.
 * `answers` keeps what was asked, so that a check and its trial conversion ask once.
 */
export async function answerQueryBlocks(
    markdown: string,
    notePath: string,
    api: DataviewApi | null,
    answers = new Map<string, QueryAnswer>(),
    signal?: AbortSignal
): Promise<AnsweredQueries> {
    const result: AnsweredQueries = { markdown, rows: [], errors: [] };
    const blocks = api ? scanRenderableBlocks(markdown, { languages: ['dataview'], includeSvgFiles: false }) : [];
    const places: { block: RenderableBlock; content: string }[] = [];
    for (const block of blocks) {
        signal?.throwIfAborted();
        const answer = answers.get(block.source) ?? await ask(api as DataviewApi, block.source, notePath);
        answers.set(block.source, answer);
        if ('error' in answer) {
            result.errors.push(answer.error);
            continue;
        }
        result.rows.push(answer.rows);
        places.push({ block, content: answer.rows ? answer.markdown : L({ ko: '(결과 없음)', en: '(no results)' }) });
    }
    signal?.throwIfAborted();
    for (const { block, content } of places.reverse()) {
        result.markdown = result.markdown.slice(0, block.start) + inPlaceOf(block, content) + result.markdown.slice(block.end);
    }
    return result;
}

/** No result gets through while `refused` holds, also when the user makes a document private during the queries. */
export async function answerAllowedQueryBlocks(
    markdown: string,
    notePath: string,
    api: DataviewApi | null,
    refused: () => boolean,
    answers = new Map<string, QueryAnswer>(),
    signal?: AbortSignal
): Promise<AnsweredQueries> {
    if (!api) return answerQueryBlocks(markdown, notePath, api);
    if (!refused()) {
        const answered = await answerQueryBlocks(markdown, notePath, api, answers, signal);
        if (!refused()) return answered;
    }
    answers.clear();
    return answerQueryBlocks(markdown, notePath, refusingApi(api), answers, signal);
}

export function queryReport({ rows, errors }: AnsweredQueries): ConversionReport {
    const report = new ConversionReportCollector();
    for (const error of errors) report.add('query_failed', L({ ko: 'Dataview 질의를 결과로 바꾸지 못함', en: 'A Dataview query was not replaced by its result' }), error);
    report.merge({ warnings: [], queryResults: { blocks: rows.length, rows: rows.reduce((sum, count) => sum + count, 0) } });
    return report.toJSON();
}

/** For the check and for the approval: the text of the note alone does not tell what these places will hold. */
export function queryResultLines(results: QueryResults | undefined, locale: Locale): string[] {
    if (!results) return [];
    const { blocks, rows } = results;
    const L = localizer(locale);
    return [L({
        ko: `Dataview 질의 ${blocks}개는 지금 조회한 결과(모두 ${rows}행)로 바꿔 넣는다. 만든 파일은 저절로 갱신되지 않는다.`,
        en: `Dataview queries replaced by their present result: ${blocks} (${rows} rows in total). The created file does not update itself.`,
    })];
}

async function ask(api: DataviewApi, source: string, notePath: string): Promise<QueryAnswer> {
    try {
        const { successful, value, error } = await api.query(source, notePath);
        if (!successful || !value) return { error: oneLine(error) };
        const rows = Array.isArray(value.values) ? value.values as unknown[] : [];
        switch (value.type) {
            case 'table': return { rows: rows.length, markdown: withoutComments(table(api, value.headers ?? [], rows as unknown[][])) };
            case 'list': return { rows: rows.length, markdown: withoutComments(list(api, rows)) };
            case 'task': return { rows: countTasks(rows), markdown: withoutComments(tasks(api, rows)) };
            default: return { error: L({ ko: `${value.type} 결과는 글로 적을 수 없다`, en: `A ${value.type} result cannot be written as text` }) };
        }
    } catch (error) {
        return { error: oneLine(error instanceof Error ? error.message : error) };
    }
}

/** In a note, `%%` hides everything up to the next one. */
const withoutComments = (markdown: string): string => markdown.replace(/%(?=%)/g, '%\\');

/** A line break in a value would end its row or its item. */
const text = (api: DataviewApi, value: unknown): string => api.value.toString(value, api.settings).trim().replace(/\s*\r?\n\s*/g, '<br>');

function table(api: DataviewApi, headers: string[], rows: unknown[][]): string {
    // Dataview writes a list in a cell as HTML. A bar ends the cell unless an odd number of backslashes stands before it.
    const cell = (value: unknown): string => Array.isArray(value)
        ? value.map(cell).filter(Boolean).join('<br>')
        : text(api, value).replace(/(\\*)\|/g, '$1$1\\|');
    return [headers, headers.map(() => '---'), ...rows].map((row) => `| ${row.map(cell).join(' | ')} |`).join('\n');
}

const LIST_PAIR = 'dataview:list-pair';
interface ListPair { $widget: string; key: unknown; value: unknown }
const isListPair = (value: unknown): value is ListPair => (value as ListPair | null)?.$widget === LIST_PAIR;

/** The values that Dataview shows as a list of their own: the items of a list and the fields of an object. */
function nestedValues(value: unknown): unknown[] | null {
    if (Array.isArray(value)) return value as unknown[];
    return value && Object.getPrototypeOf(value) === Object.prototype
        ? Object.entries(value).map(([key, field]): ListPair => ({ $widget: LIST_PAIR, key, value: field })) : null;
}

/** As Dataview's own text, but a value of several lines stays in its item. */
function list(api: DataviewApi, values: unknown[]): string {
    return values.map((item) => {
        const [label, value] = isListPair(item) ? [`${text(api, item.key)}:`, item.value] : ['', item];
        const nested = nestedValues(value);
        return `- ${[label, nested ? list(api, nested) : text(api, value)].filter(Boolean).join(nested ? '\n' : ' ')}`.replace(/\n/g, '\n  ');
    }).join('\n');
}

interface Group { key: unknown; rows: unknown[] }
const isGroup = (value: unknown): value is Group => !!value && typeof value === 'object'
    && 'key' in value && 'rows' in value && Array.isArray(value.rows);

/** Dataview's own text puts grouped tasks under level-one headings and indents them into a code block. */
function tasks(api: DataviewApi, values: unknown[]): string {
    if (!values.some(isGroup)) return api.markdownTaskList(values);
    return values.filter(isGroup)
        .map(({ key, rows }) => `**${text(api, key)}**\n\n${tasks(api, rows).trimEnd()}`)
        .join('\n\n');
}

function countTasks(values: unknown[]): number {
    return values.reduce<number>((sum, value) => sum + (isGroup(value) ? countTasks(value.rows) : 1), 0);
}

/** The lines keep the quote or list the block stands in; blank lines keep them apart from its neighbours. */
function inPlaceOf(block: RenderableBlock, content: string): string {
    const first = block.context.kind === 'indented' ? block.context.linePrefix : '';
    const next = first.replace(/[-+*]|\d+[.)]/, (marker) => ' '.repeat(marker.length));
    const lines = content.trim().split(/\r?\n/);
    const placed = first === next ? ['', ...lines].map((line) => first + line)
        : lines.map((line, index) => (index ? next : first) + line);
    return `${[...placed, next].map((line) => line.trimEnd()).join('\n')}\n`;
}

const oneLine = (value: unknown): string => (typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim().slice(0, 200);
