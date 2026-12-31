import { readTemplateMode } from '../src/template-derive/templateMetadata';
import { preExportCheck, preExportDecision } from './preExportCheck';
import { PreExportModal } from './preExportModal';
import { MarkdownToHwpx } from '../src/markdownToHwpx';
import { L, getLocale, initLocale } from '../src/locale';
import { agentSkillNames, hostSkillSupport } from './agentSkills';
import { loadNoteTemplate, preferredTemplatePaths, assertVaultRealPath, hasNormalizedDiskPath, templateDerivedMode, TEMPLATE_MAX_BYTES, type TemplateLoaderHost } from './templateLoader';
import type { InputDependency } from './deriveProvider';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createHash } from 'crypto';
import { frozenPreflight } from './frozenPreflight';
import { PREFLIGHT_MAX_FILE_BYTES, readBoundedPreflightInput } from './preflightTemplate';
import {
    App,
    type Editor,
    FileView,
    FuzzySuggestModal,
    type MarkdownFileInfo,
    type MarkdownView,
    Menu,
    Modal,
    Notice,
    Plugin,
    PluginSettingTab,
    Setting,
    type SettingDefinitionItem,
    TAbstractFile,
    TFile,
    TFolder,
    type WorkspaceLeaf,
    normalizePath,
    FileSystemAdapter,
    moment,
} from 'obsidian';
import { convertString } from '../src/converterApi';
import { ObservedBlockRecorder } from '../src/observedBlockIndex';
import { ConversionConfig } from '../src/config';
import { ConversionReportCollector, summarizeReport, type ConversionReport } from '../src/conversionReport';
import { captureReport, disabledCaptureLanguages, summarizeDisabledCaptureLanguages, type DisabledCapture, type CaptureFailure } from './captureReport';
import { inspectTemplate, type TemplateInspection } from '../src/templateInspector';
import { TemplateFieldsCache, TemplateFileCache } from './templateFieldsCache';
import { measureOnePageText } from './onePageText';
import { describeTemplateGuide } from './templateGuide';
import { stripObsidianComments } from '../src/obsidianComments';
import {
    isSupportedEmbeddedImagePath,
    rewriteObsidianImageEmbeds,
} from '../src/obsidianImageEmbeds';
import { findAvailableOutputPath } from './outputPath';
import { captureRenderableBlocks } from './svgCapture';
import { hasUnboundThirdPartyCapture } from './agentCaptureGuard';
import { captureStaticCharts, STATIC_CHART_API } from './staticChartCapture';
import { answerAllowedQueryBlocks, dataviewApi, queryReport, type QueryAnswer } from './queryBlocks';
import { hasAiPrivateNote } from './aiPrivateNotes';
import { assertChartBlocksExportable, blockImageApi, chartCaptureSuggestions, drawChartBlocks, inspectChartBlocks } from './chartBlocks';
import { blankRenderableBlocks } from '../src/renderableBlocks';
import {
    AGENT_CAPABILITY_PROVIDER,
    PROVIDERS_CHANGED_EVENT,
    createAgentProvider,
    type AgentCapabilityProvider,
} from './agentProvider';
import bundledTemplates, { guide } from 'virtual:bundled-templates';
import { storedCandidates, storedPath } from '../src/storedFormats';

// Where "Install bundled templates" writes when no template folder has been chosen.
const DEFAULT_TEMPLATE_FOLDER = 'HWPX templates';
// When this plugin is enabled, a single-note export opens in its editor instead of the OS default app.
const HWP_HANDS_PLUGIN_ID = 'hwp-hands';

function exportWithTemplateMenuTitle(): string {
    return L({ ko: 'HWPX로 내보내기 (템플릿 선택)', en: 'Export to HWPX (choose template)' });
}

function installBundledTemplatesCommandName(): string {
    return L({ ko: '동봉 템플릿 설치', en: 'Install bundled templates' });
}

function templateFolderDescription(templateCount: number): string {
    return L({
        ko: `내보낼 때 선택할 HWPX 템플릿이 들어 있는 폴더입니다. 이 폴더에서 쓸 수 있는 HWPX 템플릿: ${templateCount}개`,
        en: `Choose the vault folder containing the HWPX templates offered during export. HWPX templates available in this folder: ${templateCount}`,
    });
}

type OutputMode = 'same_as_source' | 'fixed_folder';
type NamingPattern = '{basename}.hwpx' | '{basename}-{yyyyMMdd}.hwpx';

interface HWPXExporterSettings {
    templateFolderPath: string;
    /** Vault path of the template used when nothing else names one; empty: the first by name. */
    defaultTemplate: string;
    outputMode: OutputMode;
    fixedOutputFolder: string;
    namingPattern: NamingPattern;
    appendSequenceOnConflict: boolean;
    pageBreakBeforeH1: boolean;
    spaceBeforeAsEmptyParagraph: boolean;
    maxInputFileSizeMb: number;
    maxTemplateFileSizeMb: number;
    maxNestingDepth: number;
    maxImageCount: number;
    captureRenderedBlocks: boolean;
    captureSvgFiles: boolean;
    captureMermaid: boolean;
    captureThirdPartyRenderers: boolean;
    thirdPartyLanguages: string[];
    captureExcalidraw: boolean;
    rasterScale: number;
    captureWidthPx: number;
    captureTimeoutMs: number;
    captureTotalTimeoutMs: number;
    maxCaptureBlocks: number;
    forceLightThemeOnCapture: boolean;
    forceLightThemeAggressive: boolean;
    mermaidDisableHtmlLabels: boolean;
    allowForeignObject: boolean;
    useNativeImageSize: boolean;
}

const DEFAULT_SETTINGS: HWPXExporterSettings = {
    templateFolderPath: '',
    defaultTemplate: '',
    outputMode: 'same_as_source',
    fixedOutputFolder: 'exports/hwpx',
    namingPattern: '{basename}.hwpx',
    appendSequenceOnConflict: true,
    pageBreakBeforeH1: true,
    spaceBeforeAsEmptyParagraph: false,
    maxInputFileSizeMb: 50,
    maxTemplateFileSizeMb: 50,
    maxNestingDepth: 20,
    maxImageCount: 500,
    captureRenderedBlocks: true,
    captureSvgFiles: true,
    captureMermaid: true,
    captureThirdPartyRenderers: false,
    thirdPartyLanguages: ['chart', 'plantuml', 'graphviz', 'timeline', 'plotly'],
    captureExcalidraw: false,
    rasterScale: 2,
    captureWidthPx: 0,
    captureTimeoutMs: 8000,
    captureTotalTimeoutMs: 60000,
    maxCaptureBlocks: 50,
    forceLightThemeOnCapture: true,
    forceLightThemeAggressive: false,
    mermaidDisableHtmlLabels: true,
    allowForeignObject: false,
    useNativeImageSize: true,
};

abstract class AwaitableFuzzyModal<T> extends FuzzySuggestModal<T> {
    private resolver: ((value: T | null) => void) | null = null;
    private settled = false;

    openAndGetValue(): Promise<T | null> {
        this.settled = false;
        return new Promise<T | null>((resolve) => {
            this.resolver = resolve;
            this.open();
        });
    }

    protected resolveWith(value: T | null): void {
        if (this.settled) {
            return;
        }
        this.settled = true;
        this.resolver?.(value);
        this.resolver = null;
    }

    onClose(): void {
        super.onClose();
        window.setTimeout(() => this.resolveWith(null), 0);
    }
}

class FolderSuggestModal extends AwaitableFuzzyModal<TFolder> {
    constructor(app: App, private readonly folders: TFolder[]) {
        super(app);
        this.setPlaceholder(L({ ko: '내보낼 폴더를 선택하세요', en: 'Select folder to export' }));
    }

    getItems(): TFolder[] {
        return this.folders;
    }

    getItemText(item: TFolder): string {
        return item.path.length > 0 ? item.path : L({ ko: '/ (Vault 최상위)', en: '/ (Vault root)' });
    }

    onChooseItem(item: TFolder): void {
        this.resolveWith(item);
        this.close();
    }
}

class TemplateSuggestModal extends AwaitableFuzzyModal<TFile> {
    constructor(app: App, private readonly files: TFile[]) {
        super(app);
        this.setPlaceholder(L({ ko: '.hwpx 템플릿을 선택하세요', en: 'Select .hwpx template' }));
    }

    getItems(): TFile[] {
        return this.files;
    }

    getItemText(item: TFile): string {
        return item.path;
    }

    onChooseItem(item: TFile): void {
        this.resolveWith(item);
        this.close();
    }
}

/** Shows what a template defines and what will fall back (src/templateInspector.ts). */
class TemplateInspectionModal extends Modal {
    constructor(app: App, private readonly templatePath: string, private readonly inspection: TemplateInspection) {
        super(app);
    }

    onOpen(): void {
        const { contentEl } = this;
        const { markers, unknownMarkers, fallbacks, warnings } = this.inspection;
        contentEl.createEl('h2', { text: L({ ko: `템플릿 검사: ${this.templatePath}`, en: `Template inspection: ${this.templatePath}` }) });

        contentEl.createEl('h3', { text: L({ ko: `오타로 보이거나 읽지 않는 marker (${unknownMarkers.length})`, en: `Markers that appear to be typos or are not read (${unknownMarkers.length})` }) });
        if (unknownMarkers.length === 0) {
            contentEl.createEl('p', { text: L({ ko: '없음', en: "None" }) });
        } else {
            const list = contentEl.createEl('ul');
            for (const item of unknownMarkers) {
                list.createEl('li', {
                    text: item.suggestion
                        ? `${item.marker} → ${item.suggestion}?`
                        : L({ ko: `${item.marker}: 변환기가 읽지 않는 글자다${item.marker === '{{title}}' ? '({{title}}은 노트 본문에서만 바뀐다)' : ''}`, en: `${item.marker}: text the converter does not read${item.marker === '{{title}}' ? " ({{title}} is replaced only in the note body)" : ''}` }),
                });
            }
        }

        if (warnings.length > 0) {
            contentEl.createEl('h3', { text: L({ ko: '불러오면서 생긴 문제', en: "Problems found while loading" }) });
            const list = contentEl.createEl('ul');
            for (const warning of warnings) {
                list.createEl('li', { text: `${warning.message}: ${warning.examples.join(', ')}` });
            }
        }

        contentEl.createEl('h3', { text: L({ ko: `없어서 기본 모양으로 그리는 요소 (${fallbacks.length})`, en: `Elements using default formatting because their markers are missing (${fallbacks.length})` }) });
        const fallbackList = contentEl.createEl('ul');
        for (const item of fallbacks) {
            fallbackList.createEl('li', { text: `${item.marker}: ${item.behavior}` });
        }

        contentEl.createEl('h3', { text: L({ ko: `인식한 marker (${markers.length})`, en: `Recognized markers (${markers.length})` }) });
        const table = contentEl.createEl('table');
        const head = table.createEl('tr');
        for (const label of ['marker', L({ ko: '종류', en: "Kind" }), L({ ko: '문단 모양', en: "Paragraph style" }), L({ ko: '글자 모양', en: "Character style" })]) head.createEl('th', { text: label });
        for (const marker of markers) {
            const row = table.createEl('tr');
            row.createEl('td', { text: marker.marker });
            row.createEl('td', { text: marker.mode ? `${marker.kind} (${marker.mode})` : marker.kind });
            row.createEl('td', { text: marker.paraPrIDRef });
            row.createEl('td', { text: marker.charPrIDRef });
        }
    }

    onClose(): void {
        this.contentEl.empty();
    }
}

export default class HWPXExporterPlugin extends Plugin {
    settings: HWPXExporterSettings = { ...DEFAULT_SETTINGS };
    private preExportRemembered = new Set<string>();
    private preExportTemplates = new Map<string, { mtime: number; size: number; inspection: TemplateInspection }>();
    private templateFieldsCache = new TemplateFieldsCache();
    private onePageTextCache = new TemplateFileCache((bytes) => measureOnePageText(bytes, getLocale()));
    private templateGuideCache = this.newTemplateGuideCache();
    private agentProvider?: AgentCapabilityProvider;
    private settingTab?: HWPXExporterSettingTab;

    async onload(): Promise<void> {
        initLocale(() => moment.locale());
        // No saved settings means a fresh install: put the templates and the guide in the vault
        // once, so the first export has something to choose from.
        const firstRun = (await this.loadData()) === null;
        await this.loadSettings();
        if (firstRun) this.app.workspace.onLayoutReady(() => void this.installBundledTemplates());
        this.exposeAgentProvider();

        this.addCommand({
            id: 'export-current-note-to-hwpx',
            name: L({ ko: '현재 노트를 HWPX로 내보내기', en: 'Export current note to HWPX' }),
            checkCallback: (checking) => {
                const file = this.app.workspace.getActiveFile();
                if (!file || file.extension.toLowerCase() !== 'md') {
                    return false;
                }
                if (!checking) {
                    void this.exportCurrentNote();
                }
                return true;
            },
        });

        this.addCommand({
            id: 'export-current-note-with-template',
            name: L({ ko: '현재 노트를 HWPX로 내보내기 (템플릿 선택)', en: 'Export current note to HWPX (choose template)' }),
            checkCallback: (checking) => {
                const file = this.app.workspace.getActiveFile();
                if (!file || file.extension.toLowerCase() !== 'md') {
                    return false;
                }
                if (!checking) {
                    void this.exportCurrentNoteWithTemplate();
                }
                return true;
            },
        });

        this.addCommand({
            id: 'inspect-hwpx-template',
            name: L({ ko: 'HWPX 템플릿 검사', en: 'Inspect HWPX template' }),
            callback: () => {
                void this.inspectTemplateFromPrompt();
            },
        });

        this.addCommand({
            id: 'install-bundled-templates',
            name: installBundledTemplatesCommandName(),
            callback: () => {
                void this.installBundledTemplates();
            },
        });

        this.addCommand({
            id: 'export-folder-to-hwpx',
            name: L({ ko: '폴더를 HWPX로 내보내기', en: 'Export folder to HWPX' }),
            callback: () => {
                void this.exportFolderFromPrompt();
            },
        });

        this.registerEvent(
            this.app.workspace.on('file-menu', (menu: Menu, file: TAbstractFile) => {
                if (file instanceof TFile && file.extension.toLowerCase() === 'md') {
                    menu.addItem((item) => {
                        item.setTitle(exportWithTemplateMenuTitle())
                            .setIcon('file-output')
                            .onClick(() => void this.exportFileAfterTemplatePrompt(file));
                    });
                }

                if (file instanceof TFolder) {
                    menu.addItem((item) => {
                        item.setTitle(L({ ko: '폴더를 HWPX로 내보내기 (템플릿 선택)', en: 'Export folder to HWPX (choose template)' }))
                            .setIcon('folder-output')
                            .onClick(() => void this.exportFolderAfterTemplatePrompt(file));
                    });
                }
            })
        );

        this.registerEvent(
            this.app.workspace.on('editor-menu', (menu: Menu, _editor: Editor, view: MarkdownView | MarkdownFileInfo) => {
                const file = view.file;
                if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') return;
                menu.addItem((item) => {
                    item.setTitle(exportWithTemplateMenuTitle())
                        .setIcon('file-output')
                        .onClick(() => void this.exportFileAfterTemplatePrompt(file));
                });
            })
        );

        this.registerEvent(
            this.app.vault.on('rename', (file: TAbstractFile, oldPath: string) => {
                if (!oldPath || oldPath !== this.settings.defaultTemplate) return;
                this.settings.defaultTemplate = file.path;
                void this.saveSettings();
            })
        );

        this.settingTab = new HWPXExporterSettingTab(this.app, this);
        this.addSettingTab(this.settingTab);
    }

    onunload(): void {
        this.agentProvider?.dispose();
        this.agentProvider = undefined;
        delete (this as unknown as Record<symbol, unknown>)[AGENT_CAPABILITY_PROVIDER];
        this.app.workspace.trigger(PROVIDERS_CHANGED_EVENT);
    }

    /**
     * Self-exposed report tools (agentinterop v1). An agent host finds the provider under the
     * Symbol. Nothing here exports: the trial conversion writes only to the path it is given.
     */
    private exposeAgentProvider(): void {
        const noteFile = (notePath: string): TFile | null => {
            const file = this.app.vault.getAbstractFileByPath(normalizePath(notePath));
            return file instanceof TFile && file.extension.toLowerCase() === 'md' ? file : null;
        };
        const requireNote = (notePath: string): TFile => {
            const file = noteFile(notePath);
            if (!file) throw new Error(`Note not found: ${notePath}`);
            return file;
        };
        const fromTemplate = async <T>(cache: { retain(paths: ReadonlySet<string>): void; get(path: string): Promise<T> }, templatePath: string): Promise<T> => {
            cache.retain(new Set(this.getTemplateFilesInSelectedFolder().map((file) => this.resolveTemplateAbsolutePath(file.path))));
            return cache.get(this.resolveTemplateAbsolutePath(templatePath));
        };
        this.agentProvider = createAgentProvider({
            id: this.manifest.id,
            name: this.manifest.name,
            version: this.manifest.version,
            options: () => ({
                templateFolderPath: this.settings.templateFolderPath,
                outputMode: this.settings.outputMode,
                fixedOutputFolder: this.settings.fixedOutputFolder,
                namingPattern: this.settings.namingPattern,
                appendSequenceOnConflict: this.settings.appendSequenceOnConflict,
                pageBreakBeforeH1: this.settings.pageBreakBeforeH1,
                captureRenderedBlocks: this.settings.captureRenderedBlocks,
                captureMermaid: this.settings.captureMermaid,
                captureSvgFiles: this.settings.captureSvgFiles,
                captureThirdPartyRenderers: this.settings.captureThirdPartyRenderers,
                thirdPartyLanguages: [...this.settings.thirdPartyLanguages],
            }),
            templates: () => this.getTemplateFilesInSelectedFolder().map((file) => file.path),
            defaultTemplate: () => this.settings.defaultTemplate,
            resolveTemplateLink: (link, notePath) => this.app.metadataCache.getFirstLinkpathDest(link, notePath)?.path ?? null,
            assertTemplatePath: p => assertVaultRealPath(this.getFileSystemAdapter().getBasePath(), p),
            hasPathCollision: p => hasNormalizedDiskPath(this.getFileSystemAdapter().getBasePath(), p),
            staticChartAvailable: () => {
                const renderer = this.chartHandsPlugin()?.[STATIC_CHART_API];
                return renderer?.protocol === 'chart-hands-static' && renderer.version === 1 && typeof renderer.render === 'function';
            },
            chartBlocks: (markdown) => {
                const api = blockImageApi(this.chartHandsPlugin());
                return api ? inspectChartBlocks(markdown, api, this.settings) : null;
            },
            readNote: async (notePath) => {
                const file = noteFile(notePath);
                if (!file) return null;
                const absolute = path.join(this.getFileSystemAdapter().getBasePath(), file.path);
                const bytes = readBoundedPreflightInput(absolute, PREFLIGHT_MAX_FILE_BYTES);
                return { markdown: new TextDecoder('utf-8', { fatal: true }).decode(bytes), sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.byteLength };
            },
            outputPath: (notePath) => this.buildOutputVaultPath(requireNote(notePath)),
            exists: (vaultPath) => fs.existsSync(path.join(this.getFileSystemAdapter().getBasePath(), normalizePath(vaultPath))),
            resolvesImage: (source, notePath) => {
                const file = noteFile(notePath);
                return file !== null && this.resolveVaultImageAbsolutePath(source, file) !== null;
            },
            convert: async (markdown, notePath, templatePath, outputAbsolutePath, signal, noteIdentity, captureBlockIndex, trialPictures) => {
                const file = requireNote(notePath);
                const templateAbsolutePath = this.resolveTemplateAbsolutePath(templatePath);
                if (!fs.existsSync(templateAbsolutePath)) {
                    throw new Error(`Template not found: ${templatePath}`);
                }
                const vaultRoot = this.getFileSystemAdapter().getBasePath();
                return frozenPreflight({ markdown, noteAbsolutePath: path.join(vaultRoot, file.path),
                    templateAbsolutePath, outputAbsolutePath, vaultRoot, config: this.buildConversionConfig(), signal, noteIdentity, captureBlockIndex, trialPictures,
                    resolveImage: (source) => this.resolveVaultImageAbsolutePath(source, file) });
            },
            answerQueries: (markdown, notePath, answers, signal) => this.answerQueries(markdown, notePath, true, answers, signal),
            inspectTemplate: (templatePath) => inspectTemplate(this.resolveTemplateAbsolutePath(templatePath)),
            templateFields: (templatePath) => fromTemplate(this.templateFieldsCache, templatePath),
            onePageText: (templatePath) => fromTemplate(this.onePageTextCache, templatePath),
            templateGuide: (templatePath) => fromTemplate(this.templateGuideCache, templatePath),
            // export_note (commit effect): template identity, in-memory render, and the Vault write.
            templateHash: async (templatePath) => {
                const absolute = this.resolveTemplateAbsolutePath(templatePath);
                if (!fs.existsSync(absolute)) throw new Error(`Template not found: ${templatePath}`);
                if (!this.isListedTemplatePath(templatePath)) assertVaultRealPath(this.getFileSystemAdapter().getBasePath(), templatePath);
                return createHash('sha256').update(readBoundedPreflightInput(absolute, TEMPLATE_MAX_BYTES)).digest('hex');
            },
            render: (notePath, templatePath, signal, captureOutputAnchors, captureBlockIndex) => this.renderNoteBytes(requireNote(notePath), templatePath, signal, captureOutputAnchors, undefined, captureBlockIndex),
            renderDerived: async (notePath, samplePath, templateBytes, signal, captureOutputAnchors) => {
                const result = await this.renderNoteBytes(requireNote(notePath), samplePath, signal, captureOutputAnchors, templateBytes, true, true);
                if (!result.blockIndex) throw new Error('Derived output observations unavailable.');
                return { ...result, blockIndex: result.blockIndex };
            },
            missingFolders: (vaultPath) => {
                const parts = normalizePath(vaultPath).split('/').slice(0, -1);
                return parts
                    .map((_part, index) => parts.slice(0, index + 1).join('/'))
                    .filter((folder) => !this.app.vault.getAbstractFileByPath(folder));
            },
            writeNew: async (vaultPath, bytes, folders) => {
                for (const folder of folders) {
                    if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
                }
                // createBinary refuses an existing file, so a race cannot overwrite.
                await this.app.vault.createBinary(
                    normalizePath(vaultPath),
                    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
                );
            },
            replaceFile: async (vaultPath, bytes) => {
                const file = this.app.vault.getAbstractFileByPath(normalizePath(vaultPath));
                if (!(file instanceof TFile)) throw new Error(`File not found: ${vaultPath}`);
                await this.app.vault.modifyBinary(file, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
            },
            readBytes: async (vaultPath) => {
                const target = normalizePath(vaultPath);
                if (!(await this.app.vault.adapter.exists(target))) return null;
                return new Uint8Array(await this.app.vault.adapter.readBinary(target));
            },
            readBytesBounded: async (vaultPath, maxBytes) => {
                const target = normalizePath(vaultPath);
                if (!(await this.app.vault.adapter.exists(target))) return null;
                return readBoundedPreflightInput(path.join(this.getFileSystemAdapter().getBasePath(), target), maxBytes);
            },
        });
        Object.defineProperty(this, AGENT_CAPABILITY_PROVIDER, {
            value: this.agentProvider,
            configurable: true,
            enumerable: false,
            writable: false,
        });
        this.app.workspace.onLayoutReady(() => this.app.workspace.trigger(PROVIDERS_CHANGED_EVENT));
    }

    async loadSettings(): Promise<void> {
        const stored = (await this.loadData()) as Partial<HWPXExporterSettings> & {
            defaultTemplatePath?: string;
        } | null;
        const { defaultTemplatePath, ...currentSettings } = stored ?? {};
        this.settings = Object.assign({}, DEFAULT_SETTINGS, currentSettings);

        const configuredThirdPartyLanguages = Array.isArray(this.settings.thirdPartyLanguages)
            ? this.settings.thirdPartyLanguages
            : [];
        const normalizedThirdPartyLanguages = new Set(
            configuredThirdPartyLanguages
                .map((language) => language.trim().toLowerCase())
                .filter(Boolean)
        );
        let settingsChanged = false;
        for (const language of DEFAULT_SETTINGS.thirdPartyLanguages) {
            if (!normalizedThirdPartyLanguages.has(language)) {
                normalizedThirdPartyLanguages.add(language);
                settingsChanged = true;
            }
        }
        if (settingsChanged || configuredThirdPartyLanguages.length !== normalizedThirdPartyLanguages.size) {
            this.settings.thirdPartyLanguages = [...normalizedThirdPartyLanguages];
            await this.saveSettings();
        }

        if (stored?.templateFolderPath === undefined && defaultTemplatePath) {
            const legacyPath = normalizePath(defaultTemplatePath.trim().replace(/^[/\\]+/, ''));
            const lastSlash = legacyPath.lastIndexOf('/');
            this.settings.templateFolderPath = lastSlash >= 0 ? legacyPath.slice(0, lastSlash) : '';
            await this.saveSettings();
        }
    }

    async saveSettings(): Promise<void> {
        this.templateGuideCache = this.newTemplateGuideCache(); // page breaks before H1 and the like change what it says
        await this.saveData(this.settings);
    }

    private newTemplateGuideCache(): TemplateFileCache<string[] | null> {
        return new TemplateFileCache((bytes) => describeTemplateGuide(bytes, getLocale(), this.buildConversionConfig()));
    }

    private getFileSystemAdapter(): FileSystemAdapter {
        const adapter = this.app.vault.adapter;
        if (!(adapter instanceof FileSystemAdapter)) {
            throw new Error('HWPX Exporter currently supports desktop filesystem vaults only.');
        }
        return adapter;
    }

    private templateLoaderHost(): TemplateLoaderHost {
        const root = this.getFileSystemAdapter().getBasePath();
        return {
            templates: () => this.getTemplateFilesInSelectedFolder().map(f => f.path),
            defaultTemplate: () => this.settings.defaultTemplate,
            readNote: async p => ({ markdown: new TextDecoder('utf-8', { fatal: true }).decode(readBoundedPreflightInput(path.join(root, p), TEMPLATE_MAX_BYTES)) }),
            readBytes: async p => new Uint8Array(await this.app.vault.adapter.readBinary(p)),
            readBytesBounded: async (p, max) => readBoundedPreflightInput(path.join(root, p), max),
            resolveTemplateLink: (link, note) => this.app.metadataCache.getFirstLinkpathDest(link, note)?.path ?? null,
            assertTemplatePath: p => assertVaultRealPath(root, p),
        };
    }

    private resolveTemplateAbsolutePath(templatePath: string): string {
        const adapter = this.getFileSystemAdapter();
        const vaultRelativePath = normalizePath(templatePath.trim().replace(/^[/\\]+/, ''));
        return path.join(adapter.getBasePath(), vaultRelativePath);
    }

    private isListedTemplatePath(templatePath: string): boolean {
        const file = this.app.vault.getAbstractFileByPath(templatePath);
        return file instanceof TFile && this.getTemplateFilesInSelectedFolder().some(candidate => candidate.path === templatePath);
    }

    private buildOutputFilename(baseName: string): string {
        const safeBaseName = sanitizeFilename(baseName);
        if (this.settings.namingPattern === '{basename}-{yyyyMMdd}.hwpx') {
            return `${safeBaseName}-${formatDateYYYYMMDD(new Date())}.hwpx`;
        }
        return `${safeBaseName}.hwpx`;
    }

    private getOutputFolderPath(file: TFile): string {
        if (this.settings.outputMode === 'fixed_folder') {
            return normalizePath(this.settings.fixedOutputFolder.trim().replace(/^[/\\]+/, ''));
        }
        return file.parent ? file.parent.path : '';
    }

    private buildOutputVaultPath(file: TFile): string {
        const outputFolder = this.getOutputFolderPath(file);
        const outputName = this.buildOutputFilename(file.basename);
        const outputVaultPath = normalizePath(
            outputFolder.length > 0 ? `${outputFolder}/${outputName}` : outputName
        );
        if (!this.settings.appendSequenceOnConflict) {
            return outputVaultPath;
        }

        const adapter = this.getFileSystemAdapter();
        return findAvailableOutputPath(
            outputVaultPath,
            (candidatePath) => fs.existsSync(path.join(adapter.getBasePath(), candidatePath))
        );
    }

    private buildConversionConfig(): ConversionConfig {
        const overrides: Record<string, number | boolean> = {
            PAGE_BREAK_BEFORE_H1: this.settings.pageBreakBeforeH1,
            SPACE_BEFORE_AS_EMPTY_PARAGRAPH: this.settings.spaceBeforeAsEmptyParagraph,
            MAX_INPUT_FILE_SIZE: Math.max(1, this.settings.maxInputFileSizeMb) * 1024 * 1024,
            MAX_TEMPLATE_FILE_SIZE: Math.max(1, this.settings.maxTemplateFileSizeMb) * 1024 * 1024,
            MAX_NESTING_DEPTH: Math.max(1, this.settings.maxNestingDepth),
            MAX_IMAGE_COUNT: Math.max(1, this.settings.maxImageCount),
            USE_NATIVE_IMAGE_SIZE: this.settings.useNativeImageSize,
        };
        return Object.assign(new ConversionConfig(), overrides);
    }

    private resolveVaultImageAbsolutePath(source: string, sourceFile: TFile): string | null {
        let linkPath = source.split(/[?#]/, 1)[0];
        try {
            linkPath = decodeURIComponent(linkPath);
        } catch {
            // Keep the original link when it contains a malformed escape sequence.
        }
        if (!isSupportedEmbeddedImagePath(linkPath)) {
            return null;
        }

        const imageFile = this.app.metadataCache.getFirstLinkpathDest(linkPath, sourceFile.path);
        if (!imageFile || !isSupportedEmbeddedImagePath(imageFile.path)) {
            return null;
        }

        const adapter = this.getFileSystemAdapter();
        return path.join(adapter.getBasePath(), imageFile.path);
    }

    private async resolveVaultBinaryAsset(
        source: string,
        basePath: string,
        fallbackFile: TFile
    ): Promise<{ vaultPath: string; bytes: ArrayBuffer } | null> {
        let linkPath = source.split(/[?#]/, 1)[0].trim();
        try {
            linkPath = decodeURIComponent(linkPath);
        } catch {
            return null;
        }
        if (!linkPath || path.isAbsolute(linkPath) || linkPath.split(/[\\/]/).includes('..')) {
            return null;
        }
        const origin = basePath || fallbackFile.path;
        const file = this.app.metadataCache.getFirstLinkpathDest(linkPath, origin);
        if (!file) return null;
        const extension = file.extension.toLowerCase();
        if (!['svg', 'png', 'jpg', 'jpeg', 'gif', 'webp'].includes(extension)) return null;
        return { vaultPath: file.path, bytes: await this.app.vault.readBinary(file) };
    }

    private async exportSingleFile(
        file: TFile,
        templatePath: string | undefined,
        customOutputPath?: string
    ): Promise<{ outputPath: string; report: ConversionReport; disabledLanguages: DisabledCapture[]; captureFailures: CaptureFailure[] }> {
        if (templatePath === undefined) templatePath = (await loadNoteTemplate(this.templateLoaderHost(), file.path)).path;
        const outputVaultPath = customOutputPath ? normalizePath(customOutputPath) : this.buildOutputVaultPath(file);
        const outputAbsolutePath = path.join(this.getFileSystemAdapter().getBasePath(), outputVaultPath);
        fs.mkdirSync(path.dirname(outputAbsolutePath), { recursive: true });
        let disabledLanguages: DisabledCapture[] = [];
        let captureFailures: CaptureFailure[] = [];
        const report = await this.convertNote(file, templatePath, outputAbsolutePath, undefined, languages => { disabledLanguages = languages; }, failures => { captureFailures = failures; });
        return { outputPath: outputVaultPath, report, disabledLanguages, captureFailures };
    }

    /** Dataview results in place of their queries. */
    private answerQueries(markdown: string, notePath: string, forAgent: boolean, answers?: Map<string, QueryAnswer>, signal?: AbortSignal) {
        const plugins = (this.app as unknown as { plugins?: { getPlugin?(id: string): unknown; plugins?: Record<string, unknown> } }).plugins;
        const refused = () => forAgent
            && hasAiPrivateNote(this.app.vault.getMarkdownFiles().map((file) => file.path), Object.values(plugins?.plugins ?? {}));
        return answerAllowedQueryBlocks(markdown, notePath, dataviewApi(plugins?.getPlugin?.('dataview')), refused, answers, signal);
    }

    private chartHandsPlugin() {
        const plugins = (this.app as unknown as { plugins?: { getPlugin?(id: string): unknown } }).plugins;
        return plugins?.getPlugin?.('chart-hands') as { [STATIC_CHART_API]?: Parameters<typeof captureStaticCharts>[1] } | null | undefined;
    }

    /** Render capture + conversion of one note into an absolute output path. */
    private async convertNote(file: TFile, templatePath: string, outputAbsolutePath: string, frozen?: { signal?: AbortSignal; markdown: string; templateAbsolutePath: string; record(path: string, bytes: Uint8Array): void; selectionObserver?: ObservedBlockRecorder; splitRoleMarkerLines?: boolean }, onDisabledLanguages?: (languages: DisabledCapture[]) => void, onCaptureFailures?: (failures: CaptureFailure[]) => void): Promise<ConversionReport> {
        const adapter = this.getFileSystemAdapter();
        const templateAbsolutePath = frozen?.templateAbsolutePath ?? this.resolveTemplateAbsolutePath(templatePath);
        if (!fs.existsSync(templateAbsolutePath)) {
            throw new Error(`Template not found: ${templateAbsolutePath}`);
        }

        frozen?.signal?.throwIfAborted();
        const sourceMarkdown = frozen?.markdown ?? await this.app.vault.cachedRead(file);
        const captureOptions = { ...this.settings, thirdPartyLanguages: [...this.settings.thirdPartyLanguages] };
        const stripped = stripObsidianComments(sourceMarkdown);
        const chartHands = this.chartHandsPlugin();
        const api = blockImageApi(chartHands);
        const charts = api ? inspectChartBlocks(sourceMarkdown, api, captureOptions) : [];
        if (frozen) {
            assertChartBlocksExportable(charts, captureOptions, true);
            const rest = blankRenderableBlocks(stripped, charts.filter(chart => chart.ok).map(chart => chart.block));
            if (hasUnboundThirdPartyCapture(rest, captureOptions)) throw new Error('Third-party rendered-block inputs cannot yet be completely bound for agent export.');
        }
        const chartImages = api ? await drawChartBlocks(stripped, charts, api, captureOptions, !!frozen, frozen?.signal) : null;
        const renderedCharts = chartImages ?? await captureStaticCharts(stripped, chartHands?.[STATIC_CHART_API], frozen?.signal);
        const remaining = chartImages?.rest ?? sourceMarkdown;
        onDisabledLanguages?.(chartCaptureSuggestions(disabledCaptureLanguages(remaining, captureOptions), api ? charts : null, captureOptions.captureRenderedBlocks));
        const captureWidthPx = this.settings.captureWidthPx > 0
            ? this.settings.captureWidthPx
            : Math.floor(new ConversionConfig().IMAGE_MAX_WIDTH_MM * 96 / 25.4);
        // Commented-out blocks are not rendered by Obsidian and would only spend the capture budget.
        const capture = await captureRenderableBlocks(renderedCharts.markdown, {
            app: this.app,
            sourcePath: file.path,
            captureRenderedBlocks: captureOptions.captureRenderedBlocks,
            captureSvgFiles: captureOptions.captureSvgFiles,
            captureMermaid: captureOptions.captureMermaid,
            captureThirdPartyRenderers: captureOptions.captureThirdPartyRenderers,
            thirdPartyLanguages: captureOptions.thirdPartyLanguages,
            rasterScale: this.settings.rasterScale,
            captureWidthPx,
            captureTimeoutMs: this.settings.captureTimeoutMs,
            captureTotalTimeoutMs: this.settings.captureTotalTimeoutMs,
            maxCaptureBlocks: this.settings.maxCaptureBlocks,
            forceLightThemeOnCapture: this.settings.forceLightThemeOnCapture,
            forceLightThemeAggressive: this.settings.forceLightThemeAggressive,
            allowForeignObject: this.settings.allowForeignObject,
            mermaidDisableHtmlLabels: this.settings.mermaidDisableHtmlLabels,
            resolveSvgAsset: async (linkPath, basePath) => {
                const asset = await this.resolveVaultBinaryAsset(linkPath, basePath ?? file.path, file);
                if (asset) frozen?.record(asset.vaultPath, new Uint8Array(asset.bytes));
                return asset;
            },
        });
        frozen?.signal?.throwIfAborted();
        onCaptureFailures?.(capture.failures);
        if (capture.contractViolation) {
            new Notice(L({ ko: 'SVG 캡처 결과를 원문에 대응시키지 못해 원래 Markdown을 유지했습니다.', en: "The SVG capture could not be matched to the source. The original Markdown was kept." }), 8000);
        }
        if (capture.failures.length > 0) {
            const mermaidFailures = capture.failures.filter((failure) => failure.hint === 'mermaid').length;
            const label = mermaidFailures > 0 ? L({ ko: `Mermaid ${mermaidFailures}건`, en: `Mermaid ${mermaidFailures} item(s)` }) : L({ ko: `${capture.failures.length}건`, en: `${capture.failures.length} item(s)` });
            const fragment = createFragment();
            fragment.createEl('div', { text: L({ ko: `${label} 캡처 실패; 원문을 유지했습니다.`, en: `${label} capture failed; the source was kept.` }) });
            new Notice(fragment, 8000);
        }
        const answered = await this.answerQueries(capture.markdown, file.path, !!frozen, undefined, frozen?.signal);
        const markdown = rewriteObsidianImageEmbeds(answered.markdown);
        const inputAbsolutePath = path.join(adapter.getBasePath(), file.path);
        const usedChartSources = new Set<string>();
        const report = await convertString(markdown, outputAbsolutePath, {
            referenceDoc: templateAbsolutePath,
            config: this.buildConversionConfig(),
            inputPath: inputAbsolutePath,
            strictImageAssetResolver: !!frozen,
            signal: frozen?.signal,
            selectionObserver: frozen?.selectionObserver,
            splitRoleMarkerLines: frozen?.splitRoleMarkerLines ?? await templateDerivedMode(readBoundedPreflightInput(templateAbsolutePath, TEMPLATE_MAX_BYTES)),
            imagePathResolver: (source) => this.resolveVaultImageAbsolutePath(source, file),
            imageAssetResolver: (source) => {
                const chartAsset = renderedCharts.assets.get(source);
                if (chartAsset) usedChartSources.add(source);
                const asset = chartAsset ?? capture.assets.get(source);
                if (asset) return { bytes: asset.bytes, ext: asset.ext, displayWidthPx: asset.displayWidthPx, displayHeightPx: asset.displayHeightPx };
                if (!frozen) return null;
                const absolute = this.resolveVaultImageAbsolutePath(source, file);
                if (!absolute) return null;
                const bytes = fs.readFileSync(absolute);
                const vaultPath = normalizePath(path.relative(adapter.getBasePath(), absolute));
                frozen.record(vaultPath, bytes);
                const ext = path.extname(absolute).slice(1).toLowerCase();
                if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'gif') return { bytes, ext: ext === 'jpeg' ? 'jpg' : ext };
                throw new Error('Agent export currently requires PNG/JPEG/GIF or captured image bytes.');
            },
        });
        const combined = new ConversionReportCollector();
        combined.merge(captureReport(remaining, captureOptions, capture));
        combined.merge(report);
        combined.chartPictures += usedChartSources.size;
        combined.merge(queryReport(answered));
        const combinedReport = combined.toJSON();
        if (combinedReport.warnings.length > 0) {
            console.debug(`[HWPX Exporter] Conversion report for ${file.path}`, combinedReport);
        }
        return combinedReport;
    }

    /** Converts into memory (OS temp folder), for the agent commit: no Vault file is written. */
    private async renderNoteBytes(
        file: TFile,
        templatePath: string,
        signal?: AbortSignal,
        captureOutputAnchors = false,
        templateOverride?: Uint8Array,
        captureBlockIndex = false,
        splitRoleMarkerLines = false
    ): Promise<{ bytes: Uint8Array; report: ConversionReport; inputDependencies: InputDependency[]; providerInternalWrites: string[]; outputAnchors?: ReturnType<ObservedBlockRecorder['outputAnchors']>; blockIndex?: ReturnType<ObservedBlockRecorder['index']> }> {
        signal?.throwIfAborted();
        const dependencies = new Map<string, string>(); let total = 0;
        const record = (vaultPath: string, bytes: Uint8Array) => {
            if (vaultPath.split('/').some(part => !part || part.startsWith('.')) || bytes.length > 32 * 1024 * 1024 || (total += bytes.length) > 128 * 1024 * 1024) throw new Error('Export input path/byte budget exceeded.');
            const hash = createHash('sha256').update(bytes).digest('hex'), previous = dependencies.get(vaultPath);
            if (previous && previous !== hash) throw new Error('Export input changed while being read.');
            dependencies.set(vaultPath, hash); if (dependencies.size > 32) throw new Error('Export dependency count exceeded.');
        };
        const noteBytes = new Uint8Array(await this.app.vault.adapter.readBinary(file.path));
        if (!templateOverride && !this.isListedTemplatePath(templatePath)) assertVaultRealPath(this.getFileSystemAdapter().getBasePath(), templatePath);
        const templateBytes = templateOverride ? Uint8Array.from(templateOverride) : readBoundedPreflightInput(this.resolveTemplateAbsolutePath(templatePath), TEMPLATE_MAX_BYTES);
        const templateMode = await readTemplateMode(templateBytes, signal);
        splitRoleMarkerLines = splitRoleMarkerLines || templateMode.derived;
        record(file.path, noteBytes); if (!templateOverride) record(templatePath, templateBytes);
        signal?.throwIfAborted();
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hwpx-export-commit-'));
        try {
            const output = path.join(workDir, 'export.hwpx');
            const frozenTemplate = path.join(workDir, 'template.hwpx'); fs.writeFileSync(frozenTemplate, templateBytes);
            const selectionObserver = captureOutputAnchors || captureBlockIndex ? new ObservedBlockRecorder() : undefined;
            const report = await this.convertNote(file, templatePath, output, { signal, markdown: new TextDecoder('utf-8', { fatal: true }).decode(noteBytes), templateAbsolutePath: frozenTemplate, record, selectionObserver, splitRoleMarkerLines });
            signal?.throwIfAborted();
            const blockIndex = selectionObserver?.index();
            return { bytes: new Uint8Array(fs.readFileSync(output)), report, inputDependencies: [...dependencies].map(([path, sha256]) => ({ path, sha256 })), providerInternalWrites: [workDir, frozenTemplate, output],
                ...(selectionObserver && blockIndex && captureOutputAnchors ? { outputAnchors: selectionObserver.outputAnchors(blockIndex) } : {}),
                ...(blockIndex && captureBlockIndex ? { blockIndex } : {}) };
        } finally {
            fs.rmSync(workDir, { recursive: true, force: true });
        }
    }

    /** Opens the export in HWP Hands when that plugin is enabled, otherwise in the OS default app. Returns where it opened. */
    private async openExportedFile(outputVaultPath: string): Promise<string> {
        if (await this.openInHwpHands(outputVaultPath)) return 'HWP Hands';
        await this.openWithDefaultApp(outputVaultPath);
        return L({ ko: '기본 앱', en: 'the default app' });
    }

    /** False means "fall back to the default app": HWP Hands is not enabled, the Vault never indexed the file, or opening failed. */
    private async openInHwpHands(outputVaultPath: string): Promise<boolean> {
        // HWP Hands' own API package finds the plugin the same way (app.plugins); its API v1 has no UI call, so this uses the file-menu action.
        const plugins = (this.app as unknown as { plugins?: { getPlugin?(id: string): unknown } }).plugins;
        const hwpHands = plugins?.getPlugin?.(HWP_HANDS_PLUGIN_ID) as { openInEditor?(file: TFile): Promise<void> } | null | undefined;
        if (typeof hwpHands?.openInEditor !== 'function') return false;

        const file = await this.waitForVaultFile(normalizePath(outputVaultPath));
        if (!file) return false;
        try {
            // Re-exporting the same note: show the tab that already has it; HWP Hands reloads it on the Vault modify event.
            const openLeaves: WorkspaceLeaf[] = [];
            this.app.workspace.iterateAllLeaves((leaf) => {
                if (leaf.view instanceof FileView && leaf.view.file?.path === file.path) openLeaves.push(leaf);
            });
            const openLeaf = openLeaves[0];
            if (openLeaf) {
                // revealLeaf() exists from Obsidian 1.7.2 (it also expands a collapsed sidebar);
                // older versions only activate the tab.
                const workspace = this.app.workspace as { revealLeaf?: (leaf: WorkspaceLeaf) => Promise<void> };
                if (typeof workspace.revealLeaf === 'function') await workspace.revealLeaf(openLeaf);
                else this.app.workspace.setActiveLeaf(openLeaf, { focus: true });
            } else {
                await hwpHands.openInEditor.call(hwpHands, file);
            }
            return true;
        } catch (error) {
            console.warn('[HWPX Exporter] Opening in HWP Hands failed; using the default app', error);
            return false;
        }
    }

    /** The converter writes with fs, so the Vault learns about a new file a moment later through its watcher. */
    private waitForVaultFile(vaultPath: string, timeoutMs = 3000): Promise<TFile | null> {
        const existing = this.app.vault.getAbstractFileByPath(vaultPath);
        if (existing instanceof TFile) return Promise.resolve(existing);
        return new Promise((resolve) => {
            const finish = (file: TFile | null) => {
                window.clearTimeout(timer);
                this.app.vault.offref(ref);
                resolve(file);
            };
            const ref = this.app.vault.on('create', (created) => {
                if (created instanceof TFile && created.path === vaultPath) finish(created);
            });
            const timer = window.setTimeout(() => finish(null), timeoutMs);
        });
    }

    private async openWithDefaultApp(outputVaultPath: string): Promise<void> {
        const adapter = this.getFileSystemAdapter();
        const outputAbsolutePath = path.join(adapter.getBasePath(), outputVaultPath);
        // eslint-disable-next-line @typescript-eslint/no-require-imports -- Obsidian desktop provides electron at runtime; it has no import or type package here
        const electron = require('electron') as {
            shell?: { openPath(filePath: string): Promise<string> };
        };
        if (!electron.shell) {
            throw new Error('The desktop shell API is unavailable.');
        }

        const errorMessage = await electron.shell.openPath(outputAbsolutePath);
        if (errorMessage) {
            throw new Error(errorMessage);
        }
    }

    private async exportFileWithNotice(file: TFile, templatePath: string, customOutputPath?: string, skipPreCheck = false): Promise<void> {
        try {
            const saveOpenEditors = async () => {
                for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
                    const view = leaf.view as MarkdownView;
                    if (view.file?.path === file.path) await view.save();
                }
            };
            await saveOpenEditors();
            if (!skipPreCheck) {
                const refresh = async () => {
                    await saveOpenEditors();
                    const chart = this.chartHandsPlugin();
                    return preExportCheck({ markdown: await this.app.vault.cachedRead(file), options: this.settings,
                        resolveImage: source => this.resolveVaultImageAbsolutePath(source, file), exists: fs.existsSync,
                        fallbackExists: source => {
                            const noteDir = path.dirname(path.resolve(path.join(this.getFileSystemAdapter().getBasePath(), file.path)));
                            try { MarkdownToHwpx.validateImagePath(source, noteDir); } catch { return false; }
                            return fs.existsSync(source) || fs.existsSync(path.join(noteDir, source));
                        },
                        renderer: chart?.[STATIC_CHART_API], blockImageApi: blockImageApi(chart), inspect: async () => {
                            const absolute = this.resolveTemplateAbsolutePath(templatePath);
                            const stat = fs.statSync(absolute);
                            const cached = this.preExportTemplates.get(absolute);
                            if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) return cached.inspection;
                            readBoundedPreflightInput(absolute, TEMPLATE_MAX_BYTES);
                            const inspection = await inspectTemplate(absolute);
                            const after = fs.statSync(absolute);
                            if (after.mtimeMs !== stat.mtimeMs || after.size !== stat.size) throw new Error('Template changed during inspection.');
                            this.preExportTemplates.set(absolute, { mtime: stat.mtimeMs, size: stat.size, inspection });
                            return inspection;
                        } });
                };
                const facts = await refresh();
                const decision = preExportDecision(facts);
                const key = (digest: string) => JSON.stringify([file.path, templatePath, digest]);
                if (decision.stop && (decision.blocked || !this.preExportRemembered.has(key(decision.digest)))) {
                    const result = await new Promise<{ proceed: boolean; remember: boolean; digest: string }>(resolve => {
                        new PreExportModal(this.app, facts, refresh, async switches => {
                            const changed = switches.filter(switchName => !this.settings[switchName]);
                            for (const name of changed) this.settings[name] = true;
                            try { await this.saveSettings(); } catch (error) {
                                for (const name of changed) this.settings[name] = false;
                                throw error;
                            }
                        }, resolve).open();
                    });
                    if (!result.proceed) return;
                    if (result.remember) this.preExportRemembered.add(key(result.digest));
                }
            }
        } catch (error) {
            new Notice(L({ ko: `HWPX 내보내기 실패: ${toErrorMessage(error)}`, en: `HWPX export failed: ${toErrorMessage(error)}` }), 10000);
            return;
        }
        // duration=0 keeps the notice on screen until we hide() it ourselves,
        // right before the completion/failure notice replaces it.
        const startNotice = new Notice(L({ ko: `HWPX 내보내기 진행 중입니다: ${file.basename}`, en: `Exporting to HWPX: ${file.basename}` }), 0);

        let outputPath: string;
        let report: ConversionReport;
        let disabledLanguages: DisabledCapture[];
        let captureFailures: CaptureFailure[];
        try {
            ({ outputPath, report, disabledLanguages, captureFailures } = await this.exportSingleFile(file, templatePath, customOutputPath));
        } catch (error) {
            console.error('[HWPX Exporter] Export failed', error);
            startNotice.hide();
            new Notice(L({ ko: `HWPX 내보내기 실패: ${toErrorMessage(error)}`, en: `HWPX export failed: ${toErrorMessage(error)}` }), 10000);
            return;
        }

        try {
            const openedWith = await this.openExportedFile(outputPath);
            startNotice.hide();
            new Notice(L({ ko: `HWPX로 내보내고 ${openedWith}에서 열었습니다: ${outputPath}`, en: `Exported to HWPX and opened in ${openedWith}: ${outputPath}` }), 6000);
            this.showConversionWarnings(report, disabledLanguages, captureFailures, { file, templatePath, outputPath });
        } catch (error) {
            console.error('[HWPX Exporter] Opening exported file failed', error);
            startNotice.hide();
            new Notice(
                L({ ko: `HWPX로 내보냈지만 파일을 열지 못했습니다: ${outputPath}. ${toErrorMessage(error)}`, en: `Exported to HWPX but could not open the file: ${outputPath}. ${toErrorMessage(error)}` }),
                10000
            );
            this.showConversionWarnings(report, disabledLanguages, captureFailures, { file, templatePath, outputPath });
        }
    }

    /** Tell the user what the converter could not express as written (details go to the console). */
    private appendCaptureFailures(fragment: DocumentFragment | HTMLElement, failures: CaptureFailure[]): void {
        if (!failures.length) return;
        const details = fragment.createEl('details');
        details.onclick = event => event.stopPropagation();
        const summary = details.createEl('summary', { text: L({ ko: '캡처 실패 상세', en: 'Capture failure details' }) });
        summary.onclick = event => event.stopPropagation();
        for (const failure of failures.slice(0, 10)) {
            const reason = failure.message === 'capture block limit reached'
                ? L({ ko: `캡처 제한에 도달했습니다 (최대 ${this.settings.maxCaptureBlocks}개 블록)`, en: `capture limit reached (max ${this.settings.maxCaptureBlocks} blocks)` })
                : failure.message === 'capture total timeout reached'
                    ? L({ ko: '전체 캡처 시간 제한에 도달했습니다', en: 'total capture time limit reached' })
                    : failure.message.replace(/[\r\n]+/g, ' ').slice(0, 120);
            details.createEl('div', { text: `${failure.hint} · ${reason}` });
        }
        if (failures.length > 10) details.createEl('div', { text: L({ ko: `외 ${failures.length - 10}건`, en: `+${failures.length - 10} more` }) });
    }

    private showConversionWarnings(report: ConversionReport, disabledLanguages: DisabledCapture[], captureFailures: CaptureFailure[], reexport?: { file: TFile; templatePath: string; outputPath: string }): void {
        if (report.warnings.length === 0) return;
        const warningEl = createDiv();
        warningEl.createEl('div', { text: L({ ko: `HWPX 변환 경고: ${summarizeReport(report)}.`, en: `HWPX conversion warnings: ${summarizeReport(report)}.` }) });
        if (disabledLanguages.length) warningEl.createEl('div', { text: summarizeDisabledCaptureLanguages(disabledLanguages) });
        this.appendCaptureFailures(warningEl, captureFailures);
        const wrap = (element: HTMLElement): DocumentFragment => {
            const fragment = createFragment();
            fragment.appendChild(element);
            return fragment;
        };
        const switches = [...new Set(disabledLanguages.flatMap(block => block.switches))].filter(key => !this.settings[key]);
        if (switches.length) {
            const button = warningEl.createEl('button', { text: L({ ko: '렌더 캡처 켜기', en: 'Turn on render capture' }) });
            button.addEventListener('click', event => {
                event.stopPropagation();
                button.disabled = true;
                const confirmationEl = createDiv();
                confirmationEl.createEl('div', { text: L({ ko: '필요한 렌더 캡처 설정을 켜시겠습니까?', en: 'Turn on the required render capture settings?' }) });
                if (switches.includes('captureThirdPartyRenderers')) confirmationEl.createEl('div', { text: L({ ko: '다른 플러그인의 코드 블록 렌더러를 실행합니다. 믿을 수 있는 노트에만 켜세요.', en: 'Runs code-block renderers from other plugins. Turn on only for notes you trust.' }) });
                const confirm = confirmationEl.createEl('button', { text: L({ ko: '켜기', en: 'Turn on' }) });
                const cancel = confirmationEl.createEl('button', { text: L({ ko: '취소', en: 'Cancel' }) });
                cancel.addEventListener('click', event => { event.stopPropagation(); button.disabled = false; notice.setMessage(wrap(warningEl)); });
                confirm.addEventListener('click', event => { event.stopPropagation(); confirm.disabled = true; cancel.disabled = true; void (async () => {
                    for (const key of switches) this.settings[key] = true;
                    try {
                        await this.saveSettings();
                        notice.hide();
                        const message = L({ ko: '렌더 캡처를 켰습니다. 다시 내보내면 그림이 포함됩니다.', en: 'Render capture is on. Export again to include the images.' });
                        if (!reexport) { new Notice(message); return; }
                        const doneEl = createDiv();
                        doneEl.createEl('div', { text: message });
                        const again = doneEl.createEl('button', { text: L({ ko: '지금 다시 내보내기', en: 'Export again now' }) });
                        again.addEventListener('click', event => {
                            event.stopPropagation();
                            again.disabled = true;
                            doneNotice.hide();
                            void this.exportFileWithNotice(reexport.file, reexport.templatePath, reexport.outputPath, true);
                        });
                        const doneNotice = new Notice(wrap(doneEl), 15000);
                    } catch (error) {
                        for (const key of switches) this.settings[key] = false;
                        button.disabled = false;
                        notice.setMessage(wrap(warningEl));
                        new Notice(L({ ko: `설정 저장 실패: ${toErrorMessage(error)}`, en: `Failed to save settings: ${toErrorMessage(error)}` }));
                    }
                })(); });
                notice.setMessage(wrap(confirmationEl));
            });
        }
        const notice = new Notice(wrap(warningEl), switches.length || captureFailures.length ? 0 : 10000);
    }

    private async exportCurrentNote(): Promise<void> {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension.toLowerCase() !== 'md') {
            new Notice(L({ ko: '내보낼 Markdown 노트를 먼저 여세요.', en: "Open a Markdown note to export first." }));
            return;
        }
        try { await this.exportFileWithNotice(file, (await loadNoteTemplate(this.templateLoaderHost(), file.path)).path); }
        catch (error) { new Notice(L({ ko: `템플릿 선택 실패: ${toErrorMessage(error)}`, en: `Template selection failed: ${toErrorMessage(error)}` }), 10000); }
    }

    private async exportCurrentNoteWithTemplate(): Promise<void> {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension.toLowerCase() !== 'md') {
            new Notice(L({ ko: '내보낼 Markdown 노트를 먼저 여세요.', en: "Open a Markdown note to export first." }));
            return;
        }

        await this.exportFileAfterTemplatePrompt(file);
    }

    private async exportFileAfterTemplatePrompt(file: TFile): Promise<void> {
        try {
            // The person picks from the list, so a default that is gone must not stop the prompt.
            const preferred = await loadNoteTemplate({ ...this.templateLoaderHost(), defaultTemplate: undefined }, file.path);
            const templatePath = await this.promptTemplatePath(preferred);
            if (templatePath) await this.exportFileWithNotice(file, templatePath);
        } catch (error) { new Notice(L({ ko: `템플릿 선택 실패: ${toErrorMessage(error)}`, en: `Template selection failed: ${toErrorMessage(error)}` }), 10000); }
    }

    private getMarkdownFilesInFolder(folder: TFolder): TFile[] {
        const folderPath = folder.path;
        const prefix = folderPath.length > 0 ? `${folderPath}/` : '';

        return this.app.vault.getMarkdownFiles()
            .filter((file) => prefix.length === 0 || file.path.startsWith(prefix))
            .sort((a, b) => a.path.localeCompare(b.path));
    }

    private async exportFolderWithNotice(folder: TFolder, templatePath?: string): Promise<void> {
        const files = this.getMarkdownFilesInFolder(folder);
        if (files.length === 0) {
            new Notice(L({ ko: '선택한 폴더에 Markdown 파일이 없습니다.', en: "The selected folder contains no Markdown files." }));
            return;
        }

        // duration=0 keeps the notice on screen until we hide() it ourselves,
        // right before the completion/failure notice replaces it. Progress
        // updates this one notice instead of stacking a new one per step.
        const startNotice = new Notice(L({ ko: `HWPX 내보내기 진행 중입니다: ${files.length}개 파일`, en: `Exporting to HWPX: ${files.length} file(s)` }), 0);

        let successCount = 0;
        const failures: string[] = [];
        let filesWithWarnings = 0;
        const batchWarnings = new ConversionReportCollector();
        const disabledLanguages: DisabledCapture[] = [];
        const captureFailures: CaptureFailure[] = [];

        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            startNotice.setMessage(L({ ko: `HWPX 내보내기 진행 중입니다: ${i + 1}/${files.length} · ${file.basename}`, en: `Exporting to HWPX: ${i + 1}/${files.length} · ${file.basename}` }));
            try {
                const { report, disabledLanguages: fileDisabledLanguages, captureFailures: fileCaptureFailures } = await this.exportSingleFile(file, templatePath);
                batchWarnings.merge(report);
                disabledLanguages.push(...fileDisabledLanguages);
                captureFailures.push(...fileCaptureFailures);
                successCount += 1;
                if (report.warnings.length > 0) filesWithWarnings += 1;
            } catch (error) {
                const message = `${file.path}: ${toErrorMessage(error)}`;
                failures.push(message);
                console.error('[HWPX Exporter] Batch export item failed', message);
            }
        }

        startNotice.hide();
        if (batchWarnings.toJSON().warnings.length > 0) this.showConversionWarnings(batchWarnings.toJSON(), disabledLanguages, captureFailures);

        const warningNote = filesWithWarnings > 0
            ? L({ ko: ` 변환 경고가 있는 파일 ${filesWithWarnings}개.`, en: ` Files with conversion warnings: ${filesWithWarnings}.` })
            : '';
        if (failures.length === 0) {
            new Notice(L({ ko: `HWPX 내보내기 완료: ${files.length}개 중 ${successCount}개 성공.${warningNote}`, en: `HWPX export complete: ${files.length} total, ${successCount} succeeded.${warningNote}` }), warningNote ? 8000 : 5000);
            return;
        }

        const preview = failures.slice(0, 3).join(' | ');
        new Notice(
            L({ ko: `HWPX 내보내기 완료: ${files.length}개 중 ${successCount}개 성공, ${failures.length}개 실패. ${preview}${warningNote}`, en: `HWPX export complete: ${files.length} total, ${successCount} succeeded, ${failures.length} failed. ${preview}${warningNote}` }),
            15000
        );
    }

    private async exportFolderFromPrompt(): Promise<void> {
        const folder = await this.promptFolder();
        if (!folder) {
            return;
        }
        await this.exportFolderAfterTemplatePrompt(folder);
    }

    private async exportFolderAfterTemplatePrompt(folder: TFolder): Promise<void> {
        await this.exportFolderWithNotice(folder);
    }

    private async promptFolder(): Promise<TFolder | null> {
        const folders = this.app.vault.getAllLoadedFiles()
            .filter((file): file is TFolder => file instanceof TFolder)
            .sort((a, b) => a.path.localeCompare(b.path));

        if (folders.length === 0) {
            new Notice(L({ ko: '이 Vault에 선택할 수 있는 폴더가 없습니다.', en: "This Vault contains no selectable folders." }));
            return null;
        }

        const modal = new FolderSuggestModal(this.app, folders);
        return await modal.openAndGetValue();
    }

    getVaultFolders(): TFolder[] {
        const root = this.app.vault.getRoot();
        const folders = this.app.vault.getAllLoadedFiles()
            .filter((file): file is TFolder => file instanceof TFolder)
            .filter((folder) => folder.path !== root.path);
        return [root, ...folders].sort((a, b) => a.path.localeCompare(b.path));
    }

    /** The templates offered during export by name, with the default template first. */
    getTemplateFilesInSelectedFolder(): TFile[] {
        const first = this.settings.defaultTemplate;
        return this.getTemplateFilesByName().sort((a, b) => Number(b.path === first) - Number(a.path === first));
    }

    /** The default template is a file of the template folder, so changing to another folder clears it. */
    async setTemplateFolder(folder: string): Promise<void> {
        this.settings.templateFolderPath = folder;
        if (!this.getTemplateFilesByName().some((file) => file.path === this.settings.defaultTemplate)) this.settings.defaultTemplate = '';
        await this.saveSettings();
    }

    getTemplateFilesByName(): TFile[] {
        const folderPath = normalizePath(this.settings.templateFolderPath.trim().replace(/^[/\\]+/, ''));
        return this.app.vault.getFiles()
            .filter((file) =>
                file.extension.toLowerCase() === 'hwpx'
                && (file.parent?.path ?? '') === folderPath
            )
            .sort((a, b) => a.path.localeCompare(b.path));
    }

    getGuideFileName(): string {
        const folder = this.settings.templateFolderPath.trim().replace(/^[/\\]+/, '') || DEFAULT_TEMPLATE_FOLDER;
        return storedPath(folder, 'guide', this.app.vault.getFiles?.().map(file => file.path) ?? []).split('/').pop()!;
    }

    /**
     * Writes the templates and the template-writing guide embedded in main.js into the template
     * folder. Existing files are kept, so templates the user edited in Hangul are never replaced.
     */
    async installBundledTemplates(): Promise<void> {
        try {
            const configured = normalizePath(this.settings.templateFolderPath.trim().replace(/^[/\\]+/, ''));
            const folder = configured && configured !== '/' ? configured : DEFAULT_TEMPLATE_FOLDER;
            const adapter = this.app.vault.adapter;
            if (!(await adapter.exists(folder))) await this.app.vault.createFolder(folder);
            let installed = 0;
            for (const template of bundledTemplates) {
                const existing: string[] = [];
                for (const name of storedCandidates(template.name)) {
                    const candidate = normalizePath(`${folder}/${name}`);
                    if (await adapter.exists(candidate)) existing.push(candidate);
                }
                const target = storedPath(folder, template.name, existing);
                if (await adapter.exists(target)) continue;
                const bytes = Uint8Array.from(atob(template.base64), (char) => char.charCodeAt(0));
                await this.app.vault.createBinary(target, bytes.buffer);
                installed += 1;
            }
            const existingGuides: string[] = [];
            for (const name of storedCandidates('guide')) {
                const candidate = normalizePath(`${folder}/${name}`);
                if (await adapter.exists(candidate)) existingGuides.push(candidate);
            }
            const guidePath = storedPath(folder, 'guide', existingGuides);
            const guideInstalled = !(await adapter.exists(guidePath));
            if (guideInstalled) await this.app.vault.create(guidePath, L({ ko: guide.text, en: guide.enText }));
            if (this.settings.templateFolderPath !== folder) await this.setTemplateFolder(folder);
            const kept = bundledTemplates.length - installed + (guideInstalled ? 0 : 1);
            new Notice(L({
                ko: `${folder}에 템플릿 ${installed}개${guideInstalled ? '와 작성 가이드' : ''}를 넣었습니다.${kept > 0 ? ` 이미 있던 파일 ${kept}개는 그대로 두었습니다.` : ''} 내보내기에 쓰는 서식 파일입니다. 폴더는 설정에서 바꿀 수 있습니다.`,
                en: `${folder}: installed templates: ${installed}${guideInstalled ? " and the authoring guide" : ''}.${kept > 0 ? ` Existing files kept: ${kept}.` : ''} These are the format files used for export. You can change the folder in settings.`,
            }), 6000);
            if (this.settingTab?.isOpen()) {
                this.settingTab.refresh();
            }
        } catch (error) {
            console.error('[HWPX Exporter] Template installation failed', error);
            new Notice(L({ ko: `템플릿 설치 실패: ${toErrorMessage(error)}`, en: `Template installation failed: ${toErrorMessage(error)}` }), 10000);
        }
    }

    async inspectTemplateFromPrompt(): Promise<void> {
        const templatePath = await this.promptTemplatePath();
        if (!templatePath) return;
        try {
            const inspection = await inspectTemplate(this.resolveTemplateAbsolutePath(templatePath));
            new TemplateInspectionModal(this.app, templatePath, inspection).open();
        } catch (error) {
            console.error('[HWPX Exporter] Template inspection failed', error);
            new Notice(L({ ko: `템플릿 검사 실패: ${toErrorMessage(error)}`, en: `Template inspection failed: ${toErrorMessage(error)}` }), 8000);
        }
    }

    async promptTemplatePath(preferred?: Awaited<ReturnType<typeof loadNoteTemplate>>): Promise<string | null> {
        const templateFiles = preferredTemplatePaths(this.getTemplateFilesInSelectedFolder().map(f => f.path), preferred)
            .map(p => this.app.vault.getAbstractFileByPath(p)).filter((f): f is TFile => f instanceof TFile);

        if (templateFiles.length === 0) {
            const folderLabel = this.settings.templateFolderPath || L({ ko: '/ (Vault 최상위)', en: '/ (Vault root)' });
            const installCommand = installBundledTemplatesCommandName();
            new Notice(L({
                ko: `템플릿 폴더(${folderLabel}) 바로 아래에 .hwpx 템플릿이 없습니다. 명령 팔레트의 "${installCommand}"로 동봉 템플릿을 넣으세요.`,
                en: `Template folder (${folderLabel}) has no .hwpx templates directly inside it. Use "${installCommand}" in the command palette to install the bundled templates.`,
            }), 10000);
            return null;
        }

        const modal = new TemplateSuggestModal(this.app, templateFiles);
        const selected = await modal.openAndGetValue();
        return selected ? selected.path : null;
    }
}

/** One settings row: rendered by Obsidian 1.13+ from getSettingDefinitions(), by display() before. */
interface SettingRow {
    name: string;
    desc?: string;
    visible?: () => boolean;
    render: (setting: Setting) => void;
}

interface SettingSection {
    heading?: string;
    rows: SettingRow[];
}

/** One settings row: rendered by Obsidian 1.13+ from getSettingDefinitions(), by display() before. */
interface SettingRow {
    name: string;
    desc?: string;
    visible?: () => boolean;
    render: (setting: Setting) => void;
}

interface SettingSection {
    heading?: string;
    rows: SettingRow[];
}

class HWPXExporterSettingTab extends PluginSettingTab {
    constructor(app: App, private readonly plugin: HWPXExporterPlugin) {
        super(app, plugin);
    }

    /** One plain status line: whether an AI host that reads plugin Skills is enabled. */
    private hostSkillStatusText(): string {
        const names = agentSkillNames(getLocale()).join(', ');
        const list = names ? ` (${names})` : '';
        switch (hostSkillSupport(this.app)) {
            case 'supported': return L({ ko: `AI 호스트가 이 플러그인의 Skill${list}을 읽을 수 있습니다.`, en: `An AI host can read this plugin's Skills${list}.` });
            case 'not_found': return L({ ko: `켜진 AI 호스트 중 플러그인 Skill을 읽는 것이 없습니다. Verbex를 쓰고 있다면 최신 판으로 업데이트하면 이 플러그인의 Skill${list}을 쓸 수 있습니다.`, en: `No enabled AI host reads plugin Skills. If you use Verbex, update it to use this plugin's Skills${list}.` });
            default: return L({ ko: 'AI 호스트의 플러그인 Skill 지원 여부를 확인할 수 없습니다.', en: 'Could not check whether an AI host supports plugin Skills.' });
        }
    }

    /** Obsidian 1.13+: rendered declaratively and indexed for settings search. */
    getSettingDefinitions(): SettingDefinitionItem[] {
        return this.sections().map((section) => ({
            type: 'group' as const,
            heading: section.heading,
            items: section.rows.map((row) => ({ name: row.name, desc: row.desc, visible: row.visible, render: row.render })),
        }));
    }

    /** Obsidian before 1.13 (minAppVersion is lower), which never calls getSettingDefinitions(). */
    display(): void {
        this.renderRows();
    }

    private renderRows(): void {
        const { containerEl } = this;
        containerEl.empty();
        for (const section of this.sections()) {
            if (section.heading) new Setting(containerEl).setName(section.heading).setHeading();
            for (const row of section.rows) {
                if (row.visible && !row.visible()) continue;
                const setting = new Setting(containerEl).setName(row.name);
                if (row.desc) setting.setDesc(row.desc);
                row.render(setting);
            }
        }
    }

    /** Whether this setting tab is currently mounted in the UI. */
    isOpen(): boolean {
        return Boolean(this.containerEl?.isConnected);
    }

    /** Re-renders after a change that alters other rows (descriptions, visibility). */
    refresh(): void {
        // update() exists from Obsidian 1.13 (it re-reads the definitions and re-renders);
        // older versions render the rows directly.
        const tab = this as { update?: () => void };
        if (typeof tab.update === 'function') tab.update();
        else this.renderRows();
    }

    private sections(): SettingSection[] {
        const settings = this.plugin.settings;
        const save = (): Promise<void> => this.plugin.saveSettings();
        const toggle = (name: string, desc: string, key: BooleanSettingKey, after?: (value: boolean) => void): SettingRow => ({
            name,
            desc,
            render: (setting) => { setting.addToggle((component) => component.setValue(settings[key]).onChange(async (value) => {
                settings[key] = value;
                await save();
                after?.(value);
            })); },
        });
        const positiveInt = (name: string, key: PositiveIntSettingKey): SettingRow => ({
            name,
            render: (setting) => { setting.addText((text) => text.setValue(String(settings[key])).onChange(async (value) => {
                settings[key] = parsePositiveInt(value, DEFAULT_SETTINGS[key]);
                await save();
            })); },
        });

        return [
            {
                rows: [
                    {
                        name: L({ ko: '템플릿 폴더', en: 'Template folder' }),
                        desc: templateFolderDescription(this.plugin.getTemplateFilesInSelectedFolder().length),
                        render: (setting) => {
                            setting.setDesc(templateFolderDescription(this.plugin.getTemplateFilesInSelectedFolder().length));
                            setting.addDropdown((dropdown) => {
                                for (const folder of this.plugin.getVaultFolders()) {
                                    dropdown.addOption(folder.path, folder.path || L({ ko: '/ (Vault 최상위)', en: '/ (Vault root)' }));
                                }
                                dropdown.setValue(settings.templateFolderPath);
                                dropdown.onChange(async (value) => {
                                    await this.plugin.setTemplateFolder(value);
                                    this.refresh();
                                });
                            });
                        },
                    },
                    {
                        name: L({ ko: '기본 템플릿', en: 'Default template' }),
                        desc: L({
                            ko: '내보낼 때 템플릿을 따로 고르지 않았고 노트에도 hwpx-template이 없으면 이 템플릿을 씁니다. AI가 내보낼 때도 같습니다.',
                            en: 'Used when no template is chosen for an export and the note has no hwpx-template property. This also applies to exports by an AI agent.',
                        }),
                        render: (setting) => { setting.addDropdown((dropdown) => {
                            const templates = this.plugin.getTemplateFilesByName(), chosen = settings.defaultTemplate;
                            dropdown.addOption('', templates.length
                                ? L({ ko: `정하지 않음 (이름순 첫 템플릿: ${templates[0].name})`, en: `Not set (first by name: ${templates[0].name})` })
                                : L({ ko: '정하지 않음', en: 'Not set' }));
                            for (const file of templates) dropdown.addOption(file.path, file.name);
                            if (chosen && !templates.some((file) => file.path === chosen)) {
                                dropdown.addOption(chosen, L({ ko: `${chosen} (템플릿 폴더에 없음)`, en: `${chosen} (not in the template folder)` }));
                            }
                            dropdown.setValue(chosen);
                            dropdown.onChange(async (value) => {
                                settings.defaultTemplate = value;
                                await save();
                                this.refresh();
                            });
                        }); },
                    },
                    {
                        name: L({ ko: '동봉 템플릿', en: 'Bundled templates' }),
                        desc: L({
                            ko: `동봉 템플릿 ${bundledTemplates.length}개와 작성 가이드(${this.plugin.getGuideFileName()})를 템플릿 폴더(Vault 최상위가 선택되어 있으면 ${DEFAULT_TEMPLATE_FOLDER})에 복사합니다. 이미 있는 파일은 그대로 둡니다.`,
                            en: `Copy the ${bundledTemplates.length} bundled templates and the template guide (${this.plugin.getGuideFileName()}) into the template folder (${DEFAULT_TEMPLATE_FOLDER} when the vault root is selected). Existing files are kept.`,
                        }),
                        render: (setting) => { setting.addButton((button) => button
                            .setButtonText(L({ ko: '설치', en: 'Install' }))
                            .onClick(async () => {
                                await this.plugin.installBundledTemplates();
                                this.refresh();
                            })); },
                    },
                    {
                        name: L({ ko: '템플릿 검사', en: "Template inspection" }),
                        desc: L({ ko: '템플릿이 정의한 marker, 오타로 보이는 marker, marker가 없어 기본 모양으로 그릴 요소를 보여 준다.', en: "Shows markers defined by the template, possible marker typos, and elements that will use default formatting because their markers are missing." }),
                        render: (setting) => { setting.addButton((button) => button
                            .setButtonText(L({ ko: '검사', en: "Inspect" }))
                            .onClick(() => {
                                void this.plugin.inspectTemplateFromPrompt();
                            })); },
                    },
                    {
                        name: L({ ko: '저장 위치', en: 'Output mode' }),
                        desc: L({ ko: '내보낸 HWPX 파일을 어디에 저장할지 선택하세요.', en: 'Choose where exported .hwpx files will be written.' }),
                        render: (setting) => { setting.addDropdown((dropdown) => {
                            dropdown.addOption('same_as_source', L({ ko: '원본 노트와 같은 폴더', en: 'Same folder as source note' }));
                            dropdown.addOption('fixed_folder', L({ ko: '고정 출력 폴더', en: 'Fixed output folder' }));
                            dropdown.setValue(settings.outputMode);
                            dropdown.onChange(async (value) => {
                                settings.outputMode = value as OutputMode;
                                await save();
                                this.refresh();
                            });
                        }); },
                    },
                    {
                        name: L({ ko: '고정 출력 폴더', en: 'Fixed output folder' }),
                        desc: L({ ko: '생성된 HWPX 파일을 저장할 Vault 기준 폴더 경로입니다.', en: 'Vault-relative folder path for generated .hwpx files.' }),
                        visible: () => settings.outputMode === 'fixed_folder',
                        render: (setting) => { setting.addText((text) => {
                            text.setPlaceholder('exports/hwpx')
                                .setValue(settings.fixedOutputFolder)
                                .onChange(async (value) => {
                                    settings.fixedOutputFolder = normalizePath(value.trim().replace(/^[/\\]+/, ''));
                                    await save();
                                });
                        }); },
                    },
                    {
                        name: L({ ko: '파일 이름 규칙', en: 'Naming pattern' }),
                        desc: L({ ko: '내보낼 파일의 이름 형식입니다.', en: 'Output filename pattern.' }),
                        render: (setting) => { setting.addDropdown((dropdown) => {
                            dropdown.addOption('{basename}.hwpx', '{basename}.hwpx');
                            dropdown.addOption('{basename}-{yyyyMMdd}.hwpx', '{basename}-{yyyyMMdd}.hwpx');
                            dropdown.setValue(settings.namingPattern);
                            dropdown.onChange(async (value) => {
                                settings.namingPattern = value as NamingPattern;
                                await save();
                            });
                        }); },
                    },
                    toggle(
                        L({ ko: '이름이 겹칠 때 번호 붙이기', en: 'Append sequence on filename conflict' }),
                        L({ ko: '같은 이름의 파일이 이미 있으면 덮어쓰지 않고 -1, -2 등을 붙입니다.', en: 'If the output file exists, append -1, -2, ... instead of overwriting it.' }),
                        'appendSequenceOnConflict'
                    ),
                    {
                        name: L({ ko: 'AI 호스트 Skill', en: 'AI host Skills' }),
                        desc: this.hostSkillStatusText(),
                        render: () => { /* status line only */ },
                    },
                ],
            },
            {
                heading: L({ ko: '변환', en: 'Conversion' }),
                rows: [
                    toggle(
                        L({ ko: 'H1 앞에서 쪽 나누기', en: 'Page break before H1' }),
                        L({ ko: '첫 번째 블록이 아닌 H1 제목 앞에서 쪽을 나눕니다.', en: 'Insert page break before H1 when H1 is not the first block.' }),
                        'pageBreakBeforeH1'
                    ),
                    toggle(
                        L({ ko: '문단 위 여백을 빈 문단으로', en: 'Space before as blank paragraphs' }),
                        L({ ko: '템플릿의 문단 위 여백 대신 같은 높이의 빈 문단을 넣습니다.', en: "Insert a blank paragraph of the same height instead of the template's space before." }),
                        'spaceBeforeAsEmptyParagraph'
                    ),
                ],
            },
            {
                heading: L({ ko: '렌더 블록 그림 캡처', en: 'Rendered block capture' }),
                rows: [
                    toggle(
                        L({ ko: '렌더 블록 캡처', en: 'Capture rendered blocks' }),
                        L({ ko: '끄면 어떤 블록도 그림으로 바꾸지 않고 내보냅니다.', en: 'Turn off to export without rendering any blocks as images.' }),
                        'captureRenderedBlocks'
                    ),
                    toggle(
                        L({ ko: 'Mermaid 캡처', en: 'Capture Mermaid' }),
                        L({ ko: 'Mermaid 코드 블록을 PNG 그림으로 캡처합니다.', en: 'Capture Mermaid code blocks as PNG.' }),
                        'captureMermaid'
                    ),
                    toggle(
                        L({ ko: '정적 SVG 파일 캡처', en: 'Capture static SVG files' }),
                        L({ ko: 'Vault의 SVG 파일을 읽어 PNG 그림으로 바꿉니다.', en: 'Read SVG bytes directly from the vault and rasterize them.' }),
                        'captureSvgFiles'
                    ),
                    toggle(
                        L({ ko: '다른 플러그인 렌더러 캡처', en: 'Capture third-party renderers' }),
                        L({ ko: 'Plotly 등 다른 플러그인이 만든 코드 블록도 그림으로 그립니다. 믿을 수 있는 노트에만 켜세요.', en: 'Runs block renderers from other plugins, including Plotly. Enable only for trusted notes.' }),
                        'captureThirdPartyRenderers',
                        (value) => {
                            if (value) new Notice(L({ ko: '외부 렌더러는 내보내는 동안 노트 속 코드를 실행합니다. 믿을 수 있는 노트에만 쓰세요.', en: "External renderers execute code in the note during export. Use them only with trusted notes." }), 10000);
                        }
                    ),
                    toggle(
                        L({ ko: '밝은 테마 강제 적용', en: 'Force light theme' }),
                        L({ ko: '다크 모드를 쓰는 중에도 그림을 밝은 배경과 글자색으로 캡처합니다.', en: 'Capture images in a light theme even when Obsidian is using dark mode.' }),
                        'forceLightThemeOnCapture'
                    ),
                    toggle(
                        L({ ko: '강력한 밝은 테마 전환', en: 'Aggressive light theme fallback' }),
                        L({ ko: '캡처하는 동안 화면 전체 테마를 잠시 밝게 바꿉니다. 작업 화면이 잠깐 깜빡일 수 있습니다.', en: 'Temporarily switches the workspace theme to light during capture, which may cause a brief flash.' }),
                        'forceLightThemeAggressive'
                    ),
                    toggle(
                        L({ ko: 'Mermaid 글자를 일반 글자로 그리기', en: 'Disable Mermaid HTML labels' }),
                        L({ ko: 'Mermaid 글자를 일반 글자로 그려 그림으로 바꿀 때 사라지지 않게 합니다.', en: 'Draw Mermaid labels as plain text so they survive conversion to images.' }),
                        'mermaidDisableHtmlLabels'
                    ),
                    toggle(
                        L({ ko: '원래 그림 크기 유지', en: 'Use native image size' }),
                        L({ ko: '쪽에 들어가면 그림의 원래 크기를 유지합니다.', en: 'Keep the original image size when it fits the page.' }),
                        'useNativeImageSize'
                    ),
                    {
                        name: L({ ko: '그림 해상도 배율', en: 'Raster scale' }),
                        desc: L({ ko: '그림 선명도(1~4)입니다. 큰 그림은 더 낮은 값으로 저장될 수 있습니다.', en: 'Image sharpness from 1 to 4. Large images may be saved at a lower value.' }),
                        render: (setting) => { setting.addText((text) => text.setValue(String(settings.rasterScale)).onChange(async (value) => {
                            settings.rasterScale = Math.min(4, Math.max(1, Number.parseFloat(value) || DEFAULT_SETTINGS.rasterScale));
                            await save();
                        })); },
                    },
                    {
                        name: L({ ko: '캡처 너비(CSS px)', en: 'Capture width (CSS px)' }),
                        desc: L({ ko: '0으로 두면 기본 본문 너비(150mm)에 맞춰 캡처합니다.', en: 'Use 0 for the 150 mm output-width estimate.' }),
                        render: (setting) => { setting.addText((text) => text.setValue(String(settings.captureWidthPx)).onChange(async (value) => {
                            settings.captureWidthPx = Math.max(0, Number.parseInt(value, 10) || 0);
                            await save();
                        })); },
                    },
                ],
            },
            {
                heading: L({ ko: '안전 제한', en: 'Security limits' }),
                rows: [
                    positiveInt(L({ ko: '최대 입력 파일 크기 (MB)', en: 'Max input file size (MB)' }), 'maxInputFileSizeMb'),
                    positiveInt(L({ ko: '최대 템플릿 파일 크기 (MB)', en: 'Max template file size (MB)' }), 'maxTemplateFileSizeMb'),
                    positiveInt(L({ ko: '최대 중첩 깊이', en: 'Max nesting depth' }), 'maxNestingDepth'),
                    positiveInt(L({ ko: '최대 그림 개수', en: 'Max image count' }), 'maxImageCount'),
                ],
            },
        ];
    }
}

type BooleanSettingKey = {
    [K in keyof HWPXExporterSettings]: HWPXExporterSettings[K] extends boolean ? K : never
}[keyof HWPXExporterSettings];
type PositiveIntSettingKey = 'maxInputFileSizeMb' | 'maxTemplateFileSizeMb' | 'maxNestingDepth' | 'maxImageCount';

function parsePositiveInt(value: string, fallback: number): number {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return fallback;
    }
    return parsed;
}

function sanitizeFilename(name: string): string {
    // eslint-disable-next-line no-control-regex -- control characters are not allowed in file names
    const sanitized = name.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').trim();
    return sanitized.length > 0 ? sanitized : 'untitled';
}

function formatDateYYYYMMDD(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}${month}${day}`;
}

function toErrorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}
