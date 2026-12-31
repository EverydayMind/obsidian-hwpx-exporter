import { getLocale, localizer, type Locale } from '../src/locale';
import type { OnePageText } from './onePageText';
import type { AssetsDescriptor, ReadAssetResult } from '../contracts/agentinterop/host-capabilities-v1/protocol';
import { describeAgentAssets, readAgentAsset } from './agentSkills';
import { inspectDecompositionTemplate } from './decompositionInspection';
import { RetiredRecordError } from '../src/template-derive/decompositionRecord';
import { DialectError } from '../src/template-derive/templateMetadata';
import { DERIVE_TOOL_DEFINITIONS, markerCatalog, DeriveProviderError, userPath, resolveDerivation, prepareDerivation, derivationReport, dependenciesCurrent, mergeDependencies, type InputDependency } from './deriveProvider';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { parseMarkdownStringWithFrontmatter } from '../src/frontmatterParser';
import { MarkoToPandocAdapter } from '../src/markoAdapter';
import { getPlainText } from '../src/hwpx/inlineText';
import type { PandocInline } from '../src/types';
import { rewriteObsidianImageEmbeds } from '../src/obsidianImageEmbeds';
import { stripObsidianComments } from '../src/obsidianComments';
import { blankRenderableBlocks, scanRenderableBlocks } from '../src/renderableBlocks';
import { ConversionReportCollector, type ConversionReport } from '../src/conversionReport';
import type { TemplateInspection } from '../src/templateInspector';
import { hasUnboundThirdPartyCapture } from './agentCaptureGuard';
import { chartBlockLocation, chartBlocksSaving, MAX_CHART_BLOCKS, trialPictures, type InspectedChartBlock, type TrialPictures } from './chartBlocks';
import { sourceChartTitle } from './chartTitles';
import { queryReport, queryResultLines, type AnsweredQueries, type QueryAnswer } from './queryBlocks';
import { MOST_CUTS, MOST_PAGES, textSections, describePageEstimate, mayRunOver, overLimit, overLimitSentence, pageEstimateSentence, pagesOverText, readPageEstimate, shortenedButOver, type PageEstimate } from './estimatedPages';
import { captureReport } from './captureReport';
import { preflightIdentity } from './preflightIdentity';
import { inspectionFailureReason } from './preflightTemplate';
import { safeSelectionSummary, type SelectionSummary } from '../src/selectionObservation';
import { isRecordedObservedBlockIndex } from '../src/observedBlockIndex';
import { observedBlockPage } from './observedBlockPage';
import { copyOutputAnchorEvidence, type SavedOutputAnchorEvidence } from './outputAnchorEvidence';
import type { ObservedBlockIndex } from '../src/observedBlockIndex';
import { deriveBundleBytes, deriveBundleInputSchema, previewDerivedExport, readBoundBytes, validatedBundle, validateBundleDialect } from './derivedExport';
import { conversionFingerprint } from '../src/conversionFingerprint';
import { loadNoteTemplate, resolveNoteTemplate, trialTemplate, templateOverrideWarnings } from './templateLoader';
import { sameVersion, shortHash } from './inputHash';
import { resolveDecompositionSave, prepareDecompositionSave, assertDecompositionPathsFree, executeDecompositionSave, type PreparedDecompositionFile } from './decompositionSave';
import { inspectDeriveStructure } from '../src/template-derive/structure';
import { OwnOutputs } from './ownOutput';

/**
 * Agent facade (agentinterop v1). An agent host discovers this object on the
 * plugin instance under AGENT_CAPABILITY_PROVIDER and calls describe()/callTool().
 * It knows nothing about any particular host. get_export_options and check_export
 * only report. export_note creates a new .hwpx in the Vault, so it is a commit-effect
 * tool: the host fixes the target (resolveTarget), lets this provider prepare the exact
 * bytes in memory (commit.prepare), asks a person, checkpoints, and only then lets it
 * write (commit.execute). It never writes under a hidden folder (.obsidian, .trash, ...)
 * and never replaces an existing file, with one exception that no tool argument can ask
 * for: the host may name an export this plugin wrote for the same conversation, and it is
 * replaced as long as it still holds the bytes that were written (CommitContext.replaceOutput).
 */
export const AGENT_CAPABILITY_PROVIDER = Symbol.for('dev.agentinterop.capability-provider');
export const PROVIDERS_CHANGED_EVENT = 'agentinterop:providers-changed';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

export interface AgentToolResult {
    content: Array<{ type: 'text'; text: string }>;
    structuredContent?: JsonObject;
    isError?: boolean;
    _meta?: JsonObject;
}

export interface AgentCapabilityProvider {
    readonly protocol: 'agentinterop';
    readonly protocolVersion: 1;
    describe(): Promise<JsonObject>;
    /** Host-only (host-capabilities-v1); never part of describe(). */
    describeAssets(): AssetsDescriptor;
    readAsset(request: unknown): ReadAssetResult;
    callTool(name: string, args: JsonObject, ctx?: { signal?: AbortSignal }): Promise<AgentToolResult>;
    /** Fixes the file a commit tool would write, without changing anything. */
    resolveTarget(name: string, args: JsonObject, ctx?: CommitContext): Promise<ExportTarget>;
    readonly commit: {
        prepare(request: { tool: string; args: JsonObject; target: unknown; captureOutputAnchors?: boolean }, ctx?: CommitContext): Promise<CommitPreparation>;
        execute(ticket: CommitTicket, ctx?: CommitContext): Promise<CommitReceipt>;
        status(preparationId: string, ctx?: CommitContext): Promise<CommitReceipt | { state: 'unknown_preparation' }>;
        outputAnchors?(request: { preparationId: string; preparationDigest: string; archiveSha256: string; offset?: number; limit?: number }, ctx?: CommitContext): Promise<JsonObject>;
    };
    dispose(): void;
}

// agentinterop v1 commit effect (the host's commitProtocol.ts is the reference).
export interface Caller { pluginId?: string; conversationId?: string; runId?: string; turnId?: string }
export interface CommitContext {
    caller?: Caller;
    signal?: AbortSignal;
    /** Set by the host itself, never from tool arguments: the file at the destination is this earlier export and may be replaced. */
    replaceOutput?: { sha256: string };
}
type TemplateIdentity = { path: string; sha256: string };
export interface NewFileTarget { kind: 'new'; destination: string; template: TemplateIdentity }
/** An earlier export that still holds the bytes that were written; they are its identity. */
interface OwnFileTarget {
    kind: 'existing';
    document: { path: string; sessionId: string; incarnation: string; documentEpoch: string };
    revision: number;
}
export type ExportTarget = NewFileTarget | OwnFileTarget;
type FileEntry = {
    kind: 'file'; path: string; op: 'create' | 'modify'; role: 'primary' | 'derived';
    sha256Before: string | null; sha256Expected: string; sizeBytes: number;
};
type FolderEntry = { kind: 'folder'; path: string; op: 'create'; role: 'folder'; existedBefore: false };
type WriteEntry = FileEntry | FolderEntry;
export interface CommitPreparation {
    preparationId: string;
    mode: 'create' | 'overwrite';
    /** Of a new file only. The protocol has no place for it beside a source; every preparation names it in saveOptions.inputDependencies. */
    template?: TemplateIdentity;
    source?: OwnFileTarget['document'] & { revision: number; baseHash: string };
    destination: string;
    format: string;
    saveOptions: JsonObject;
    writeSet: WriteEntry[];
    preparationDigest: string;
    providerInternalWrites: string[];
    report: JsonObject;
    expiresAt: string;
}
export interface CommitTicket {
    ticketId: string;
    preparationId: string;
    preparationDigest: string;
    caller?: Caller;
    destination: string;
    writeSet: WriteEntry[];
    expiresAt: string;
}
export interface CommitReceipt {
    preparationId: string;
    ticketId: string;
    preparationDigest: string;
    state: 'written' | 'not_written' | 'partial' | 'unknown';
    entries: Array<{ path: string; kind: 'file' | 'folder'; state: 'written' | 'unchanged' | 'not_written' | 'unknown'; sha256After?: string }>;
    warnings: string[];
    error?: { code: string; message: string };
}

export interface ExportOptionsSnapshot {
    templateFolderPath: string;
    outputMode: 'same_as_source' | 'fixed_folder';
    fixedOutputFolder: string;
    namingPattern: string;
    appendSequenceOnConflict: boolean;
    pageBreakBeforeH1: boolean;
    captureRenderedBlocks: boolean;
    captureMermaid: boolean;
    captureSvgFiles: boolean;
    captureThirdPartyRenderers: boolean;
    thirdPartyLanguages: string[];
}

/** What the provider needs from the plugin. Kept free of Obsidian types so it runs in tests. */
export interface ExportProviderHost {
    id: string;
    name: string;
    version: string;
    options(): ExportOptionsSnapshot;
    /** Vault paths of the .hwpx templates offered during export; the default template comes first. */
    templates(): string[];
    /** The default template chosen in the settings; empty when none is chosen. */
    defaultTemplate?(): string;
    /** The Markdown note at this Vault path, or null when there is none. */
    readNote(notePath: string): Promise<{ markdown: string; sha256?: string; sizeBytes?: number } | null>;
    resolveTemplateLink?(link: string, notePath: string): string | null;
    assertTemplatePath?(vaultPath: string): void;
    hasPathCollision?(vaultPath: string): boolean | Promise<boolean>;
    /** Where exporting this note would write, by the current settings. */
    outputPath(notePath: string): string;
    /** Whether an image link of the note resolves to an embeddable Vault file. */
    resolvesImage(source: string, notePath: string): boolean;
    /** Runs the converter with the export settings, without rendered-block capture, writing to an absolute path. */
    convert(markdown: string, notePath: string, templatePath: string, outputAbsolutePath: string, signal?: AbortSignal, noteIdentity?: { sha256: string; sizeBytes: number }, captureBlockIndex?: boolean, pictures?: TrialPictures): Promise<ConversionReport | { report: ConversionReport; templateSha256: string; inspection?: TemplateInspection; inspectionError?: string; artifactId?: string | null; configDigest?: string; inputDependencies?: InputDependency[] | null; templateAndImageDependencies?: InputDependency[]; selectionSummary?: SelectionSummary; blockIndex?: unknown } | void>;
    /** Markers the template defines or mistypes (src/templateInspector.ts). */
    inspectTemplate?(templatePath: string): Promise<TemplateInspection>;
    /** Frontmatter field names ({{META:...}}) found in the template's body section. */
    templateFields?(templatePath: string): Promise<string[]>;
    /** Text that fits on one page of the template, measured by trial conversions. */
    onePageText?(templatePath: string): Promise<OnePageText | null>;
    /** What a note looks like in the template, one line per part (templateGuide.ts). */
    templateGuide?(templatePath: string): Promise<string[] | null>;
    /** Whether a file or folder already exists at this Vault path. */
    exists(vaultPath: string): boolean;
    /** Exports a markdown note to a real .hwpx file in the Vault and returns its relative path. */
    /** sha256 (hex) of the template file: binds the approved template to the one converted. */
    templateHash(templatePath: string): Promise<string>;
    /** The full export (render capture + conversion) into memory. Writes no Vault file. */
    render(notePath: string, templatePath: string, signal?: AbortSignal, captureOutputAnchors?: boolean, captureBlockIndex?: boolean): Promise<{ bytes: Uint8Array; report: ConversionReport; inputDependencies?: InputDependency[]; providerInternalWrites?: string[]; outputAnchors?: unknown; blockIndex?: ObservedBlockIndex }>;
    /** Full conversion using a transient, already validated template; never creates a Vault file. */
    renderDerived?(notePath: string, samplePath: string, templateBytes: Uint8Array, signal?: AbortSignal, captureOutputAnchors?: boolean): Promise<{ bytes: Uint8Array; report: ConversionReport; inputDependencies: InputDependency[]; providerInternalWrites: string[]; outputAnchors?: unknown; blockIndex: ObservedBlockIndex }>;
    /** Ancestor folders of a Vault path that do not exist yet, outermost first. */
    missingFolders(vaultPath: string): string[];
    /** Creates the folders, then the new file. Fails rather than overwriting. */
    writeNew(vaultPath: string, bytes: Uint8Array, folders: string[]): Promise<void>;
    /** Replaces the bytes of an existing file. Called only for an earlier export that was read again just before. */
    replaceFile?(vaultPath: string, bytes: Uint8Array): Promise<void>;
    /** Current bytes of a Vault file, or null when there is none. */
    readBytes(vaultPath: string): Promise<Uint8Array | null>;
    /** Optional bounded read, required for saved-anchor queries. */
    readBytesBounded?(vaultPath: string, maxBytes: number): Promise<Uint8Array | null>;
    /** Whether the data-only chart renderer is currently available. */
    staticChartAvailable?(): boolean;
    chartBlocks?(markdown: string): InspectedChartBlock[] | null;
    /** Dataview results in place of their queries; the same `answers` are not asked again. */
    answerQueries?(markdown: string, notePath: string, answers: Map<string, QueryAnswer>, signal?: AbortSignal): Promise<AnsweredQueries>;
}

class ToolError extends Error {
    constructor(readonly code: string, message: string, readonly retryable = false) {
        super(message);
    }
}

/** The template a caller asks about: one of the list, or any template of the Vault that a note's `hwpx-template` may name, by its path or as a link. */
async function askedTemplate(host: ExportProviderHost, asked: unknown, signal?: AbortSignal): Promise<string> {
    const name = typeof asked === 'string' ? asked.trim().replace(/^\[\[(.+)\]\]$/, '$1') : asked;
    let vaultPath = '';
    const same = (path: string) => typeof name === 'string' && (path === name || (!name.includes('/') && path.split('/').pop()!.normalize('NFC').toLowerCase() === name.normalize('NFC').toLowerCase()));
    if (typeof name === 'string' && /\.hwpx$/i.test(name) && !host.templates().some(same)) try { vaultPath = userPath(name); } catch { /* answered below with the list */ }
    if (vaultPath && !host.exists(vaultPath)) vaultPath = host.resolveTemplateLink?.(vaultPath, '') ?? '';
    if (/\.hwpx$/i.test(vaultPath)) { host.assertTemplatePath?.(vaultPath); return vaultPath; }
    return (await resolveNoteTemplate(host, '', name, signal)).path;
}

/** The structure of the template in use, for the writer of a new note; empty when it cannot be read. */
async function templateGuideLines(host: ExportProviderHost, template: string | null, others: boolean, locale: Locale, signal?: AbortSignal): Promise<string[]> {
    if (!template || !host.templateGuide) return [];
    let guide: string[] | null = null;
    try { guide = await host.templateGuide(template); } catch { /* the list is still useful */ }
    signal?.throwIfAborted();
    if (!guide?.length) return [];
    const L = localizer(locale);
    return ['',
        L({ ko: `쓸 서식의 구조 (${template}). 왼쪽은 노트에 쓰는 Markdown, 오른쪽은 서식이 한글 문서에서 하는 일이다. 저절로 붙는 기호와 번호는 노트에 적지 않는다(\`## 1. 목적\`이 아니라 \`## 목적\`).`,
            en: `Structure of the template in use (${template}). Left: the Markdown you write in the note. Right: what the template does in the Hangul document. Do not type symbols and numbers that the template adds by itself (\`## Purpose\`, not \`## 1. Purpose\`).` }),
        ...guide,
        L({ ko: '새로 쓰는 노트는 이 구조에 맞춘다. 칸마다 그 칸이 뜻하는 값을 자료에서 찾아 있으면 빠짐없이 적고, 없으면 비워 둔다. 뜻이 다른 값으로 채우지 않는다(날짜를 번호 칸에, 기관 이름을 장소 칸에). 날짜 칸에는 자료에 적힌 이 문서의 날짜를 적고, 자료에 없을 때만 오늘을 적는다. 자료에 맞는 내용이 없는 역할은 쓰지 않는다. 다른 Skill이 정한 제목 줄, 보고 일자·담당 부서 같은 머리 항목, 제목 번호, 결재란의 꼴과 이 구조가 다르면 이 구조를 따른다. 그 Skill에서는 다룰 내용과 사실에 관한 규칙을 따른다.',
            en: 'Write a new note to fit this structure. For each field, look in the source for the value the field stands for: write every one you find and leave the others empty. Do not fill a field with a value of another kind (a date in a number field, the name of an office in a place field). In a date field write the date of this document given in the source, and today only when the source gives none. Leave out a part the source has nothing for. Where another Skill asks for a different title line, header items such as report date and department, heading numbers or sign-off boxes, follow this structure. From that Skill, follow what to cover and its rules about facts.' }),
        ...(others ? [L({ ko: '사용자나 켜진 Skill이 다른 서식을 정했으면 `template`에 그 이름을 넣어 다시 부르고 그 서식의 구조를 본다.', en: 'If the user or an active Skill named another template, call this again with its name in `template` and use that structure.' })] : []),
    ];
}

/** The length that the user set, as the caller passed it on. */
function pageLimit(value: unknown, locale: Locale): number | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MOST_PAGES) return value;
    const L = localizer(locale);
    throw new ToolError('INVALID_ARGUMENT', L({ ko: 'max_pages는 사용자가 정한 쪽수이며 1~99의 정수여야 한다. 사용자가 분량을 말하지 않았으면 뺀다.',
        en: 'max_pages is the number of pages that the user set, an integer from 1 to 99. Leave it out when the user did not mention a length.' }), true);
}

const MAX_RESULT_CHARS = 8000;
const COMMIT_TTL_MS = 10 * 60_000;
const MAX_PREPARED = 16;
const MAX_LISTED = 20;
const RESOURCE_TYPES = ['.md'];
// Notes are .md, like most of a Vault, so neither tool is in the core group:
// a host shows them only when the request mentions one of these.
const KEYWORDS = ['hwpx', 'hwp', '한글', '내보내', '내보낼', 'export', '템플릿'];
const meta = (): JsonObject => ({
    'dev.agentinterop/effect': 'read',
    'dev.agentinterop/group': 'export',
    'dev.agentinterop/resourceTypes': RESOURCE_TYPES,
    'dev.agentinterop/keywords': KEYWORDS,
    'dev.agentinterop/maxResultChars': MAX_RESULT_CHARS,
});

function createTools(locale: Locale): JsonObject[] {
const L = localizer(locale);
return [
    ...DERIVE_TOOL_DEFINITIONS,
    {
        name: 'inspect_decomposition_template', title: 'Inspect decomposition template',
        description: 'Never call this tool; the host runs it internally. Reads derived-mode marker, pair record and payload digest.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['path', 'expected_sha256'], properties: { path: { type: 'string', minLength: 1, maxLength: 4096 }, expected_sha256: { type: 'string', minLength: 64, maxLength: 64 } } },
        annotations: { readOnlyHint: true }, _meta: { ...meta(), 'dev.agentinterop/keywords': [], 'dev.agentinterop/resourceTypes': [] },
    },
    {
        name: 'inspect_derive_structure', title: 'Inspect derivation structure',
        description: 'Never call this tool; the host runs it internally. Sample structure facts without source prose.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['sample_path', 'expected_sample_sha256'], properties: { sample_path: { type: 'string', minLength: 1, maxLength: 4096 }, expected_sample_sha256: { type: 'string', minLength: 64, maxLength: 64 } } },
        annotations: { readOnlyHint: true }, _meta: { ...meta(), 'dev.agentinterop/keywords': [], 'dev.agentinterop/resourceTypes': [] },
    },
    {
        name: 'preview_derived_export', title: 'Preview derived export',
        description: 'Never call this tool; the host runs it internally (to check a note before export use check_export). Validates a derived bundle or a bound note with its frontmatter template; writes nothing.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {
            derive_from: deriveBundleInputSchema, note_path: { type: 'string', minLength: 1, maxLength: 4096 },
            expected_template_sha256: { type: 'string', minLength: 64, maxLength: 64 },
            expected_note_sha256: { type: 'string', minLength: 64, maxLength: 64 },
            markdown: { type: 'string', maxLength: 524288 }, expected_markdown_sha256: { type: 'string', minLength: 64, maxLength: 64 },
            allowed: { type: 'object', additionalProperties: false, required: ['omitted_refs'], properties: { omitted_refs: { type: 'array', maxItems: 2000, items: { type: 'string', minLength: 1, maxLength: 256 } } } },
        } }, annotations: { readOnlyHint: true },
        _meta: { ...meta(), 'dev.agentinterop/keywords': [], 'dev.agentinterop/resourceTypes': [] },
    },
    {
        name: 'get_export_options',
        title: L({ ko: 'HWPX 내보내기 설정', en: "HWPX export settings" }),
        description: L({ ko: 'HWPX Exporter의 현재 설정을 돌려준다: 쓸 수 있는 한글 템플릿(.hwpx) 목록과 각 템플릿의 frontmatter 칸 이름, 쓸 서식의 구조(칸, 제목 단계·목록·인용문에 서식이 하는 일), 결과를 저장할 위치와 파일 이름 규칙, 그림 캡처 설정. 한글 파일로 낼 새 노트는 이 결과를 보고 쓴다.', en: "Returns the current HWPX Exporter settings: available Hangul templates (.hwpx) with each template's frontmatter fields, the structure of the template in use (its fields and what it does with heading levels, lists and quotes), output location and file naming rules, and image capture settings. Read it before writing a new note that will become a Hangul file." }),
        inputSchema: { type: 'object', additionalProperties: false, properties: {
            template: { type: 'string', minLength: 1, maxLength: 4096, description: L({ ko: '구조를 볼 템플릿의 Vault 경로 또는 목록에서 유일한 파일 이름. 사용자나 Skill이 서식을 정했을 때만 넣는다. 생략하면 설정에 따라 쓰일 템플릿의 구조를 준다.', en: "Template whose structure to show: its Vault path, or a file name unique in the list. Only when the user or a Skill named a template. If omitted, shows the template the settings select." }) },
        } },
        annotations: { readOnlyHint: true },
        _meta: meta(),
    },
    {
        name: 'inspect_export_blocks',
        title: 'Inspect export blocks',
        description: 'Never call this tool; the host runs it internally. Partial observed structure of a bound trial conversion, without block text.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['path'], properties: {
            path: { type: 'string', minLength: 1, maxLength: 4096 },
            template: { type: 'string', minLength: 1, maxLength: 4096 },
            offset: { type: 'integer', minimum: 0, maximum: 50000 },
            limit: { type: 'integer', minimum: 1, maximum: 500 },
            expected_inputs_digest: { type: 'string', minLength: 64, maxLength: 64 },
            block_contract_version: { type: 'string', enum: ['observed-block-page/0.4'] },
        } },
        annotations: { readOnlyHint: true },
        _meta: { ...meta(), 'dev.agentinterop/keywords': [], 'dev.agentinterop/resourceTypes': [] },
    },
    {
        name: 'check_export',
        title: L({ ko: 'HWPX 내보내기 점검', en: "Check HWPX export" }),
        description: L({ ko: 'Markdown 노트를 한글(HWPX)로 내보내면 어떻게 되는지 미리 점검한다. 변환을 시험 실행해 성공 여부를 확인하고, 저장될 경로, 노트 구성(제목·표·목록·코드·그림 수), 찾지 못해 글자로 대체될 그림, 그림으로 캡처될 코드 블록, 예상 쪽수를 알려 준다. Vault에는 파일을 만들지 않는다.', en: "Checks what will happen when a Markdown note is exported to Hangul (HWPX). Runs a trial conversion to check success and reports the output path, note structure (counts of headings, tables, lists, code blocks and images), missing images that will become text, code blocks to capture as images, and the estimated number of pages. Creates no files in the Vault." }),
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['path'],
            properties: {
                path: { type: 'string', minLength: 1, maxLength: 4096, description: L({ ko: '점검할 Markdown 노트의 Vault 기준 상대 경로.', en: "Vault-relative path of the Markdown note to check." }) },
                template: { type: 'string', minLength: 1, maxLength: 4096, description: L({ ko: 'get_export_options가 준 템플릿 경로 또는 목록에서 유일한 파일 이름. 생략하면 노트의 hwpx-template, 없으면 설정의 기본 템플릿(정하지 않았으면 목록의 첫 템플릿)으로 시험한다.', en: "A template path returned by get_export_options, or a file name unique in the list. If omitted, tests with the note's hwpx-template, else the default template in the settings, else the first listed template." }) },
                max_pages: { type: 'integer', minimum: 1, maximum: 99, description: L({ ko: '사용자가 분량을 정했을 때만 그 쪽수를 넣는다("한 장짜리"·"1쪽"이면 1). 예상 분량이 이보다 많으면 줄일 양을 알려 준다. 사용자가 분량을 말하지 않았으면 넣지 않는다.', en: 'Only when the user set a length: that number of pages (1 for "a one-page report"). If the estimated length is over it, the result says how much to cut. Leave it out when the user did not mention a length.' }) },
            },
        },
        annotations: { readOnlyHint: true },
        _meta: meta(),
    },
    {
        name: 'export_note',
        title: L({ ko: 'HWPX 내보내기 실행', en: "Export to HWPX" }),
        description: L({ ko: 'Markdown 노트를 한글(HWPX) 문서로 내보내어 Vault에 새 .hwpx 파일을 생성한다. 노트의 dataview 표·목록은 내보낼 때의 결과로 바뀌어 들어간다. template을 생략하면 노트의 hwpx-template, 없으면 설정의 기본 템플릿(정하지 않았으면 첫 템플릿)을 쓴다. outputPath로 저장 위치를 지정할 수 있다. derive_from과 expected_* 인자는 다른 도구 결과가 준 값을 그대로 옮길 때만 넣고, 직접 지어내지 않는다.', en: "Exports a Markdown note as a Hangul (HWPX) document, creating a new .hwpx file in the Vault. Dataview tables and lists in the note go in as their results at export time. If template is omitted, uses the note's hwpx-template, else the default template in the settings, else the first template. Set outputPath to choose the destination. Include derive_from and expected_* arguments only when copying values exactly from another tool result; never invent them." }),
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['path'],
            properties: {
                path: { type: 'string', minLength: 1, maxLength: 4096, description: L({ ko: '내보낼 Markdown 노트의 Vault 기준 상대 경로 (예: "노트.md", "100.내용/보고서.md").', en: "Vault-relative path of the Markdown note to export (e.g. \"Note.md\", \"100.Content/Report.md\")." }) },
                template: { type: 'string', minLength: 1, maxLength: 4096, description: L({ ko: 'get_export_options로 확인한 템플릿 경로 또는 목록에서 유일한 파일 이름. 생략하면 노트의 hwpx-template, 없으면 설정의 기본 템플릿(정하지 않았으면 목록의 첫 번째)을 사용한다.', en: "A template path obtained from get_export_options, or a file name unique in the list. If omitted, uses the note's hwpx-template, else the default template in the settings, else the first listed template." }) },
                max_pages: { type: 'integer', minimum: 1, maximum: 99, description: L({ ko: '사용자가 분량을 정했을 때만 그 쪽수를 넣는다("한 장짜리"·"1쪽"이면 1). 예상 분량이 이보다 많으면 저장하지 않고 줄일 양을 알려 준다. 사용자가 분량을 말하지 않았으면 넣지 않는다.', en: 'Only when the user set a length: that number of pages (1 for "a one-page report"). If the estimated length is over it, the note is not saved and the result says how much to cut. Leave it out when the user did not mention a length.' }) },
                expected_note_sha256: { type: 'string', minLength: 12, maxLength: 64 },
                expected_template_sha256: { type: 'string', minLength: 12, maxLength: 64 },
                derive_from: deriveBundleInputSchema,
                outputPath: { type: 'string', minLength: 1, maxLength: 4096, description: L({ ko: '결과 .hwpx 파일의 Vault 기준 상대 경로. 생략하면 플러그인 설정의 위치/이름 규칙을 따른다.', en: "Vault-relative path of the output .hwpx file. If omitted, follows the location and naming rules in the plugin settings." }) },
            },
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
        // Creates a Vault file: the host asks a person about every export and checkpoints it.
        _meta: { ...meta(), 'dev.agentinterop/effect': 'commit' },
    },
];
}

function instructions(locale: Locale): string {
    const L = localizer(locale);
    return L({ ko: 'Markdown 노트를 한글(HWPX) 문서로 내보내는 HWPX Exporter 도구다. get_export_options로 사용 가능한 템플릿 목록과 설정을 확인하고, 필요 시 check_export로 사전 점검을 수행하며, export_note로 Markdown 노트를 .hwpx 파일로 실제 내보내기/생성한다. export_note는 사람이 승인해야 새 파일을 만들고, 이미 있는 파일은 덮어쓰지 않는다. 샘플 서식 재사용 작업이 이 플러그인으로 만든 문서를 고쳐 다시 만들 때만, 만든 뒤 바뀌지 않은 그 파일을 사람의 승인을 받아 바꿔 쓴다.', en: "HWPX Exporter tools export Markdown notes as Hangul (HWPX) documents. Use get_export_options to check available templates and settings, check_export for a preflight check when needed, and export_note to export a Markdown note and create a .hwpx file. export_note creates a new file only after a person approves and never overwrites an existing file. Only a job that reuses a sample's format and makes a corrected version of a document it made with this plugin replaces that file, after a person approves and only while it has not changed since it was made." });
}

/** Sorted-key JSON: equal to RFC 8785 for the strings, integers and arrays used here, so the host recomputes the same digest. */
function canonicalJson(value: unknown): string {
    const normalize = (item: unknown): unknown => Array.isArray(item)
        ? item.map(normalize)
        : item && typeof item === 'object'
            ? Object.fromEntries(Object.entries(item)
                .filter(([, entry]) => entry !== undefined)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([key, entry]) => [key, normalize(entry)]))
            : item;
    return JSON.stringify(normalize(value));
}

const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const ownerOf = (caller: Caller): string => JSON.stringify([caller.pluginId ?? '', caller.conversationId ?? '', caller.runId ?? '']);

interface NoteShape {
    headings: number[];
    headingTexts: { text: string; level: number }[];
    paragraphs: number;
    tables: number;
    lists: number;
    quotes: number;
    rawHtml: number;
    codeLanguages: Map<string, number>;
    images: string[];
}

/** Counts what the converter will see. Walks the Pandoc-like AST without depending on each node's layout. */
function shapeOf(ast: unknown): NoteShape {
    const shape: NoteShape = {
        headings: [0, 0, 0, 0, 0, 0, 0, 0, 0],
        headingTexts: [],
        paragraphs: 0,
        tables: 0,
        lists: 0,
        quotes: 0,
        rawHtml: 0,
        codeLanguages: new Map(),
        images: [],
    };
    const visit = (node: unknown, depth: number): void => {
        if (!node || typeof node !== 'object' || depth > 200) return;
        if (Array.isArray(node)) {
            for (const item of node) visit(item, depth + 1);
            return;
        }
        const { t, c } = node as { t?: unknown; c?: unknown };
        switch (t) {
            case 'Header': {
                const level = Array.isArray(c) && typeof c[0] === 'number' ? c[0] : 1;
                shape.headings[Math.min(9, Math.max(1, level)) - 1] += 1;
                shape.headingTexts.push({ level, text: getPlainText(Array.isArray(c) ? c[2] as PandocInline[] : [], true).trim().replace(/\s+/g, ' ') });
                break;
            }
            case 'Para': shape.paragraphs += 1; break;
            case 'Table': shape.tables += 1; break;
            case 'BulletList':
            case 'OrderedList': shape.lists += 1; break;
            case 'BlockQuote': shape.quotes += 1; break;
            case 'Div': {
                // Obsidian callouts arrive as Div.callout; report them as quotes.
                const classes = Array.isArray(c) && Array.isArray(c[0]) && Array.isArray(c[0][1]) ? c[0][1] : [];
                if (classes.includes('callout')) shape.quotes += 1;
                break;
            }
            case 'RawBlock': shape.rawHtml += 1; break;
            case 'CodeBlock': {
                const classes = Array.isArray(c) && Array.isArray(c[0]) && Array.isArray(c[0][1]) ? c[0][1] : [];
                const language = typeof classes[0] === 'string' && classes[0] ? classes[0].toLowerCase() : '';
                shape.codeLanguages.set(language, (shape.codeLanguages.get(language) ?? 0) + 1);
                return;
            }
            case 'Image': {
                const target: unknown = Array.isArray(c) && Array.isArray(c[2]) ? c[2][0] : undefined;
                if (typeof target === 'string') shape.images.push(target);
                return;
            }
            default: break;
        }
        for (const value of Object.values(node)) visit(value, depth + 1);
    };
    visit(ast, 0);
    return shape;
}

/** Conversion warnings as pure JSON (DECISIONS 6: no undefined, no class instances). */
const warningsJson = (report: ConversionReport | undefined): Json[] =>
    (report?.warnings ?? []).map((warning) => ({
        code: warning.code,
        message: warning.message,
        count: warning.count,
        examples: [...warning.examples],
    }));

export function createAgentProvider(host: ExportProviderHost, locale: Locale = getLocale()): AgentCapabilityProvider {
    const L = localizer(locale);
    const warningLines = (report: ConversionReport | undefined, skip: string[] = []): string[] =>
        (report?.warnings ?? [])
            .filter((warning) => !skip.includes(warning.code))
            .map((warning) => `- ${warning.message}${warning.count > 1 ? L({ ko: ` ${warning.count}건`, en: ` ${warning.count} item(s)` }) : ''}${warning.examples.length ? `: ${listed(warning.examples)}` : ''}`);

    /** Image links arrive percent-encoded from the Markdown parser; show them as written in the note. */
    const readable = (source: string): string => {
        try {
            return decodeURIComponent(source);
        } catch {
            return source;
        }
    };

    const listed = (items: string[]): string =>
        items.slice(0, MAX_LISTED).map(readable).join(', ') + (items.length > MAX_LISTED ? L({ ko: ` 외 ${items.length - MAX_LISTED}개`, en: ` plus ${items.length - MAX_LISTED}` }) : '');

    function normalizeNotePath(value: unknown): string {
        if (typeof value !== 'string') throw new ToolError('INVALID_ARGUMENT', L({ ko: 'path는 문자열이어야 한다.', en: "path must be a string." }), true);
        const raw = value.trim().replace(/\\/g, '/');
        const parts = raw.split('/');
        // eslint-disable-next-line no-control-regex -- control characters are exactly what this check rejects
        if (!raw || /^(?:[A-Za-z]:|\/)/.test(raw) || /[\u0000-\u001F]/.test(raw) || parts.includes('..')) {
            throw new ToolError('INVALID_ARGUMENT', L({ ko: 'path는 Vault 기준 상대 경로여야 한다.', en: "path must be relative to the Vault." }), true);
        }
        return parts.filter((part) => part && part !== '.').join('/');
    }
    const descriptor: JsonObject = {
        provider: { id: host.id, name: host.name, version: host.version, description: L({ ko: 'Markdown 노트의 HWPX 내보내기 설정과 사전 점검', en: "HWPX export settings and preflight checks for Markdown notes" }) },
        instructions: instructions(locale),
        tools: createTools(locale),
    };
    let disposed = false;
    // The last check of each note that did not surely fit one page. cut: the note was shortened between two checks, or a broken chart took the attention, so its length is asked about once.
    // limit: the length the user set, as the caller said it in the last check or save. paused: that length and the note that was asked about, or saved, under it.
    // chat: the conversation that was asked; a check does not tell its own.
    // cuts: for how many versions of the note a check or a save has asked to cut it to that limit, and when it last did.
    interface PageCheck { hash: string; estimate: PageEstimate; pauses: number; cut: boolean; limit?: number; paused?: string; chat?: string; cuts?: { count: number; at: number } }
    const pageChecks = new Map<string, PageCheck>();
    const pageKey = (note: string, template: string) => JSON.stringify([note, template]);
    const rememberPages = (key: string, hash: string, estimate: PageEstimate | null, pauses = 0, cut = false, more: Pick<PageCheck, 'limit' | 'paused' | 'chat' | 'cuts'> = {}) => {
        pageChecks.delete(key);
        if (!estimate || estimate.fill.length === 1 && !mayRunOver(estimate)) return;
        const oldest = pageChecks.size < 20 ? undefined : pageChecks.keys().next().value;
        if (oldest !== undefined) pageChecks.delete(oldest);
        pageChecks.set(key, { hash, estimate, pauses, cut, ...more });
    };

    /** An old count belongs to another request: a check does not tell its conversation. A caller that was told to stop cutting may name the length only now. */
    const cutsAsked = (last: PageCheck | undefined, limit: number | undefined): number =>
        last?.cuts && (last.limit === limit || last.limit === undefined && last.cuts.count > MOST_CUTS) && Date.now() - last.cuts.at < COMMIT_TTL_MS ? last.cuts.count : 0;
    /** The same note asked about again was not cut in between. */
    const oneMoreCut = (last: PageCheck | undefined, limit: number | undefined, hash: string) => {
        const count = cutsAsked(last, limit);
        return { count: count && last?.hash === hash ? count : count + 1, at: Date.now() };
    };

    const ownOutputs = new OwnOutputs();
    /** The bytes at the path, when they are the earlier export that the host asked to have replaced. */
    const ownOutputAt = async (path: string, ctx?: CommitContext): Promise<string | null> => {
        const wanted = ctx?.replaceOutput?.sha256;
        if (typeof wanted !== 'string' || !ctx?.caller || !host.replaceFile || !ownOutputs.has(ctx.caller, path, wanted)) return null;
        const bytes = await host.readBytes(path);
        return bytes && sha256(bytes) === wanted ? wanted : null;
    };

    /** Validates export_note arguments; the destination checked here is the one written. */
    const resolveExport = async (args: JsonObject, ctx?: CommitContext): Promise<{ notePath: string; template: string; destination: string; replaces: string | null; bundle?: ReturnType<typeof validatedBundle> }> => {
        const notePath = normalizeNotePath(args.path);
        if (!/\.md$/i.test(notePath)) throw new ToolError('UNSUPPORTED_FORMAT', L({ ko: 'Markdown 노트(.md)만 내보낼 수 있다.', en: "Only Markdown notes (.md) can be exported." }));
        const note = await host.readNote(notePath);
        if (!note) throw new ToolError('NOT_FOUND', L({ ko: `Vault에 이 노트가 없다: ${notePath}`, en: `Note not found in the Vault: ${notePath}` }), true);
        const bundle = args.derive_from === undefined ? undefined : validatedBundle(args.derive_from);
        if (bundle && (args.template !== undefined || args.expected_template_sha256 !== undefined))
            throw new ToolError('INVALID_ARGUMENT', L({ ko: 'derive_from와 template은 함께 지정할 수 없다. expected_template_sha256도 derive_from와 함께 지정할 수 없다. 둘 중 한 방식의 인자만 사용한다.', en: "derive_from and template cannot be specified together. Neither can derive_from and expected_template_sha256. Use arguments for only one approach." }));
        const template = bundle ? bundle.sample_path : (await loadNoteTemplate(host, notePath, args.template, args.expected_template_sha256)).path;

        let customOutputPath: string | undefined;
        if (args.outputPath !== undefined) {
            if (typeof args.outputPath !== 'string' || !args.outputPath.trim()) {
                throw new ToolError('INVALID_ARGUMENT', L({ ko: 'outputPath는 비어있지 않은 문자열이어야 한다.', en: "outputPath must be a nonempty string." }), true);
            }
            customOutputPath = normalizeNotePath(args.outputPath);
            if (!/\.hwpx$/i.test(customOutputPath)) {
                customOutputPath += '.hwpx';
            }
        }

        // The path checked here is the path written, so settings cannot move the write elsewhere.
        const target = customOutputPath ?? host.outputPath(notePath);
        if (target.split('/').some((part) => part.startsWith('.'))) {
            throw new ToolError('INVALID_ARGUMENT', L({ ko: `숨김 폴더나 숨김 파일에는 내보낼 수 없다: ${target}`, en: `Cannot export to hidden folders or files: ${target}` }), true);
        }
        const taken = host.exists(target), replaces = taken ? await ownOutputAt(target, ctx) : null;
        if (taken && !replaces) {
            throw new ToolError('ALREADY_EXISTS', ctx?.replaceOutput
                ? L({ ko: `앞서 만든 그대로인 파일인지 확인할 수 없어 바꿔 쓰지 않았다: ${target}. 다른 outputPath를 지정하라.`, en: `Not replaced, because it cannot be confirmed that this is the unchanged earlier export: ${target}. Specify a different outputPath.` })
                : L({ ko: `이미 있는 파일은 덮어쓰지 않는다: ${target}. 다른 outputPath를 지정하라.`, en: `Existing files are never overwritten: ${target}. Specify a different outputPath.` }), true);
        }

        if (bundle) await readBoundBytes(host, bundle.sample_path, bundle.expected_sample_sha256);
        return { notePath, template, destination: target, replaces, ...(bundle ? { bundle } : {}) };
    };

    const prepared = new Map<string, {
        shown: CommitPreparation;
        bytes: Uint8Array;
        owner: string;
        state: 'open' | 'executed' | 'dropped';
        /** An export_note file, which a later export of the same conversation may replace. */
        exported: boolean;
        receipt?: CommitReceipt;
        outputAnchors?: SavedOutputAnchorEvidence;
        decompositionFiles?: PreparedDecompositionFile[];
    }>();

    /** What a commit tool would write, and the template it is made with. */
    const resolveSave = async (name: string, args: JsonObject, ctx?: CommitContext): Promise<{ target: ExportTarget; destination: string; template: TemplateIdentity; replaces: string | null }> => {
        const created = (target: NewFileTarget) => ({ target, destination: target.destination, template: target.template, replaces: null });
        if (disposed) throw new ToolError('DISPOSED', L({ ko: '플러그인이 종료됐다.', en: "The plugin has been disposed." }));
        if (ctx?.signal?.aborted) throw new ToolError('CANCELLED', L({ ko: '대상 확인이 취소됐다.', en: "Target resolution was cancelled." }));
        if (name === 'derive_template') return created('derive_from' in args ? (await resolveDecompositionSave(host, args)).target : await resolveDerivation(host, args));
        if (name !== 'export_note') throw new ToolError('UNKNOWN_TOOL', L({ ko: `저장 도구가 아니다: ${name}`, en: `Not a commit tool: ${name}` }));
        const { template: path, destination, replaces, bundle } = await resolveExport(args ?? {}, ctx);
        const template = { path, sha256: bundle?.expected_sample_sha256 ?? await host.templateHash(path) };
        if (!replaces) return created({ kind: 'new', destination, template });
        // The same bytes give the same target, so the host can compare it again after the approval.
        return { target: { kind: 'existing', document: { path: destination, sessionId: 'export', incarnation: replaces, documentEpoch: replaces }, revision: 0 }, destination, template, replaces };
    };
    const resolveTarget = async (name: string, args: JsonObject, ctx?: CommitContext): Promise<ExportTarget> => (await resolveSave(name, args, ctx)).target;

    const notWritten = (record: { shown: CommitPreparation }, ticketId: string, code: string, message: string): CommitReceipt => ({
        preparationId: record.shown.preparationId,
        ticketId,
        preparationDigest: record.shown.preparationDigest,
        state: 'not_written',
        entries: record.shown.writeSet.map((entry) => ({ path: entry.path, kind: entry.kind, state: 'not_written' as const })),
        warnings: [],
        error: { code, message: message.slice(0, 1000) },
    });

    const commit: AgentCapabilityProvider['commit'] = {
        /** Fixes the exact bytes of the new file in memory. Writes no Vault file. */
        async prepare(request, ctx) {
            if (disposed) throw new ToolError('DISPOSED', L({ ko: '플러그인이 종료됐다.', en: "The plugin has been disposed." }));
            if (!['export_note', 'derive_template'].includes(request?.tool)) throw new ToolError('UNKNOWN_TOOL', L({ ko: `저장 도구가 아니다: ${String(request?.tool)}`, en: `Not a commit tool: ${String(request?.tool)}` }));
            if (!ctx?.caller) throw new ToolError('INVALID_ARGUMENT', L({ ko: '저장을 요청한 호출을 확인할 수 없다.', en: "Cannot identify the caller requesting the save." }));
            if (request.captureOutputAnchors !== undefined && typeof request.captureOutputAnchors !== 'boolean') throw new ToolError('INVALID_ARGUMENT', 'Invalid output anchor request.');
            const captureOutputAnchors = request.captureOutputAnchors === true;
            const askedLimit = request.tool === 'export_note' ? pageLimit(request.args?.max_pages, locale) : undefined;
            const target = await resolveSave(request.tool, request.args, ctx);
            if (canonicalJson(target.target) !== canonicalJson(request.target)) {
                throw new ToolError('TARGET_MISMATCH', L({ ko: '확정한 노트·템플릿·저장 경로가 지금과 다르다. 다시 준비하라.', en: "The resolved note, template or destination has changed. Prepare again." }), true);
            }
            let bytes: Uint8Array, notePath: string, template: string;
            let report: ConversionReport | undefined, derivation: Record<string, unknown> | undefined, conversionHash: string | undefined, derivationHash: string | undefined;
            let inputDependencies: InputDependency[], providerInternalWrites: string[] = [];
            let outputAnchors: SavedOutputAnchorEvidence | null = null;
            let decomposition: Awaited<ReturnType<typeof prepareDecompositionSave>> | undefined;
            if (request.tool === 'derive_template' && 'derive_from' in request.args) {
                decomposition = await prepareDecompositionSave(host, request.args, ctx.signal);
                bytes = decomposition.files[0].bytes; notePath = decomposition.notePath; template = target.template.path; inputDependencies = decomposition.inputDependencies;
                providerInternalWrites = decomposition.providerInternalWrites;
            } else if (request.tool === 'derive_template') {
                const prepared = await prepareDerivation(host, request.args, ctx.signal);
                bytes = prepared.bytes; derivation = prepared.report; notePath = prepared.notePath; template = target.template.path; inputDependencies = prepared.inputDependencies;
            } else if (request.args.derive_from !== undefined) {
                const resolved = await resolveExport(request.args, ctx); notePath = resolved.notePath; template = resolved.template;
                const bundle = resolved.bundle; if (!bundle || !host.renderDerived) throw new ToolError('INVALID_ARGUMENT', 'Derived rendering unavailable.');
                const noteHash = request.args.expected_note_sha256;
                if (typeof noteHash !== 'string' || !/^[a-f0-9]{64}$/.test(noteHash)) throw new ToolError('INVALID_ARGUMENT', 'Bound note SHA-256 required.');
                const noteBytes = await readBoundBytes(host, notePath, noteHash);
                validateBundleDialect(bundle, new TextDecoder('utf-8', { fatal: true }).decode(noteBytes));
                const derived = await deriveBundleBytes(host, bundle, ctx.signal);
                const rendered = await host.renderDerived(notePath, template, derived.bytes, ctx.signal, captureOutputAnchors);
                bytes = rendered.bytes; report = rendered.report; derivationHash = bundle.derivation_sha256;
                conversionHash = await conversionFingerprint(bytes, ctx.signal);
                inputDependencies = mergeDependencies([{ path: notePath, sha256: noteHash }, { path: template, sha256: bundle.expected_sample_sha256 }, ...rendered.inputDependencies]);
                providerInternalWrites = rendered.providerInternalWrites;
                if (captureOutputAnchors) { try { outputAnchors = copyOutputAnchorEvidence(rendered.outputAnchors, sha256(bytes)); } catch { outputAnchors = null; } }
            } else {
                const resolved = await resolveExport(request.args ?? {}, ctx); notePath = resolved.notePath; template = resolved.template;
                const noteBytes = await host.readBytes(notePath), templateBytes = await (host.readBytesBounded ? host.readBytesBounded(template, 32 * 1024 * 1024) : host.readBytes(template));
                if (!noteBytes || !templateBytes || templateBytes.byteLength > 32 * 1024 * 1024) throw new ToolError('SOURCE_CHANGED', 'Export inputs are missing or template exceeds byte budget.');
                inputDependencies = [{ path: notePath, sha256: sha256(noteBytes) }, { path: template, sha256: sha256(templateBytes) }];
                if (inputDependencies[1].sha256 !== target.template.sha256 || !sameVersion(request.args.expected_note_sha256, inputDependencies[0].sha256) || !sameVersion(request.args.expected_template_sha256, inputDependencies[1].sha256)) throw new ToolError('SOURCE_CHANGED', 'Export input hash changed.');
                const rendered = captureOutputAnchors ? await host.render(notePath, template, ctx.signal, true) : await host.render(notePath, template, ctx.signal); bytes = rendered.bytes; report = rendered.report;
                if (captureOutputAnchors) {
                    // Anchor evidence is optional: a malformed observation must not
                    // prevent the otherwise valid export from being prepared.
                    try { outputAnchors = copyOutputAnchorEvidence(rendered.outputAnchors, sha256(bytes)); }
                    catch { outputAnchors = null; }
                }
                // Preserve legacy hosts that return opaque, non-ZIP export bytes.
                // Real template conversions return HWPX packages and always carry this digest.
                if (bytes[0] === 0x50 && bytes[1] === 0x4b) conversionHash = await conversionFingerprint(bytes, ctx.signal);
                inputDependencies.push(...(rendered.inputDependencies ?? [])); providerInternalWrites = rendered.providerInternalWrites ?? [];
            }
            const templateWarnings = request.tool === 'export_note'
                ? await templateOverrideWarnings(host, notePath, request.args.template === undefined ? undefined : template, ctx.signal) : [];
            if (!await dependenciesCurrent(host, inputDependencies)) throw new ToolError('SOURCE_CHANGED', 'Input changed during preparation.');
            if (ctx.signal?.aborted) throw new ToolError('CANCELLED', L({ ko: '저장 준비가 취소됐다.', en: "Save preparation was cancelled." }));
            const estimate = request.tool === 'export_note' ? await readPageEstimate(bytes) : null;
            if (!await dependenciesCurrent(host, inputDependencies)) throw new ToolError('SOURCE_CHANGED', 'Input changed during preparation.');
            if (ctx.signal?.aborted) throw new ToolError('CANCELLED', L({ ko: '저장 준비가 취소됐다.', en: 'Save preparation was cancelled.' }));
            let lengthNote = '';
            if (estimate && (request.args.derive_from === undefined || askedLimit !== undefined)) {
                const key = pageKey(notePath, template), last = pageChecks.get(key), hash = inputDependencies[0].sha256;
                // What another conversation was told, this one has not read.
                const chat = ctx.caller.conversationId, checked = last?.chat === undefined || last.chat === chat ? last : undefined;
                // A caller that drops max_pages after a pause, or raises it, still learns that the length set before is exceeded.
                lengthNote = overLimitSentence(estimate, Math.min(askedLimit ?? Infinity, checked?.limit ?? Infinity), locale);
                const limit = askedLimit ?? checked?.limit, pauses = checked?.pauses ?? 0, asked = JSON.stringify([limit, hash]);
                // A page that is only almost full is asked about once. By the estimate the note fits, and at a second pause a model gave up the file.
                const fits = pauses > 0 && estimate.fill.length <= (limit ?? 1);
                // Without a stated length only a note that was being cut is stopped: the caller may be aiming at one.
                const over = !fits && (limit !== undefined ? overLimit(estimate, limit) && checked?.paused !== asked
                    : checked?.hash === hash ? checked.cut : !!checked && shortenedButOver(checked.estimate, estimate, checked.cut || pauses > 0));
                if (over && (limit === undefined ? oneMoreCut(checked, limit, hash).count <= MOST_CUTS : cutsAsked(checked, limit) < MOST_CUTS)) {
                    // This pause counts as a check: the same note is saved by the next call, and so is any note that was to be cut often enough.
                    rememberPages(key, hash, estimate, pauses + 1, false, { ...(limit === undefined ? {} : { limit, paused: asked }), chat, cuts: oneMoreCut(checked, limit, hash) });
                    throw new ToolError('PAGES_OVER', pagesOverText(estimate, locale, limit), true);
                }
                // The length is accepted, and a length that was set is dealt with.
                if (limit !== undefined) rememberPages(key, hash, estimate, 0, false, { paused: asked, chat });
                else if (checked?.hash === hash) Object.assign(checked, { pauses: 0, cut: false, cuts: undefined });
                else if (fits) rememberPages(key, hash, estimate, 0, false, { chat });
                else if (checked) checked.cuts = undefined;
            }
            const owner = ownerOf(ctx.caller);
            for (const record of prepared.values()) {
                if (record.state === 'open' && record.owner === owner && record.shown.destination === target.destination) {
                    record.state = 'dropped';
                }
            }
            const folders: FolderEntry[] = host.missingFolders(target.destination)
                .map((folder) => ({ kind: 'folder', path: folder, op: 'create', role: 'folder', existedBefore: false }));
            const replaced = target.target.kind === 'existing' ? target.target : undefined;
            const body: Omit<CommitPreparation, 'preparationDigest'> = {
                preparationId: `hwpx-${randomUUID()}`,
                ...(replaced
                    ? { mode: 'overwrite' as const, source: { ...replaced.document, revision: replaced.revision, baseHash: target.replaces as string } }
                    : { mode: 'create' as const, template: target.template }),
                destination: target.destination,
                format: 'hwpx',
                saveOptions: { note: notePath, inputDependencies: inputDependencies.map(item => ({ path: item.path, sha256: item.sha256 })) },
                writeSet: decomposition?.writeSet ?? [
                    ...folders,
                    {
                        kind: 'file', path: target.destination, op: replaced ? 'modify' : 'create', role: 'primary',
                        sha256Before: target.replaces, sha256Expected: sha256(bytes), sizeBytes: bytes.byteLength,
                    },
                ],
                providerInternalWrites,
                report: {
                    summary: decomposition ? [L({ ko: '샘플 분해 저장: 텍스트 MD 1개 + 템플릿 HWPX 1개.', en: "Save sample decomposition: one text MD file + one template HWPX file." })] : [replaced
                        ? L({ ko: `노트 ${notePath}을(를) 템플릿 ${template}로 변환해, 앞서 만든 파일을 바꾼다.`, en: `Note ${notePath} with template ${template}: replace the file made earlier with a new conversion.` })
                        : L({ ko: `노트 ${notePath}을(를) 템플릿 ${template}로 변환한 새 파일을 만든다.`, en: `Note ${notePath} with template ${template}: create a new converted file.` }), ...(request.tool === 'export_note' && (report?.chartPictures ?? 0) > 0 ? [L({ ko: `차트 ${report?.chartPictures}개를 그림으로 넣는다.`, en: `Chart pictures in the document: ${report?.chartPictures}.` })] : []), ...(request.tool === 'export_note' ? queryResultLines(report?.queryResults, locale) : []), ...(estimate ? [pageEstimateSentence(estimate, 0, locale) + lengthNote] : [])],
                    warnings: [...templateWarnings.map((warning) => '- ' + warning.message), ...warningLines(report).slice(0, 20).map((line) => line.slice(0, 300))],
                    ...(derivation ? { derivation: derivation as JsonObject } : {}),
                    ...(derivationHash ? { derivation_sha256: derivationHash } : {}),
                    ...(conversionHash ? { conversionFingerprint: conversionHash } : {}),
                    ...(decomposition ? decomposition.report : {}),
                },
                expiresAt: new Date(Date.now() + COMMIT_TTL_MS).toISOString(),
            };
            const shown: CommitPreparation = { ...body, preparationDigest: sha256(canonicalJson(body)) };
            prepared.set(shown.preparationId, { shown, bytes, owner, state: 'open', exported: request.tool === 'export_note', ...(decomposition ? { decompositionFiles: decomposition.files } : {}), ...(outputAnchors ? { outputAnchors } : {}) });
            while (prepared.size > MAX_PREPARED) prepared.delete(prepared.keys().next().value as string);
            return JSON.parse(JSON.stringify(shown)) as CommitPreparation;
        },

        /**
         * Writes exactly the prepared bytes. The host has checkpointed the write set
         * before this call; this side re-checks the binding and never writes twice.
         */
        async execute(ticket, ctx) {
            const record = prepared.get(ticket?.preparationId);
            if (!record) throw new ToolError('NOT_FOUND', L({ ko: '저장 준비를 찾을 수 없다. 다시 실행하지 말고 host의 체크포인트로 확인하라.', en: "Save preparation not found. Check the host checkpoint instead of executing again." }));
            const ticketId = String(ticket.ticketId);
            if (record.receipt) return JSON.parse(JSON.stringify(record.receipt)) as CommitReceipt;
            if (!ctx?.caller || !ticket.caller || ownerOf(ctx.caller) !== record.owner || ownerOf(ticket.caller) !== record.owner) {
                return notWritten(record, ticketId, 'TARGET_MISMATCH', L({ ko: '저장을 준비한 대화·실행과 다른 호출이다. 저장하지 않았다.', en: "The caller differs from the conversation or run that prepared the save. Nothing was saved." }));
            }
            if (record.state !== 'open') {
                return notWritten(record, ticketId, 'REVISION_CONFLICT', L({ ko: '이 저장 준비는 새 준비로 대체됐다. 저장하지 않았다.', en: "This save preparation was superseded by a newer preparation. Nothing was saved." }));
            }
            if (ticket.preparationDigest !== record.shown.preparationDigest
                || ticket.destination !== record.shown.destination
                || canonicalJson(ticket.writeSet) !== canonicalJson(record.shown.writeSet)) {
                return notWritten(record, ticketId, 'INVALID_ARGUMENT', L({ ko: '저장 ticket이 승인한 준비와 다르다. 저장하지 않았다.', en: "The save ticket does not match the approved preparation. Nothing was saved." }));
            }
            if (Date.parse(record.shown.expiresAt) <= Date.now()) {
                return notWritten(record, ticketId, 'EXPIRED', L({ ko: '저장 준비가 만료됐다. 저장하지 않았다.', en: "The save preparation expired. Nothing was saved." }));
            }
            if (disposed || ctx.signal?.aborted) {
                return notWritten(record, ticketId, 'CANCELLED', L({ ko: '저장이 취소됐다. 저장하지 않았다.', en: "Saving was cancelled. Nothing was saved." }));
            }
            if (record.decompositionFiles) {
                try { await assertDecompositionPathsFree(host, record.decompositionFiles.map(f => f.path)); }
                catch (cause) { return notWritten(record, ticketId, cause instanceof DeriveProviderError ? cause.code : 'READBACK_FAILED', String(cause)); }
                const dependencies = record.shown.saveOptions.inputDependencies as Array<{ path: string; sha256: string }>;
                if (!await dependenciesCurrent(host, dependencies).catch(() => false)) { record.state = 'dropped'; return notWritten(record, ticketId, 'SOURCE_CHANGED', 'Input changed after preparation.'); }
                if (disposed || ctx.signal?.aborted) return notWritten(record, ticketId, 'CANCELLED', 'Save cancelled before first write.');
                record.state = 'executed';
                record.receipt = await executeDecompositionSave(host, record.shown, record.decompositionFiles, ticketId, ctx.signal, () => disposed);
                return JSON.parse(JSON.stringify(record.receipt)) as CommitReceipt;
            }
            const { destination } = record.shown;
            const file = record.shown.writeSet.find((entry): entry is FileEntry => entry.kind === 'file') as FileEntry;
            const before = file.sha256Before;
            if (before === null && await host.readBytes(destination)) {
                return notWritten(record, ticketId, 'ALREADY_EXISTS', L({ ko: `이미 있는 파일은 덮어쓰지 않는다: ${destination}`, en: `Existing files are never overwritten: ${destination}` }));
            }

            const dependencies = record.shown.saveOptions.inputDependencies as Array<{ path: string; sha256: string }>;
            if (!await dependenciesCurrent(host, dependencies).catch(() => false)) { record.state = 'dropped'; return notWritten(record, ticketId, 'SOURCE_CHANGED', 'Input changed after preparation; nothing was written.'); }
            if (before !== null) {
                // Read last: a new file is refused by the Vault when one has appeared, a replacement is not.
                const now = await host.readBytes(destination).catch(() => null);
                if (!now || sha256(now) !== before) return notWritten(record, ticketId, 'SOURCE_CHANGED', L({ ko: `앞서 만든 뒤 바뀐 파일이라 바꿔 쓰지 않았다: ${destination}`, en: `Not replaced, because the file has changed since it was made: ${destination}` }));
            }
            if (disposed || ctx.signal?.aborted) return notWritten(record, ticketId, 'CANCELLED', 'Save cancelled before first write.');
            record.state = 'executed';
            const folders = record.shown.writeSet.filter((entry): entry is FolderEntry => entry.kind === 'folder').map((entry) => entry.path);
            let error: CommitReceipt['error'];
            try {
                if (before === null) await host.writeNew(destination, record.bytes, folders);
                else if (host.replaceFile) await host.replaceFile(destination, record.bytes);
                else throw new Error('Replacing a file is not available.');
            } catch (cause) {
                error = { code: 'WRITE_FAILED', message: (cause instanceof Error ? cause.message : String(cause)).slice(0, 1000) };
            }
            // Report only what can be read back.
            let foldersUnverified = false, fileUnverified = false;
            let stillMissing = new Set<string>();
            try { stillMissing = new Set(host.missingFolders(destination)); }
            catch (cause) { foldersUnverified = true; error ??= { code: 'READBACK_FAILED', message: (cause instanceof Error ? cause.message : String(cause)).slice(0, 1000) }; }
            const after = await host.readBytes(destination).catch((cause: unknown) => {
                fileUnverified = true;
                error ??= { code: 'READBACK_FAILED', message: (cause instanceof Error ? cause.message : String(cause)).slice(0, 1000) };
                return null;
            });
            const fileHash = after ? sha256(after) : undefined;
            const expected = file.sha256Expected;
            const entries: CommitReceipt['entries'] = record.shown.writeSet.map((entry) => entry.kind === 'folder'
                ? { path: entry.path, kind: 'folder' as const, state: foldersUnverified ? 'unknown' as const : stillMissing.has(entry.path) ? 'not_written' as const : 'written' as const }
                : {
                    path: entry.path,
                    kind: 'file' as const,
                    state: fileUnverified ? 'unknown' as const : fileHash === expected ? 'written' as const : (fileHash ?? null) === before ? 'not_written' as const : 'unknown' as const,
                    ...(fileHash ? { sha256After: fileHash } : {}),
                });
            // Bytes that are there although this write failed are somebody else's.
            if (record.exported && fileHash === expected && !error && ctx.caller.conversationId) ownOutputs.remember(ctx.caller, destination, expected);
            const states = entries.map((entry) => entry.state);
            const state: CommitReceipt['state'] = states.includes('unknown') ? 'unknown'
                : states.every((item) => item === 'written') ? 'written'
                    : states.includes('written') ? 'partial' : 'not_written';
            record.receipt = {
                preparationId: record.shown.preparationId,
                ticketId,
                preparationDigest: record.shown.preparationDigest,
                state,
                entries,
                warnings: [],
                ...(error ? { error } : {}),
            };
            return JSON.parse(JSON.stringify(record.receipt)) as CommitReceipt;
        },

        /** Optional local read; never changes the v1 preparation or receipt. */
        async outputAnchors(request, ctx) {
            if (disposed || ctx?.signal?.aborted) throw new ToolError('CANCELLED', 'Output anchor read cancelled.');
            const record = prepared.get(request?.preparationId);
            const offset = request?.offset ?? 0, limit = request?.limit ?? 100;
            if (!record || !ctx?.caller || ownerOf(ctx.caller) !== record.owner ||
                request.preparationDigest !== record.shown.preparationDigest ||
                record.receipt?.state !== 'written' || record.state !== 'executed' ||
                !record.outputAnchors || request.archiveSha256 !== record.outputAnchors.archiveSha256 ||
                Date.parse(record.shown.expiresAt) <= Date.now() ||
                !Number.isSafeInteger(offset) || offset < 0 || offset > record.outputAnchors.anchors.length ||
                !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
                throw new ToolError('INVALID_ARGUMENT', 'Bound saved output anchors unavailable.');
            const entry = record.shown.writeSet.find((item): item is FileEntry => item.kind === 'file' && item.path === record.shown.destination);
            if (!entry || !host.readBytesBounded) throw new ToolError('INVALID_ARGUMENT', 'Bounded output read unavailable.');
            const current = await host.readBytesBounded(record.shown.destination, entry.sizeBytes).catch(() => {
                throw new ToolError('READBACK_FAILED', 'Saved output changed or cannot be read within its approved size.');
            });
            if (ctx.signal?.aborted) throw new ToolError('CANCELLED', 'Output anchor read cancelled.');
            if (disposed || prepared.get(record.shown.preparationId) !== record || Date.parse(record.shown.expiresAt) <= Date.now())
                throw new ToolError('EXPIRED', 'Saved output anchors are no longer available.');
            if (!current || current.byteLength !== entry.sizeBytes || sha256(current) !== record.outputAnchors.archiveSha256)
                throw new ToolError('SOURCE_CHANGED', 'Saved output changed; anchors are no longer available.');
            const evidence = record.outputAnchors, anchors = evidence.anchors.slice(offset, offset + limit).map(anchor => ({ ...anchor }));
            const next = offset + anchors.length;
            return { version: `saved-output-anchors/${evidence.anchorVersion}`, state: 'partial', scope: 'rendered_export',
                preparationId: record.shown.preparationId, preparationDigest: record.shown.preparationDigest,
                destination: record.shown.destination, archiveSha256: evidence.archiveSha256, sectionSha256: evidence.sectionSha256,
                total: evidence.anchors.length, offset, nextOffset: next < evidence.anchors.length ? next : null, anchors };
        },

        /** Result of an execution. Never writes. */
        async status(preparationId) {
            const record = prepared.get(preparationId);
            if (!record) return { state: 'unknown_preparation' };
            return JSON.parse(JSON.stringify(record.receipt ?? notWritten(record, 'none', 'NOT_EXECUTED', L({ ko: '저장을 실행하지 않았다.', en: "The save was not executed." })))) as CommitReceipt;
        },
    };

    const handlers: Record<string, (args: JsonObject, signal?: AbortSignal) => Promise<AgentToolResult>> = {
        async inspect_decomposition_template(args, signal) {
            const result = await inspectDecompositionTemplate(host, args, signal);
            return { content: [{ type: 'text', text: 'Decomposition template integrity facts.' }], structuredContent: JSON.parse(JSON.stringify(result)) as JsonObject };
        },
        async inspect_derive_structure(args, signal) {
            if (Object.keys(args).some(k => !['sample_path', 'expected_sample_sha256'].includes(k)) || typeof args.sample_path !== 'string' || !/\.hwpx$/i.test(args.sample_path) || typeof args.expected_sample_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(args.expected_sample_sha256)) throw new ToolError('INVALID_ARGUMENT', 'Bound HWPX sample required.');
            signal?.throwIfAborted();
            const bytes = await readBoundBytes(host, args.sample_path, args.expected_sample_sha256);
            const result = await inspectDeriveStructure(bytes, signal);
            if (!await dependenciesCurrent(host, [{ path: args.sample_path, sha256: args.expected_sample_sha256 }])) throw new ToolError('SOURCE_CHANGED', 'Sample changed during structure inspection.');
            return { content: [{ type: 'text', text: 'Derivation structure facts.' }], structuredContent: JSON.parse(JSON.stringify(result)) as JsonObject };
        },
        async preview_derived_export(args, signal) {
            const result = await previewDerivedExport(host, args, signal);
            return { content: [{ type: 'text', text: 'Derived export preview.' }], structuredContent: JSON.parse(JSON.stringify(result)) as JsonObject };
        },
        async get_derivation_report(args, signal) {
            const report = await derivationReport(host, args, signal);
            return { content: [{ type: 'text', text: 'Current derivation report; layout not measured.' }], structuredContent: report, _meta: { 'dev.agentinterop/evidencePaths': [typeof args.path === 'string' ? args.path : ''] } };
        },
        async derive_template() { throw new ToolError('INVALID_ARGUMENT', 'derive_template requires the host commit approval pipeline.'); },
        async inspect_export_blocks(args, signal) {
            signal?.throwIfAborted();
            if (Object.keys(args).some(key => !['path', 'template', 'offset', 'limit', 'expected_inputs_digest', 'block_contract_version'].includes(key)))
                throw new ToolError('INVALID_ARGUMENT', 'Unexpected block inspection argument.');
            const notePath = normalizeNotePath(args.path);
            if (!/\.md$/i.test(notePath)) throw new ToolError('UNSUPPORTED_FORMAT', 'Markdown note required.');
            const offset = args.offset === undefined ? 0 : args.offset;
            const limit = args.limit === undefined ? 100 : args.limit;
            const expected = args.expected_inputs_digest;
            if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > 50000 ||
                typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
                (expected !== undefined && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected))) ||
                (offset > 0 && expected === undefined) ||
                (args.block_contract_version !== undefined && args.block_contract_version !== 'observed-block-page/0.4'))
                throw new ToolError('INVALID_ARGUMENT', 'Invalid page or missing expected inputs digest.');
            const template = (await trialTemplate(host, notePath, args.template, signal)).path;
            const note = await host.readNote(notePath);
            signal?.throwIfAborted();
            if (!note) throw new ToolError('NOT_FOUND', 'Note not found.');
            if (!note.sha256 || note.sizeBytes === undefined)
                throw new ToolError('INVALID_ARGUMENT', 'A bound note identity is required.');
            const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hwpx-export-blocks-'));
            try {
                const conversion = await host.convert(note.markdown, notePath, template, path.join(workDir, 'check.hwpx'),
                    signal, { sha256: note.sha256, sizeBytes: note.sizeBytes }, true);
                signal?.throwIfAborted();
                if (!conversion || !('templateSha256' in conversion) || !isRecordedObservedBlockIndex(conversion.blockIndex))
                    throw new ToolError('INVALID_ARGUMENT', 'Bound block observations unavailable.');
                const page = observedBlockPage({ pluginId: host.id, pluginVersion: host.version, notePath,
                    noteSha256: note.sha256, templatePath: template, templateSha256: conversion.templateSha256,
                    artifactId: conversion.artifactId ?? null, configDigest: conversion.configDigest ?? '',
                    inputDependencies: conversion.inputDependencies ?? null, index: conversion.blockIndex,
                    offset, limit, expectedDigest: expected,
                    version: args.block_contract_version });
                return { content: [{ type: 'text', text: 'Bound trial conversion block observations.' }],
                    structuredContent: page as unknown as JsonObject };
            } finally {
                fs.rmSync(workDir, { recursive: true, force: true });
            }
        },
        async get_export_options(args, signal): Promise<AgentToolResult> {
            signal?.throwIfAborted();
            const options = host.options();
            const templates = host.templates();
            const named = args.template === undefined ? null : await askedTemplate(host, args.template, signal);
            const chosen = host.defaultTemplate?.() || '', inUse = named ?? (chosen || templates[0]), missing = !!chosen && !templates.includes(chosen);
            const listedTemplates = named ? [named] : templates.slice(0, MAX_LISTED);
            const templateFieldsList: string[][] = [];
            const onePageValues: (OnePageText | null)[] = [];
            for (const template of listedTemplates) {
                signal?.throwIfAborted();
                let fields: string[] = [];
                if (host.templateFields) {
                    try {
                        const raw = await host.templateFields(template);
                        signal?.throwIfAborted();
                        if (Array.isArray(raw)) {
                            fields = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
                        }
                    } catch {
                        signal?.throwIfAborted();
                        fields = [];
                    }
                }
                templateFieldsList.push(fields);
                let value: OnePageText | null = null;
                if (host.onePageText) {
                    try { value = await host.onePageText(template); signal?.throwIfAborted(); }
                    catch { signal?.throwIfAborted(); }
                }
                onePageValues.push(value);
            }
            const capture = !options.captureRenderedBlocks
                ? L({ ko: '끔', en: "off" })
                : [
                    options.captureMermaid ? 'Mermaid' : '',
                    options.captureSvgFiles ? L({ ko: 'SVG 파일', en: "SVG files" }) : '',
                    options.captureThirdPartyRenderers ? L({ ko: `서드파티(${options.thirdPartyLanguages.join(', ')})`, en: `Third-party (${options.thirdPartyLanguages.join(', ')})` }) : '',
                ].filter(Boolean).join(', ') || L({ ko: '대상 없음', en: "no targets" });
            const headerLine = L({ ko: `템플릿 폴더: ${options.templateFolderPath || '/ (Vault 최상위)'} · 템플릿 ${templates.length}개${templates.length ? '' : ' (이 폴더 바로 아래에 .hwpx가 없어 내보낼 수 없다)'}`, en: `Template folder: ${options.templateFolderPath || "/ (Vault root)"} · Templates: ${templates.length}${templates.length ? '' : " (cannot export: no .hwpx files directly inside this folder)"}` });
            const moreLine = L({ ko: `… 템플릿 ${templates.length - MAX_LISTED}개 더 있음`, en: `… Templates: ${templates.length - MAX_LISTED} more` });
            const fieldsNoteLine = L({
                ko: 'frontmatter 칸은 노트의 frontmatter에 같은 이름의 키로 값을 적으면 그 자리에 들어간다. 없으면 빈칸이 된다(title만은 노트의 첫 # 제목이나 파일 이름이 들어간다). 값을 모르는 칸은 비워 두고 사용자에게 알린다.',
                en: "A frontmatter field is filled when the note's frontmatter has a key with the same name; otherwise it stays empty (title falls back to the note's first # heading or the file name). Leave a field empty when you do not know its value, and tell the user.",
            });
            const outputLine = L({ ko: `저장 위치: ${options.outputMode === 'fixed_folder' ? `고정 폴더 ${options.fixedOutputFolder}` : '노트와 같은 폴더'} · 파일 이름: ${options.namingPattern} · 같은 이름이 있으면 ${options.appendSequenceOnConflict ? '기본 경로에는 -1, -2를 붙인다. 명시한 outputPath가 이미 있으면 export_note는 거절한다' : 'export_note는 거절한다(outputPath를 다르게 준다)'}`, en: `Output location: ${options.outputMode === 'fixed_folder' ? `fixed folder ${options.fixedOutputFolder}` : "same folder as the note"} · File name: ${options.namingPattern} · On a name conflict: ${options.appendSequenceOnConflict ? "append -1, -2 to the default path. export_note rejects an explicit outputPath that already exists" : "export_note rejects the export (specify a different outputPath)"}` });
            const optionsLine = L({ ko: `H1 앞 쪽 나눔: ${options.pageBreakBeforeH1 ? '켬' : '끔'} · 그림 캡처: ${capture}`, en: `Page break before H1: ${options.pageBreakBeforeH1 ? "on" : "off"} · Image capture: ${capture}` });
            const buildLines = (fieldLimit: number, truncated: boolean): string[] => {
                const templateLines = listedTemplates.map((template, index) => {
                    const fields = index < fieldLimit ? templateFieldsList[index] : [];
                    const value = onePageValues[index];
                    const page = !value ? '' : value.text <= 0 ? L({ ko: ' · 1쪽에 넣을 수 없음', en: ' · does not fit on one page' })
                        : value.withPicture <= 0 ? L({ ko: ` · 1쪽이면 글 ${value.text}자까지(차트를 넣으면 1쪽을 넘음)`, en: ` · one page: up to ${value.text} words (more than one page with a chart)` })
                        : L({ ko: ` · 1쪽이면 글 ${value.text}자까지, 차트 하나를 넣으면 ${value.withPicture}자까지`, en: ` · one page: up to ${value.text} words, or ${value.withPicture} with one chart` });
                    return `- ${template}${page}${fields.length ? L({ ko: ` · frontmatter 칸: ${fields.join(', ')}`, en: ` · frontmatter fields: ${fields.join(', ')}` }) : ''}`;
                });
                const anyShown = listedTemplates.some((_template, index) => index < fieldLimit && templateFieldsList[index].length > 0);
                return [
                    headerLine,
                    ...(missing ? [L({ ko: `설정의 기본 템플릿이 템플릿 폴더에 없다: ${chosen}. 이대로는 서식을 정하지 않은 내보내기가 멈춘다. 사용자에게 HWPX Exporter 설정의 '기본 템플릿'에서 다시 고르도록 알린다.`, en: `The default template in the settings is not in the template folder: ${chosen}. An export that names no template will stop. Tell the user to choose it again under "Default template" in the HWPX Exporter settings.` })] : []),
                    ...templateLines,
                    ...(named && !templates.includes(named) ? [L({ ko: `이 서식은 템플릿 폴더 밖에 있다. 이 서식으로 만들려면 노트의 frontmatter에 \`hwpx-template: "[[${named}]]"\`를 적고, check_export와 export_note의 template은 비운다.`, en: `This template is outside the template folder. To use it, write \`hwpx-template: "[[${named}]]"\` in the note's frontmatter and leave template empty in check_export and export_note.` })] : []),
                    ...(!named && templates.length > MAX_LISTED ? [moreLine] : []),
                    ...(truncated ? [L({ ko: `칸 이름은 앞 ${fieldLimit}개 템플릿만 적었다.`, en: `Fields are listed for the first ${fieldLimit} templates only.` })] : []),
                    ...(anyShown ? [fieldsNoteLine] : []),
                    ...(onePageValues.some(value => value !== null) ? [L({ ko: "요청에 '1쪽'·'한 장'처럼 분량이 있으면 쓸 템플릿의 '1쪽이면' 값을 보고 초안부터 그 글자 수 안에서 쓴다(제목과 소제목 셋은 뺀 어림). 점검과 저장에는 그 쪽수를 max_pages로 넣는다. 분량을 정하지 않은 요청이면 이 값을 보지 말고 분량을 줄이지 않는다.", en: 'If the request sets a length such as one page, use the "one page" value of the template in use to write the first draft within that many words (an estimate without the title and three headings), and give that number of pages as max_pages to the check and the export. If the request sets no length, ignore these values and do not shorten the note.' })] : []),
                    outputLine,
                    optionsLine,
                ];
            };
            const hasAnyFields = templateFieldsList.some((fields) => fields.length > 0);
            const guide = await templateGuideLines(host, named ?? (templates.includes(inUse) ? inUse : null), !named && templates.length > 1, locale, signal);
            const room = MAX_RESULT_CHARS - guide.join('\n').length - 1;
            let lines = buildLines(listedTemplates.length, false);
            if (hasAnyFields && lines.join('\n').length > room) {
                for (let limit = listedTemplates.length - 1; limit >= 0; limit--) {
                    const candidate = buildLines(limit, true);
                    if (candidate.join('\n').length <= room) {
                        lines = candidate;
                        break;
                    }
                    if (limit === 0) lines = buildLines(0, false);
                }
            }
            return {
                content: [{ type: 'text', text: [...lines, ...guide].join('\n') }],
                structuredContent: {
                    templates: templates.length,
                    templatePaths: templates, templateFolderPath: options.templateFolderPath, markerCatalog, prefixMarkerSupport: 1, variantMarkerSupport: 1, captionFootnoteVariantSupport: 1, contextSpacerSupport: 1, decompositionSupport: 1, ...(host.renderDerived ? { deriveBundleSupport: 1 } : {}),
                    outputMode: options.outputMode,
                    overwritesExisting: false,
                },
            };
        },
        async check_export(args, signal): Promise<AgentToolResult> {
            signal?.throwIfAborted();
            const askedLimit = pageLimit(args.max_pages, locale);
            const notePath = normalizeNotePath(args.path);
            if (!/\.md$/i.test(notePath)) throw new ToolError('UNSUPPORTED_FORMAT', L({ ko: 'Markdown 노트(.md)만 내보낼 수 있다.', en: "Only Markdown notes (.md) can be exported." }));
            const note = await host.readNote(notePath);
            signal?.throwIfAborted();
            if (!note) throw new ToolError('NOT_FOUND', L({ ko: `Vault에 이 노트가 없다: ${notePath}`, en: `Note not found in the Vault: ${notePath}` }), true);
            const loadedTemplate = await trialTemplate(host, notePath, args.template, signal);
            const template = loadedTemplate.path, templates = host.templates();
            const templateWarnings = await templateOverrideWarnings(host, notePath, args.template === undefined ? undefined : template, signal);

            const options = host.options();
            const chartBlocks = host.chartBlocks?.(note.markdown) ?? null;
            const stripped = stripObsidianComments(note.markdown);
            const drawable = chartBlocks?.filter(chart => chart.ok) ?? [];
            const legacyStatic = chartBlocks ? [] : scanRenderableBlocks(stripped, { languages: ['chart-hands-static'], includeSvgFiles: false });
            const handledBlocks = chartBlocks?.map(chart => chart.block) ?? legacyStatic;
            const rest = blankRenderableBlocks(stripped, handledBlocks);
            const staticCount = chartBlocks?.filter(chart => chart.language === 'chart-hands-static').length ?? legacyStatic.length;
            const staticAvailable = chartBlocks ? true : host.staticChartAvailable?.() ?? null;
            const unboundCapture = hasUnboundThirdPartyCapture(chartBlocks ? rest : stripped, options);
            const blocksSaving = (chart: InspectedChartBlock) => chartBlocksSaving(chart, options);
            const chartBlocked = chartBlocks ? chartBlocks.some(blocksSaving) : staticCount > 10 || (staticCount > 0 && staticAvailable === false);
            const agentExportBlocked = unboundCapture || chartBlocked;
            const answers = new Map<string, QueryAnswer>();
            const answered = await host.answerQueries?.(stripped, notePath, answers, signal);
            const { content } = parseMarkdownStringWithFrontmatter(answered?.rows.length ? answered.markdown : note.markdown);
            const shape = shapeOf(new MarkoToPandocAdapter().parse(rewriteObsidianImageEmbeds(content)));
            const remote = shape.images.filter((source) => /^[a-z][a-z0-9+.-]*:/i.test(source));
            const local = shape.images.filter((source) => !remote.includes(source));
            const missing = local.filter((source) => !source || !host.resolvesImage(source, notePath));
            const captured: string[] = [];
            const kept: string[] = [];
            const thirdParty = new Set(options.thirdPartyLanguages.map((language) => language.trim().toLowerCase()).filter(Boolean));
            const renderCounts = new Map<string, number>();
            const languages = new Set(['mermaid', ...thirdParty]);
            const handledStarts = new Set(handledBlocks.map(block => block.start));
            const capturable = (language: string) => options.captureRenderedBlocks && (language === 'mermaid'
                ? options.captureMermaid : thirdParty.has(language) && options.captureThirdPartyRenderers);
            const screenBlocks = scanRenderableBlocks(stripped, { languages, includeSvgFiles: false })
                .filter(block => !handledStarts.has(block.start));
            for (const block of screenBlocks) {
                renderCounts.set(block.hint, (renderCounts.get(block.hint) ?? 0) + 1);
            }
            for (const [language, count] of renderCounts) {
                (capturable(language) ? captured : kept).push(L({ ko: `${language} ${count}개`, en: `${language} ${count}` }));
            }
            const omitted = screenBlocks.filter(block => capturable(block.hint));
            const trialBlocks = [
                ...drawable,
                ...legacyStatic.map(block => ({ block, width: 1000, height: 600, title: sourceChartTitle('chart-hands-static', block.source) })),
                ...omitted.map(block => ({ block, width: 1, height: 1 })),
            ];

            // The converter only writes files, so the trial output goes to the OS temp folder and is removed.
            signal?.throwIfAborted();
            const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hwpx-export-check-'));
            let bytes = 0;
            let failure = '';
            let report: ConversionReport | undefined;
            let usedTemplateSha256: string | null = null;
            let inspection: TemplateInspection | undefined;
            let inspectionError: string | undefined;
            let inspectedFrozenTemplate = false;
            let identity: ReturnType<typeof preflightIdentity> | null = null;
            let selectionSummary: SelectionSummary | null = null;
            let pageEstimate: PageEstimate | null = null;
            try {
                const outputFile = path.join(workDir, 'check.hwpx');
                const noteIdentity = note.sha256 !== undefined && note.sizeBytes !== undefined
                    ? { sha256: note.sha256, sizeBytes: note.sizeBytes } : undefined;
                const pictures = trialBlocks.length || answered?.rows.length ? trialPictures(stripped, trialBlocks) : undefined;
                if (pictures && answered?.rows.length && host.answerQueries)
                    pictures.markdown = (await host.answerQueries(pictures.markdown, notePath, answers, signal)).markdown;
                const conversion = await host.convert(note.markdown, notePath, template, outputFile, signal, noteIdentity, undefined, pictures);
                if (conversion && 'templateSha256' in conversion) {
                    report = conversion.report;
                    usedTemplateSha256 = conversion.templateSha256;
                    inspection = conversion.inspection;
                    inspectionError = conversion.inspectionError;
                    inspectedFrozenTemplate = true;
                    identity = preflightIdentity({ pluginId: host.id, pluginVersion: host.version, notePath,
                        noteSha256: note.sha256, templatePath: template, templateSha256: usedTemplateSha256,
                        artifactId: conversion.artifactId, configDigest: conversion.configDigest,
                        inputDependencies: conversion.inputDependencies });
                    selectionSummary = safeSelectionSummary(conversion.selectionSummary);
                } else {
                    report = conversion ?? undefined;
                }
                bytes = fs.statSync(outputFile).size;
                pageEstimate = await readPageEstimate(outputFile);
                signal?.throwIfAborted();
            } catch (error) {
                signal?.throwIfAborted();
                failure = error instanceof Error ? error.message : String(error);
            } finally {
                fs.rmSync(workDir, { recursive: true, force: true });
            }
            const preflightReport = new ConversionReportCollector();
            preflightReport.merge(captureReport(rest, options, { failures: [], contractViolation: false }));
            if (unboundCapture) preflightReport.add('render_capture_unbound', L({ ko: '타사 렌더 입력을 결속할 수 없어 에이전트 저장 준비가 차단됩니다', en: "Agent save preparation is blocked because third-party rendering inputs cannot be bound" }));
            if (report) preflightReport.merge(report);
            if (answered) preflightReport.merge(queryReport(answered));
            report = preflightReport.toJSON();
            const key = pageKey(notePath, template), before = pageChecks.get(key), hash = note.sha256 ?? sha256(note.markdown);
            const limit = askedLimit ?? before?.limit, tooLong = !!pageEstimate && overLimit(pageEstimate, limit ?? 1, omitted.length > 0);
            // A note that cannot be saved for another reason was not told to be cut.
            const cuts = !tooLong ? undefined : !agentExportBlocked ? oneMoreCut(before, limit, hash) : cutsAsked(before, limit) ? before?.cuts : undefined, enough = !!cuts && cuts.count > MOST_CUTS;
            const limited = limit === undefined ? { cuts, chat: before?.chat } : { limit, cuts, paused: before?.paused, ...(askedLimit === undefined ? { chat: before?.chat } : {}) };
            if (agentExportBlocked) {
                // A chart that blocks saving was measured as code; the check before it still counts.
                if (pageEstimate && pageEstimate.fill.length > 1) rememberPages(key, hash, before?.estimate ?? pageEstimate, before?.pauses, true, limited);
            } else {
                const cut = !!before && !!pageEstimate && (before.hash === hash ? before.cut : shortenedButOver(before.estimate, pageEstimate, before.cut || before.pauses > 0));
                rememberPages(key, hash, pageEstimate, cut || limit !== undefined ? before?.pauses : 0, cut, limited);
            }

            // Template typos silently fall back, so they are worth an agent's attention.
            if (!inspectedFrozenTemplate) {
                try {
                    inspection = await host.inspectTemplate?.(template);
                } catch (error) {
                    inspectionError = inspectionFailureReason(error);
                }
            }
            const typos = (inspection?.unknownMarkers ?? []).filter((item) => item.suggestion);

            const headings = shape.headings.map((count, index) => (count ? `H${index + 1} ${count}` : '')).filter(Boolean).join(', ');
            const codeBlocks = [...shape.codeLanguages.values()].reduce((sum, count) => sum + count, 0);
            const outputPath = host.outputPath(notePath);
            const { titleFromHeading, typedHeadingNumbersOmitted = 0 } = report;
            const titlePreview = titleFromHeading === undefined ? undefined : [...titleFromHeading].slice(0, 100).join('');
            const chartNotes = chartBlocks ? [
                ...(drawable.length ? [L({ ko: `- 저장할 때 차트 ${drawable.length}개를 그린다. 이 점검에서는 그리지 않았다.`,
                    en: `- Charts to render when saving: ${drawable.length}. This check did not render them.` })] : []),
                ...chartBlocks.flatMap(chart => {
                    const reason = chart.ok ? chart.slip : chart.reason;
                    if (reason === undefined) return [];
                    const location = chartBlockLocation(chart, reason);
                    return [blocksSaving(chart)
                        ? L({ ko: `- ${chart.language} ${location}: 저장이 차단된다.`, en: `- ${chart.language} at ${location}: blocks saving.` })
                        : L({ ko: `- ${chart.language} ${location}: 코드 글자로 남는다.`, en: `- ${chart.language} at ${location}: stays as code.` })];
                }),
            ] : [];
            const notes = [
                ...(inspectionError ? [L({ ko: `- 템플릿을 검사하지 못함: ${inspectionError}`, en: `- Template inspection failed: ${inspectionError}` })] : []),
                ...templateWarnings.map((warning) => '- ' + warning.message),
                ...(missing.length ? [L({ ko: `- 그림 ${missing.length}개를 찾지 못했거나 넣을 수 없는 형식이라 글자로 대체된다: ${listed(missing.map((source) => source || '(경로 없음)'))}`, en: `- Images: ${missing.length} missing or in an unsupported format will be replaced with text: ${listed(missing.map((source) => source || "(no path)"))}` })] : []),
                ...(remote.length ? [L({ ko: `- 원격 그림 ${remote.length}개는 넣지 않고 글자로 대체된다: ${listed(remote)}`, en: `- Remote images: ${remote.length} will be replaced with text instead of embedded: ${listed(remote)}` })] : []),
                ...(captured.length ? [L({ ko: `- 일반 내보내기에서 그림 캡처를 시도한다(이 점검에서는 캡처와 성공 여부를 확인하지 않았다): ${captured.join(', ')}`, en: `- Normal export will attempt image capture (this check did not capture or verify its success): ${captured.join(', ')}` })] : []),
                ...chartNotes,
                ...(!chartBlocks && staticCount ? [L({ ko: `- 데이터 전용 차트 ${staticCount}개: 이 점검에서는 렌더링하지 않았다. ${staticAvailable === false ? 'Chart Hands 정적 렌더러가 없어 저장 준비가 차단된다.' : staticCount > 10 ? '10개 제한을 넘어 저장 준비가 차단된다.' : '저장 준비에서 Chart Hands 렌더링과 입력 검증이 필요하다.'}`, en: `- Data-only charts: ${staticCount}: not rendered during this check. ${staticAvailable === false ? "Save preparation is blocked because the Chart Hands static renderer is unavailable." : staticCount > 10 ? "Save preparation is blocked because the limit of 10 was exceeded." : "Save preparation requires Chart Hands rendering and input validation."}` })] : []),
                ...(kept.length ? [L({ ko: `- 캡처 설정이 꺼져 있어 코드 글자 그대로 들어간다: ${kept.join(', ')}`, en: `- Capture is disabled, so the code will be included as literal text: ${kept.join(', ')}` })] : []),
                ...(shape.rawHtml ? [L({ ko: `- HTML 블록 ${shape.rawHtml}개: 표(<table>) 외의 HTML은 그대로 변환되지 않을 수 있다`, en: `- HTML blocks: ${shape.rawHtml}: HTML other than tables (<table>) may not be converted as written` })] : []),
                ...(host.exists(outputPath) ? [L({ ko: '- 이 경로에 이미 파일이 있다. export_note는 덮어쓰지 않으므로 outputPath를 다르게 준다', en: "- A file already exists at this path. export_note never overwrites; specify a different outputPath" })] : []),
                // Image problems are already listed above from the note itself.
                ...warningLines(report, ['image_missing', 'image_remote', ...(kept.length ? ['render_capture_disabled'] : [])]),
                ...(typos.length
                    ? [L({ ko: `- 템플릿에 오타로 보이는 marker가 있어 그 서식이 적용되지 않는다: ${listed(typos.map((item) => `${item.marker}→${item.suggestion}`))}`, en: `- The template contains markers that appear to be typos, so their formatting will not be applied: ${listed(typos.map((item) => `${item.marker}→${item.suggestion}`))}` })]
                    : []),
            ];
            const lines = [
                // Naming export_note here would send the caller into a save that cannot succeed.
                failure
                    ? L({ ko: '점검만 했습니다. 이대로는 변환되지 않아 파일을 만들 수 없습니다. 아래 까닭을 먼저 고치고 check_export로 다시 확인하세요.',
                        en: 'This was only a check. The note does not convert as it is, so no file can be created. First correct the reason below, and then check again with check_export.' })
                    : agentExportBlocked
                    ? L({ ko: '점검만 했습니다. 이대로는 저장이 차단되어 파일을 만들 수 없습니다. 아래 주의의 까닭을 먼저 해결하고 check_export로 다시 확인하세요.',
                        en: 'This was only a check. Saving is blocked as it is, so no file can be created. First resolve the reason under the cautions below, and then check again with check_export.' })
                    : pageEstimate && limit !== undefined
                    ? enough
                        ? L({ ko: `점검만 했습니다. 파일은 아직 만들지 않았습니다. 여러 번 줄였지만 예상 분량이 아직 정한 분량(max_pages ${limit}쪽)을 넘거나 넘을 수 있습니다. 더 줄이지 말고 지금 이 노트로 export_note를 호출해 파일을 만드세요. 그대로 저장됩니다. 답에는 예상 쪽수를 알리세요. 남은 쪽수는 사용자가 한글에서 줄입니다.`,
                            en: `This was only a check. No file has been created yet. After several cuts the estimated length is still over the length that was set (max_pages ${limit}) or may run over it. Do not cut further: call export_note with this note now to create the file. It will be saved as it is. Tell the user the estimated length. The user shortens the rest in Hangul.` })
                        : tooLong
                        ? L({ ko: `점검만 했습니다. 파일은 아직 만들지 않았습니다. 예상 분량이 정한 분량(max_pages ${limit}쪽)을 넘거나 넘을 수 있습니다. 노트를 그에 맞게 줄이고, 그다음 export_note를 호출하세요.`,
                            en: `This was only a check. No file has been created yet. The estimated length is over the length that was set (max_pages ${limit}) or may run over it. Cut the note to fit, and then call export_note.` })
                        : L({ ko: `점검만 했습니다. 파일은 아직 만들지 않았습니다. 예상 분량이 정한 분량(max_pages ${limit}쪽)에 듭니다. 만들려면 export_note를 호출하세요.`,
                            en: `This was only a check. No file has been created yet. The estimated length is within the length that was set (max_pages ${limit}). Call export_note to create the file.` })
                    : enough
                    ? L({ ko: '점검만 했습니다. 파일은 아직 만들지 않았습니다. 사용자가 분량(예: 한 장, 1쪽)을 정했더라도 더 줄이지 말고 지금 이 노트로 export_note를 호출해 파일을 만드세요. 그대로 저장됩니다. 답에는 예상 쪽수를 알리세요. 남은 쪽수는 사용자가 한글에서 줄입니다.',
                        en: 'This was only a check. No file has been created yet. Even if the user set a length (for example one page), do not cut further: call export_note with this note now to create the file. It will be saved as it is. Tell the user the estimated length. The user shortens the rest in Hangul.' })
                    : pageEstimate && pageEstimate.fill.length > 1
                    // "To create it, call export_note" would read as the next step even when the user asked for one page.
                    ? L({ ko: '점검만 했습니다. 파일은 아직 만들지 않았습니다. 사용자가 분량(예: 한 장, 1쪽)을 정했으면 아래 예상 분량이 그에 맞을 때까지 노트를 고치고, 그다음 export_note를 max_pages와 함께 호출하세요.',
                        en: 'This was only a check. No file has been created yet. If the user set a length (for example one page), edit the note until the estimated length below meets it, and then call export_note with max_pages.' })
                    : pageEstimate && omitted.length === 0 && mayRunOver(pageEstimate)
                    ? L({ ko: '점검만 했습니다. 파일은 아직 만들지 않았습니다. 사용자가 분량(예: 한 장, 1쪽)을 정했으면 마지막 쪽이 거의 차서 넘칠 수 있으니 노트를 두 줄쯤 더 줄이고, 그다음 export_note를 호출하세요.',
                        en: 'This was only a check. No file has been created yet. If the user set a length (for example one page), the last page is almost full and may run over, so cut about two more lines from the note, and then call export_note.' })
                    : L({ ko: '점검만 했습니다. 파일은 아직 만들지 않았습니다. 만들려면 export_note를 호출하세요.', en: 'This was only a check. No file has been created yet. Call export_note to create it.' }),
                L({ ko: `노트 ${notePath} → 내보내면 ${outputPath} (템플릿 ${template}${loadedTemplate.source !== 'default' ? '' : host.defaultTemplate?.() ? ', 설정의 기본 템플릿' : templates.length > 1 ? `, 템플릿 ${templates.length}개 중 첫 번째로 시험` : ''})`, en: `Note ${notePath} → export to ${outputPath} (template ${template}${loadedTemplate.source !== 'default' ? '' : host.defaultTemplate?.() ? ', the default in the settings' : templates.length > 1 ? `, templates: ${templates.length}; testing with the first` : ''})` }),
                failure
                    ? L({ ko: `변환 시험: 실패 — ${failure}`, en: `Trial conversion: failed — ${failure}` })
                    : L({ ko: `변환 시험: 성공 · HWPX ${bytes.toLocaleString('en-US')}바이트 (Vault에는 아무것도 만들지 않았다)`, en: `Trial conversion: succeeded · HWPX ${bytes.toLocaleString('en-US')} bytes (nothing was created in the Vault)` }),
                L({ ko: `구성: 제목 ${shape.headings.reduce((sum, count) => sum + count, 0)}${headings ? `(${headings})` : ''} · 문단 ${shape.paragraphs} · 표 ${shape.tables} · 목록 ${shape.lists} · 인용 ${shape.quotes} · 코드 블록 ${codeBlocks} · 그림 ${shape.images.length}`, en: `Structure: headings ${shape.headings.reduce((sum, count) => sum + count, 0)}${headings ? `(${headings})` : ''} · Paragraphs ${shape.paragraphs} · Tables ${shape.tables} · Lists ${shape.lists} · Quotes ${shape.quotes} · Code blocks ${codeBlocks} · Images ${shape.images.length}` }),
                ...(pageEstimate ? [describePageEstimate(pageEstimate, omitted.length, locale, enough ? Infinity : limit, textSections(pageEstimate.written ?? [], shape.headingTexts, locale))] : []),
                ...queryResultLines(report.queryResults, locale).map((line) => `- ${line}`),
                ...(titlePreview === undefined ? [] : [L({ ko: `- 노트의 첫 제목을 서식의 제목 칸에 넣고 본문에는 쓰지 않는다: ${titlePreview}`, en: `- The note's first heading fills the template's title box and is not repeated in the body: ${titlePreview}` })]),
                ...(typedHeadingNumbersOmitted > 0 ? [L({
                    ko: `- 서식이 제목에 번호를 매기므로, 노트의 제목 ${typedHeadingNumbersOmitted}개 앞에 적은 번호는 빼고 넣는다.`,
                    en: typedHeadingNumbersOmitted === 1
                        ? '- The template numbers headings, so the number typed at the start of 1 heading is left out.'
                        : `- The template numbers headings, so the numbers typed at the start of ${typedHeadingNumbersOmitted} headings are left out.`,
                })] : []),
                ...(notes.length ? [L({ ko: '주의:', en: "Cautions:" }), ...notes] : [L({ ko: '주의할 점을 찾지 못했다.', en: "No issues found." })]),
            ];
            return {
                content: [{ type: 'text', text: lines.join('\n') }],
                structuredContent: {
                    converts: !failure,
                    estimatedPages: pageEstimate ? { pages: pageEstimate.fill.length, lastPageFill: Math.round(pageEstimate.fill[pageEstimate.fill.length - 1] * 100) / 100 } : null,
                    agentExportBlocked,
                    staticCharts: { count: staticCount, rendererAvailable: staticAvailable },
                    ...(chartBlocks ? { blocks: chartBlocks.slice(0, MAX_CHART_BLOCKS).map(({ block, ...chart }) => {
                        if (!chart.ok) return chart;
                        const { width, height, ...status } = chart;
                        return status;
                    }) } : {}),
                    noteSha256: shortHash(note.sha256),
                    templateSha256: shortHash(usedTemplateSha256),
                    conversionFingerprint: identity?.conversionFingerprint ?? null,
                    usedInputs: identity?.usedInputs ?? null,
                    selectionSummary,
                    ...(titleFromHeading === undefined ? {} : { titleFromHeading }),
                    ...(typedHeadingNumbersOmitted > 0 ? { typedHeadingNumbersOmitted } : {}),
                    outputPath,
                    template,
                    tables: shape.tables,
                    images: shape.images.length,
                    missingImages: missing.length,
                    remoteImages: remote.length,
                    warnings: [...templateWarnings, ...(inspectionError ? [{ code: 'template_inspection_failed', message: L({ ko: `템플릿을 검사하지 못함: ${inspectionError}`, en: `Template inspection failed: ${inspectionError}` }) }] : []), ...warningsJson(report)],
                    templateTypos: typos.map((item) => ({ marker: item.marker, suggestion: item.suggestion ?? '' })),
                },
                _meta: { 'dev.agentinterop/resource': { path: notePath } },
            };
        },
        async export_note(): Promise<AgentToolResult> {
            throw new ToolError('INVALID_ARGUMENT', L({ ko: 'export_note는 host의 저장 승인 절차(commit)로만 실행된다.', en: "export_note runs only through the host's save approval pipeline (commit)." }));
        },
    };

    return {
        protocol: 'agentinterop',
        protocolVersion: 1,
        async describe() {
            return descriptor;
        },
        describeAssets() {
            if (disposed) throw new ToolError('DISPOSED', L({ ko: '플러그인이 종료됐다.', en: "The plugin has been disposed." }));
            return describeAgentAssets();
        },
        readAsset(request: unknown) {
            if (disposed) throw new ToolError('DISPOSED', L({ ko: '플러그인이 종료됐다.', en: "The plugin has been disposed." }));
            return readAgentAsset(request);
        },
        resolveTarget,
        commit,
        async callTool(name, args, ctx) {
            try {
                if (disposed) throw new ToolError('DISPOSED', L({ ko: '플러그인이 종료됐다.', en: "The plugin has been disposed." }));
                const handler = Object.prototype.hasOwnProperty.call(handlers, name) ? handlers[name] : undefined;
                if (!handler) throw new ToolError('UNKNOWN_TOOL', L({ ko: `알 수 없는 도구다: ${name}`, en: `Unknown tool: ${name}` }));
                const result = await handler(args ?? {}, ctx?.signal);
                if (ctx?.signal?.aborted) throw new ToolError('CANCELLED', L({ ko: '호출이 취소됐다.', en: "The call was cancelled." }));
                return result;
            } catch (error) {
                const actual = ctx?.signal?.aborted ? new ToolError('CANCELLED', L({ ko: '호출이 취소됐다.', en: "The call was cancelled." })) : error instanceof RetiredRecordError || error instanceof DialectError ? new DeriveProviderError('INVALID_ARGUMENT', error.message, error.details) : error;
                const known = actual instanceof ToolError || actual instanceof DeriveProviderError;
                const code = known ? actual.code : 'INTERNAL';
                const retryable = actual instanceof ToolError && actual.retryable;
                return {
                    isError: true,
                    content: [{ type: 'text', text: known ? actual.message : L({ ko: `도구 실행 중 오류: ${actual instanceof Error ? actual.message : String(actual)}`, en: `Error executing tool: ${actual instanceof Error ? actual.message : String(actual)}` }) }],
                    structuredContent: { code, retryable, ...(actual instanceof DeriveProviderError && actual.details ? { details: actual.details } : {}) },
                    _meta: { 'dev.agentinterop/error': { code, retryable, ...(actual instanceof DeriveProviderError && actual.details ? { details: actual.details } : {}) } },
                };
            }
        },
        dispose() {
            disposed = true;
            prepared.clear();
            pageChecks.clear();
            ownOutputs.clear();
        },
    };
}
