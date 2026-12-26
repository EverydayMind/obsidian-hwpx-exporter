import { XMLParser } from 'fast-xml-parser';
import { DOMParser } from '@xmldom/xmldom';
import { NS, escapeRegex, findMaxAttrValue } from './xmlText';
import type { StyleInfo, AlignValue } from '../types';
import type { SpaceBeforeShapes } from './spaceBeforeSpacers';

type ActiveFormats = Set<string>;
type ParaPrMargins = Readonly<{ prev: number; left: number; right: number; intent: number }>;

/** Korean fonts whose files draw `·` and curly quotes as wide as a Hangul syllable. */
const WIDE_MARK_FONT = /^(?:HY|휴먼|한양|양재|Y[jJ] |MD)|안상수|^(?:바탕|돋움|굴림|궁서)체$|^(?:Batang|Dotum|Gulim|Gungsuh)Che$/;
/** Fonts whose letters, digits and marks all have one width (0.5 to 0.6 em). */
const FIXED_PITCH_FONT = /^(?:바탕|돋움|굴림|궁서)체$|^(?:Batang|Dotum|Gulim|Gungsuh)Che$|Courier|Consol|Cascadia|Coding|Mono(?![a-z])/;

/** Owns header property definitions, derived styles, caches and id allocation. */
export class StyleRegistry {
    public dynamicStyleMap: Record<number, StyleInfo> = {};
    public normalStyleId = '0';
    public normalParaPrId = '1';
    private headerXmlObj: Record<string, unknown> = {};
    private maxCharPrId = 0;
    private maxParaPrId = 0;
    private maxNumberingId = 0;
    private firstBorderFillId = '1';
    private maxBorderFillId = 0;
    private gridBorderFillId: string | null = null;
    private charPrCache: Map<string, number> = new Map();
    private observedStyleCache = new Map<string, { bold: boolean; italic: boolean; height: number | null; color: string | null; fonts: Record<string, string>; ratio: Record<string, number>; spacing: Record<string, number> } | null>();
    private observedFontCache: Map<string, string | null> | null = null;
    private observedScriptCache = new Map<string, 'normal' | 'superscript' | 'subscript' | 'unknown'>();
    private charPrMetricsCache = new Map<string, { height: number; hangulRatio: number; latinRatio: number; hangulSpacing: number; latinSpacing: number; wideMarks: boolean; fixedPitch: boolean }>();
    private ambiguousCharPrIds = false;
    public readonly headerXmlRaw: string;
    private extraCharPrXml = '';
    private extraParaPrXml = '';
    private extraNumberingXml = '';
    private extraBorderFillXml = '';
    private alignedParaPrCache: Map<string, string> = new Map();
    private paraPrMarginsCache = new Map<string, ParaPrMargins>();
    private spaceBeforeCache = new Map<string, SpaceBeforeShapes | null>();
    private keepWithNextCache = new Map<string, string>();
    public inlineFormatStyle: Record<string, {
        textColor?: string;
        shadeColor?: string;
        fontRefXml?: string;
        bold?: boolean;
        italic?: boolean;
        strikeoutShape?: string;
        strikeoutColor?: string;
        underlineType?: string;
        underlineShape?: string;
        underlineColor?: string;
    }> = {};

    constructor(sourceXml: string) {
        this.headerXmlRaw = sourceXml;
        this.parseStylesAndInitXml(sourceXml);
    }

    get hasChanges(): boolean {
        return !!(this.extraCharPrXml || this.extraParaPrXml || this.extraNumberingXml || this.extraBorderFillXml);
    }

    /**
     * Lines of a table for which the template has no cells. The first definition of a file made by
     * Hangul draws nothing, so the plain grid of the file is looked up, or added when it has none.
     */
    get tableBorderFillId(): string {
        return this.gridBorderFillId ??= this.findGridBorderFill() ?? this.addGridBorderFill();
    }

    private findGridBorderFill(): string | null {
        const grids = [...this.headerXmlRaw.matchAll(/<hh:borderFill\b[^>]*\bid="(\d+)"[^>]*?(?<!\/)>([\s\S]*?)<\/hh:borderFill>/g)]
            .filter(([, , xml]) => isPlainGrid(xml));
        const thin = grids.find(([, , xml]) => (xml.match(/<hh:(?:left|right|top|bottom)Border\b[^>]*\bwidth="0\.12 mm"/g) ?? []).length === 4);
        return (thin ?? grids[0])?.[1] ?? null;
    }

    private addGridBorderFill(): string {
        if (!this.headerXmlRaw.includes('</hh:borderFills>')) return this.firstBorderFillId;
        const id = String(++this.maxBorderFillId);
        const side = (name: string) => `<hh:${name}Border type="SOLID" width="0.12 mm" color="#000000"/>`;
        this.extraBorderFillXml += `<hh:borderFill id="${id}" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">` +
            '<hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>' +
            `${['left', 'right', 'top', 'bottom'].map(side).join('')}<hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/></hh:borderFill>`;
        return id;
    }

    private parseStylesAndInitXml(headerXml: string): void {
        try {
            const parser = new XMLParser({
                ignoreAttributes: false,
                attributeNamePrefix: '@_',
                isArray: (name) => ['charPr', 'paraPr', 'style', 'borderFill', 'numberings', 'paraHead'].includes(name),
            });
            this.headerXmlObj = parser.parse(headerXml) as Record<string, unknown>;

            // Find max charPr / paraPr IDs
            const charPrs = findAll(this.headerXmlObj, 'hh:charPr');
            if (charPrs.length > 4096) this.ambiguousCharPrIds = true;
            const charPrIds = new Set<string>();
            for (const c of charPrs) {
                const text = attrText(c, '@_id', '');
                if (!/^\d+$/.test(text) || charPrIds.has(text)) this.ambiguousCharPrIds = true;
                charPrIds.add(text);
                const id = parseInt(text || '0', 10);
                if (id > this.maxCharPrId) this.maxCharPrId = id;
            }
            const paraPrs = findAll(this.headerXmlObj, 'hh:paraPr');
            for (const p of paraPrs) {
                const id = parseInt(attrText(p, '@_id', '0'), 10);
                if (id > this.maxParaPrId) this.maxParaPrId = id;
            }

            // New tables must not reference a borderFill id that is not present in header.xml.
            const borderFills = findAll(this.headerXmlObj, 'hh:borderFill');
            let maxBf = 0;
            let firstBf: string | null = null;
            for (const bf of borderFills) {
                const idText = attrText(bf, '@_id', '0');
                const id = parseInt(idText, 10);
                if (firstBf === null && idText) firstBf = idText;
                if (id > maxBf) maxBf = id;
            }
            this.firstBorderFillId = firstBf ?? (maxBf > 0 ? String(maxBf) : '1');
            this.maxBorderFillId = maxBf;

            // Find normal style (id=0)
            const styles = findAll(this.headerXmlObj, 'hh:style');
            let normalStyle = styles.find((s) => String(s['@_id']) === '0') ?? styles[0];
            if (normalStyle) {
                this.normalStyleId = attrText(normalStyle, '@_id', '0');
                this.normalParaPrId = attrText(normalStyle, '@_paraPrIDRef', '1');
            }

            // Map outline levels to styles
            const levelToParaPr: Record<number, string> = {};
            for (const pp of paraPrs) {
                const pId = attrText(pp, '@_id', '');
                const headings = findAll(pp, 'hh:heading');
                for (const h of headings) {
                    if (h['@_type'] === 'OUTLINE' && h['@_level'] !== undefined) {
                        const lvl = parseInt(attrText(h, '@_level', ''), 10);
                        if (!(lvl in levelToParaPr)) levelToParaPr[lvl] = pId;
                    }
                }
            }

            const paraPrToStyleInfo: Record<string, { style_id: string; char_pr_id: string }> = {};
            for (const s of styles) {
                const sId = attrText(s, '@_id', '');
                const pRef = attrText(s, '@_paraPrIDRef', '');
                const cRef = attrText(s, '@_charPrIDRef', '');
                if (pRef && !(pRef in paraPrToStyleInfo)) {
                    paraPrToStyleInfo[pRef] = { style_id: sId, char_pr_id: cRef };
                }
            }

            for (const [levelStr, pId] of Object.entries(levelToParaPr)) {
                const level = parseInt(levelStr, 10);
                if (pId in paraPrToStyleInfo) {
                    const info = paraPrToStyleInfo[pId];
                    this.dynamicStyleMap[level] = {
                        style_id: info.style_id,
                        para_pr_id: pId,
                        char_pr_id: info.char_pr_id,
                    };
                }
            }
        } catch (e) {
            this.ambiguousCharPrIds = true;
            console.error('[md2hwpx] Failed to parse header.xml:', e);
        }
    }

    // ============================================================
    // Placeholder style loading
    // ============================================================

    public extractHeaderParaPrXml(paraPrId: string): string | null {
        const xml = this.propertyXml('paraPr', paraPrId, this.headerXmlRaw + this.extraParaPrXml);
        return xml?.endsWith('/>') ? xml.slice(0, -2) + '></hh:paraPr>' : xml;
    }

    public readCharPrDelta(xml: string, bodyXml: string): typeof this.inlineFormatStyle[string] {
        const delta: typeof this.inlineFormatStyle[string] = {};
        const textColor = this.charPrAttrFromXml(xml, 'textColor');
        if (textColor && textColor !== 'none' && textColor !== this.charPrAttrFromXml(bodyXml, 'textColor')) {
            delta.textColor = textColor;
        }
        const shadeColor = this.charPrAttrFromXml(xml, 'shadeColor');
        if (shadeColor && shadeColor !== (this.charPrAttrFromXml(bodyXml, 'shadeColor') ?? 'none')) {
            delta.shadeColor = shadeColor;
        }
        const fontRef = xml.match(/<hh:fontRef\b[^>]*\/>/)?.[0];
        if (fontRef && fontRef !== bodyXml.match(/<hh:fontRef\b[^>]*\/>/)?.[0]) {
            delta.fontRefXml = fontRef;
        }
        if (/<hh:bold\b/.test(xml) && !/<hh:bold\b/.test(bodyXml)) delta.bold = true;
        if (/<hh:italic\b/.test(xml) && !/<hh:italic\b/.test(bodyXml)) delta.italic = true;

        const underline = xml.match(/<hh:underline\b[^>]*\/>/)?.[0] ?? '';
        const underlineType = underline.match(/type="([^"]+)"/)?.[1];
        if (underlineType && underlineType !== 'NONE' && underline !== bodyXml.match(/<hh:underline\b[^>]*\/>/)?.[0]) {
            delta.underlineType = underlineType;
            delta.underlineShape = underline.match(/shape="([^"]+)"/)?.[1] ?? 'SOLID';
            delta.underlineColor = underline.match(/color="([^"]+)"/)?.[1] ?? '#000000';
        }
        const strikeout = xml.match(/<hh:strikeout\b[^>]*\/>/)?.[0] ?? '';
        const strikeoutShape = strikeout.match(/shape="([^"]+)"/)?.[1];
        if (strikeoutShape && strikeoutShape !== 'NONE' && strikeout !== bodyXml.match(/<hh:strikeout\b[^>]*\/>/)?.[0]) {
            delta.strikeoutShape = strikeoutShape;
            delta.strikeoutColor = strikeout.match(/color="([^"]+)"/)?.[1] ?? '#000000';
        }
        return delta;
    }

    /** charPr for `formats` on top of `baseId`; reuses the base when the newest format adds nothing. */
    public getInlineFormatCharPrId(baseId: string, formats: ActiveFormats, format: string): string {
        const delta = this.inlineFormatStyle[format];
        if (!delta || Object.keys(delta).length === 0) return baseId;
        return this.getCharPrId(baseId, formats);
    }

    public charPrAttr(charPrId: string, name: string): string | null {
        const xml = this.extractCharPrXml(charPrId);
        return xml ? this.charPrAttrFromXml(xml, name) : null;
    }

    public charPrAttrFromXml(xml: string, name: string): string | null {
        const openTag = xml.match(/^<hh:charPr\b[^>]*?\/?>/)?.[0] ?? '';
        return openTag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? null;
    }

    /** Deltas of the active formats, innermost-wins order (link/code last). */
    private activeFormatDeltas(formats: ActiveFormats): Array<typeof this.inlineFormatStyle[string]> {
        return INLINE_FORMAT_ORDER
            .filter((format) => formats.has(format) && this.inlineFormatStyle[format])
            .map((format) => this.inlineFormatStyle[format]);
    }

    public getCharPrId(baseId: string, formats: ActiveFormats): string {
        const key = `${baseId}|${[...formats].sort().join(',')}`;
        if (this.charPrCache.has(key)) {
            return String(this.charPrCache.get(key));
        }

        this.maxCharPrId++;
        const newId = this.maxCharPrId;
        this.charPrCache.set(key, newId);

        this.extraCharPrXml += this.buildDerivedCharPrXml(baseId, String(newId), formats);

        return String(newId);
    }

    private buildDerivedCharPrXml(baseId: string, newId: string, formats: ActiveFormats): string {
        const baseXml = this.extractCharPrXml(baseId);
        if (!baseXml) {
            return `<hh:charPr id="${newId}" xmlns:hh="${NS.hh}">${this.buildFormatCharPrXml('', formats)}</hh:charPr>`;
        }

        const selfClosingMatch = baseXml.match(/^<hh:charPr\b([^>]*)\/>$/);
        if (selfClosingMatch) {
            const attrs = this.applyTextColorOverride(this.rewriteCharPrAttributes(selfClosingMatch[1], newId), formats);
            return `<hh:charPr${attrs}>${this.buildFormatCharPrXml('', formats)}</hh:charPr>`;
        }

        const fullMatch = baseXml.match(/^<hh:charPr\b([^>]*)>([\s\S]*?)<\/hh:charPr>$/);
        if (!fullMatch) {
            return `<hh:charPr id="${newId}" xmlns:hh="${NS.hh}">${this.buildFormatCharPrXml('', formats)}</hh:charPr>`;
        }

        const attrs = this.applyTextColorOverride(this.rewriteCharPrAttributes(fullMatch[1], newId), formats);
        const innerXml = fullMatch[2] ?? '';
        return `<hh:charPr${attrs}>${this.applyFormatCharPrXml(innerXml, formats)}</hh:charPr>`;
    }

    public extractCharPrXml(charPrId: string): string | null {
        return this.propertyXml('charPr', charPrId, this.headerXmlRaw + this.extraCharPrXml);
    }

    /** Unknown or ambiguous declarations must never be reported as normal. */
    public observedScriptState(id: string): 'normal' | 'superscript' | 'subscript' | 'unknown' {
        if (this.ambiguousCharPrIds) return 'unknown';
        const cached = this.observedScriptCache.get(id);
        if (cached) return cached;
        let result: 'normal' | 'superscript' | 'subscript' | 'unknown' = 'unknown';
        const xml = this.extractCharPrXml(id);
        if (xml) {
            try {
                const doc = new DOMParser().parseFromString(`<root xmlns:hh="${NS.hh}">${xml}</root>`, 'application/xml');
                const chars = doc.getElementsByTagNameNS(NS.hh, 'charPr');
                const node = chars.length === 1 ? chars.item(0) : null;
                if (node && !Array.from(node.attributes).some(attr => /^(?:supscript|superscript|subscript)$/.test(attr.localName ?? ''))) {
                    const descendants = Array.from(node.getElementsByTagName('*')).filter(child => /^(?:supscript|superscript|subscript)$/.test(child.localName ?? ''));
                    const direct = descendants.filter(child => child.parentNode === node && child.namespaceURI === NS.hh);
                    if (descendants.length === direct.length && direct.length === 0) result = 'normal';
                    else if (descendants.length === 1 && direct.length === 1) {
                        if (direct[0].localName === 'supscript') result = 'superscript';
                        else if (direct[0].localName === 'subscript') result = 'subscript';
                    }
                }
            } catch { /* Malformed or unsupported template style remains unknown. */ }
        }
        this.observedScriptCache.set(id, result);
        return result;
    }

    private parseCharPrMetricsXml(xml: string): { height: number | null; ratio: Record<string, number>; spacing: Record<string, number> } {
        const rawHeight = this.charPrAttrFromXml(xml, 'height');
        const height = rawHeight && /^\d+$/.test(rawHeight) ? Number(rawHeight) : null;
        const ratio: Record<string, number> = {};
        const spacing: Record<string, number> = {};
        const ratioXml = xml.match(/<hh:ratio\b[^>]*\/?>/)?.[0] ?? '';
        const spacingXml = xml.match(/<hh:spacing\b[^>]*\/?>/)?.[0] ?? '';
        for (const language of ['hangul', 'latin', 'hanja', 'japanese', 'other', 'symbol', 'user']) {
            for (const [source, target] of [[ratioXml, ratio], [spacingXml, spacing]] as const) {
                const match = source.match(new RegExp(`\\b${language}="([-+]?\\d+(?:\\.\\d+)?)"`));
                if (match && Number.isFinite(Number(match[1]))) target[language] = Number(match[1]);
            }
        }
        return { height, ratio, spacing };
    }

    /** Font height, width ratios and letter spacing for table column width estimates. */
    public charPrMetrics(charPrId: string): {
        height: number;
        hangulRatio: number;
        latinRatio: number;
        hangulSpacing: number;
        latinSpacing: number;
        wideMarks: boolean;
        fixedPitch: boolean;
    } {
        const cached = this.charPrMetricsCache.get(charPrId);
        if (cached) return cached;
        const xml = this.extractCharPrXml(charPrId);
        const parsed = xml ? this.parseCharPrMetricsXml(xml) : null;
        // Hangul takes `·` and curly quotes from the Latin font.
        const latinFont = this.fontNames().get(`latin/${xml?.match(/<hh:fontRef\b[^>]*\blatin="(\d+)"/)?.[1]}`) ?? '';
        const metrics = {
            height: parsed?.height && parsed.height > 0 ? parsed.height : 1000,
            hangulRatio: parsed?.ratio.hangul ?? 100,
            latinRatio: parsed?.ratio.latin ?? 100,
            hangulSpacing: parsed?.spacing.hangul ?? 0,
            latinSpacing: parsed?.spacing.latin ?? 0,
            wideMarks: WIDE_MARK_FONT.test(latinFont),
            fixedPitch: FIXED_PITCH_FONT.test(latinFont),
        };
        if (xml) this.charPrMetricsCache.set(charPrId, metrics);
        return metrics;
    }

    /** Font names by `language/id`; an id defined twice is ambiguous and reads as null. */
    private fontNames(): Map<string, string | null> {
        if (!this.observedFontCache) {
            const fonts = new Map<string, string | null>();
            for (const face of findAll(this.headerXmlObj, 'hh:fontface')) {
                const language = attrText(face, '@_lang', '').toLowerCase();
                for (const font of findAll(face, 'hh:font')) {
                    const key = attrText(font, '@_id', ''), name = attrText(font, '@_face', '').normalize('NFC').trim();
                    if (language && /^\d+$/.test(key)) {
                        const index = `${language}/${key}`;
                        fonts.set(index, fonts.has(index) ? null : name || null);
                    }
                }
            }
            this.observedFontCache = fonts;
        }
        return this.observedFontCache;
    }

    /** Returns true only for a measured difference; different IDs alone prove nothing. */
    public observedCharStyleDifference(left: string, right: string): boolean | null {
        if (this.ambiguousCharPrIds) return null;
        const style = (id: string) => {
            if (this.observedStyleCache.has(id)) return this.observedStyleCache.get(id) ?? null;
            const xml = this.extractCharPrXml(id);
            if (!xml) { this.observedStyleCache.set(id, null); return null; }
            const { height, ratio, spacing } = this.parseCharPrMetricsXml(xml);
            const rawColor = this.charPrAttrFromXml(xml, 'textColor');
            const color = rawColor && /^#[a-f0-9]{6}$/i.test(rawColor) ? rawColor.toUpperCase() : null;
            const ref = xml.match(/<hh:fontRef\b[^>]*\/?>/)?.[0] ?? '';
            const fonts: Record<string, string> = {};
            for (const language of ['hangul', 'latin', 'hanja', 'japanese', 'other', 'symbol', 'user']) {
                const idMatch = ref.match(new RegExp(`\\b${language}="(\\d+)"`));
                const name = idMatch ? this.fontNames().get(`${language}/${idMatch[1]}`) : undefined;
                if (name) fonts[language] = name;
            }
            const value = { bold: /<hh:bold\b/.test(xml), italic: /<hh:italic\b/.test(xml), height, color, fonts, ratio, spacing };
            this.observedStyleCache.set(id, value);
            return value;
        };
        const a = style(left), b = style(right);
        if (!a || !b) return null;
        if (left === right) return false;
        if (a.bold !== b.bold || a.italic !== b.italic || (a.height !== null && b.height !== null && a.height !== b.height) ||
            (a.color !== null && b.color !== null && a.color !== b.color) ||
            Object.keys(a.fonts).some(language => b.fonts[language] !== undefined && a.fonts[language] !== b.fonts[language]) ||
            Object.keys(a.ratio).some(language => b.ratio[language] !== undefined && a.ratio[language] !== b.ratio[language]) ||
            Object.keys(a.spacing).some(language => b.spacing[language] !== undefined && a.spacing[language] !== b.spacing[language])) return true;
        return null;
    }

    private propertyXml(tag: string, id: string, source: string): string | null {
        // Match the opening tag before choosing the self-closing/full branch.
        // Otherwise a self-closing definition swallows the next full definition.
        const pattern = new RegExp(
            `<hh:${tag}\\b(?=[^>]*\\bid="${escapeRegex(id)}")[^>]*?(?:/>|>[\\s\\S]*?<\\/hh:${tag}>)`
        );
        return source.match(pattern)?.[0] ?? null;
    }

    /** Override the charPr's textColor/shadeColor attributes when an active inline format asks for it. */
    private applyTextColorOverride(attrs: string, formats: ActiveFormats): string {
        let result = attrs;
        for (const name of ['textColor', 'shadeColor'] as const) {
            let value: string | undefined;
            for (const delta of this.activeFormatDeltas(formats)) {
                value = delta[name] ?? value;
            }
            if (!value) continue;
            const pattern = new RegExp(`\\b${name}="[^"]*"`);
            result = pattern.test(result) ? result.replace(pattern, `${name}="${value}"`) : `${result} ${name}="${value}"`;
        }
        return result;
    }

    private rewriteCharPrAttributes(attrs: string, newId: string): string {
        let rewritten = attrs;
        if (/\bid="[^"]*"/.test(rewritten)) {
            rewritten = rewritten.replace(/\bid="[^"]*"/, `id="${newId}"`);
        } else {
            rewritten = ` id="${newId}"${rewritten}`;
        }
        if (!/\sxmlns:hh=/.test(rewritten)) {
            rewritten += ` xmlns:hh="${NS.hh}"`;
        }
        return rewritten;
    }

    private applyFormatCharPrXml(existingInnerXml: string, formats: ActiveFormats): string {
        let xml = existingInnerXml;
        let attrs = '';
        const deltas = this.activeFormatDeltas(formats);

        if (formats.has('superscript') || formats.has('subscript')) {
            xml = xml.replace(/<hh:(supscript|subscript)\b[^>]*\/>|<hh:(supscript|subscript)\b[^>]*>[\s\S]*?<\/hh:\2>/g, '');
            attrs += formats.has('superscript') ? '<hh:supscript/>' : '<hh:subscript/>';
        }

        if ((formats.has('bold') || deltas.some((d) => d.bold)) && !/<hh:bold\b/.test(xml)) {
            attrs += '<hh:bold/>';
        }
        if ((formats.has('italic') || deltas.some((d) => d.italic)) && !/<hh:italic\b/.test(xml)) {
            attrs += '<hh:italic/>';
        }

        // Explicit ~~/<u> use their template look or a plain default; a
        // link/code delta that carries a decoration wins after that.
        let strikeoutTag: string | null = null;
        let underlineTag: string | null = null;
        let fontRefXml: string | null = null;
        if (formats.has('strikeout')) {
            const so = this.inlineFormatStyle['strikeout'];
            strikeoutTag = `<hh:strikeout shape="${so?.strikeoutShape ?? 'SOLID'}" color="${so?.strikeoutColor ?? '#000000'}"/>`;
        }
        if (formats.has('underline')) {
            const un = this.inlineFormatStyle['underline'];
            underlineTag = `<hh:underline type="${un?.underlineType ?? 'BOTTOM'}" shape="${un?.underlineShape ?? 'SOLID'}" color="${un?.underlineColor ?? '#000000'}"/>`;
        }
        for (const delta of deltas) {
            if (delta.strikeoutShape) {
                strikeoutTag = `<hh:strikeout shape="${delta.strikeoutShape}" color="${delta.strikeoutColor ?? '#000000'}"/>`;
            }
            if (delta.underlineType) {
                underlineTag = `<hh:underline type="${delta.underlineType}" shape="${delta.underlineShape ?? 'SOLID'}" color="${delta.underlineColor ?? '#000000'}"/>`;
            }
            fontRefXml = delta.fontRefXml ?? fontRefXml;
        }
        for (const [tag, pattern] of [
            [fontRefXml, /<hh:fontRef\b[^>]*\/>/],
            [strikeoutTag, /<hh:strikeout\b[^>]*\/>/],
            [underlineTag, /<hh:underline\b[^>]*\/>/],
        ] as const) {
            if (!tag) continue;
            if (pattern.test(xml)) {
                xml = xml.replace(pattern, tag);
            } else {
                attrs += tag;
            }
        }
        return xml + attrs;
    }

    private buildFormatCharPrXml(existingInnerXml: string, formats: ActiveFormats): string {
        return this.applyFormatCharPrXml(existingInnerXml, formats).slice(existingInnerXml.length);
    }

    // ============================================================
    // ParaPr helpers
    // ============================================================

    public getOrCreateIndentParaPr(leftIndent: number, baseParaPrId: string): string {
        const key = `indent_${baseParaPrId}_${leftIndent}`;
        if (this.alignedParaPrCache.has(key)) return this.alignedParaPrCache.get(key)!;

        this.maxParaPrId++;
        const newId = String(this.maxParaPrId);
        this.alignedParaPrCache.set(key, newId);

        const baseParaPrXml = this.extractHeaderParaPrXml(baseParaPrId);
        if (baseParaPrXml) {
            let cloned = baseParaPrXml.replace(
                /(<hh:paraPr\b[^>]*\bid=")[^"]+("[^>]*>)/,
                `$1${newId}$2`
            );
            let replacedLeftMargin = false;
            cloned = cloned.replace(
                /(<hc:left\b[^>]*\bvalue=")(-?\d+)(")/g,
                (_match, prefix: string, currentValue: string, suffix: string) => {
                    replacedLeftMargin = true;
                    return `${prefix}${Number(currentValue) + leftIndent}${suffix}`;
                }
            );
            if (!replacedLeftMargin) {
                cloned = cloned.replace(
                    '</hh:paraPr>',
                    `<hh:margin><hc:intent value="0" unit="HWPUNIT"/>` +
                    `<hc:left value="${leftIndent}" unit="HWPUNIT"/>` +
                    `<hc:right value="0" unit="HWPUNIT"/>` +
                    `<hc:prev value="0" unit="HWPUNIT"/>` +
                    `<hc:next value="0" unit="HWPUNIT"/></hh:margin></hh:paraPr>`
                );
            }
            this.extraParaPrXml += cloned;
        } else {
            this.extraParaPrXml += `<hh:paraPr id="${newId}" xmlns:hh="${NS.hh}" xmlns:hc="${NS.hc}">` +
                `<hh:margin><hc:intent value="0" unit="HWPUNIT"/>` +
                `<hc:left value="${leftIndent}" unit="HWPUNIT"/>` +
                `<hc:right value="0" unit="HWPUNIT"/>` +
                `<hc:prev value="0" unit="HWPUNIT"/>` +
                `<hc:next value="0" unit="HWPUNIT"/></hh:margin>` +
                `<hh:lineSpacing type="PERCENT" value="100" unit="HWPUNIT"/>` +
                `</hh:paraPr>`;
        }

        return newId;
    }

    /**
     * Clone a template paraPr with a different horizontal alignment. AlignDefault,
     * an already matching alignment, or a paraPr missing from the template keep
     * the template's paragraph shape unchanged.
     */
    public getOrCreateAlignedParaPr(baseParaPrId: string, align: AlignValue | undefined): string {
        const horizontal = align === 'AlignLeft' ? 'LEFT'
            : align === 'AlignCenter' ? 'CENTER'
                : align === 'AlignRight' ? 'RIGHT' : null;
        if (!horizontal) return baseParaPrId;

        const key = `align_${baseParaPrId}_${horizontal}`;
        const cached = this.alignedParaPrCache.get(key);
        if (cached) return cached;

        const baseParaPrXml = this.extractHeaderParaPrXml(baseParaPrId);
        if (!baseParaPrXml) return baseParaPrId;
        const current = baseParaPrXml.match(/<hh:align\b[^>]*\bhorizontal="([A-Z_]+)"/)?.[1];
        if (current === horizontal) return baseParaPrId;

        this.maxParaPrId++;
        const newId = String(this.maxParaPrId);
        let cloned = baseParaPrXml.replace(/(<hh:paraPr\b[^>]*\bid=")[^"]+("[^>]*>)/, `$1${newId}$2`);
        cloned = current
            ? cloned.replace(/(<hh:align\b[^>]*\bhorizontal=")[A-Z_]+(")/g, `$1${horizontal}$2`)
            : cloned.replace(/^(<hh:paraPr\b[^>]*>)/, `$1<hh:align horizontal="${horizontal}" vertical="BASELINE"/>`);
        this.extraParaPrXml += cloned;
        this.alignedParaPrCache.set(key, newId);
        return newId;
    }

    /**
     * Clone an auto-numbered paraPr (heading type NUMBER) onto a fresh copy of
     * its numbering definition whose level starts at `start`. Paragraphs that
     * share a numbering keep counting across the document in Hangul, so each
     * ordered list needs its own instance to restart. Anything that cannot be
     * resolved in the template keeps the original paraPr.
     */
    public getRestartedNumberingParaPr(paraPrId: string, start: number): string {
        const paraPrXml = this.extractHeaderParaPrXml(paraPrId);
        const heading = paraPrXml?.match(/<hh:heading\b[^>]*\btype="NUMBER"[^>]*\/?>/)?.[0];
        const numberingId = heading?.match(/\bidRef="(\d+)"/)?.[1];
        if (!paraPrXml || !heading || !numberingId) return paraPrId;
        const numberingXml = this.headerXmlRaw.match(new RegExp(
            `<hh:numbering\\b[^>]*\\bid="${numberingId}"[^>]*>[\\s\\S]*?<\\/hh:numbering>`
        ))?.[0];
        if (!numberingXml) return paraPrId;

        this.maxNumberingId = Math.max(
            this.maxNumberingId,
            findMaxAttrValue(this.headerXmlRaw, /<hh:numbering\b[^>]*\bid="(\d+)"/g)
        ) + 1;
        const newNumberingId = String(this.maxNumberingId);
        const headLevel = Number(heading.match(/\blevel="(\d+)"/)?.[1] ?? 0) + 1;
        const safeStart = Math.max(0, Math.floor(start));
        this.extraNumberingXml += numberingXml
            .replace(/^(<hh:numbering\b[^>]*\bid=")\d+(")/, `$1${newNumberingId}$2`)
            .replace(
                new RegExp(`(<hh:paraHead\\b(?=[^>]*\\blevel="${headLevel}")[^>]*\\bstart=")\\d+(")`),
                `$1${safeStart}$2`
            );

        this.maxParaPrId++;
        const newParaPrId = String(this.maxParaPrId);
        this.extraParaPrXml += paraPrXml
            .replace(/(<hh:paraPr\b[^>]*\bid=")[^"]+("[^>]*>)/, `$1${newParaPrId}$2`)
            .replace(heading, heading.replace(/\bidRef="\d+"/, `idRef="${newNumberingId}"`));
        return newParaPrId;
    }

    /**
     * Paragraph margins in HWPUNIT (pt × 100).
     * Hangul reads the HwpUnitChar case; the default branch, and a margin
     * outside a switch, hold twice the value (DECISIONS 3.10).
     */
    public paraPrMargins(paraPrId: string): ParaPrMargins {
        const cached = this.paraPrMarginsCache.get(paraPrId);
        if (cached) return cached;
        const xml = this.extractHeaderParaPrXml(paraPrId) ?? '';
        const unitCase = xml.match(/<hp:case\b[^>]*HwpUnitChar[^>]*>([\s\S]*?)<\/hp:case>/)?.[1] ?? '';
        const defaultMargins = xml.replace(/<hp:case\b[^>]*>[\s\S]*?<\/hp:case>/g, '');
        const read = (side: keyof ParaPrMargins): number => {
            const value = new RegExp(`<hc:${side}\\b[^>]*\\bvalue="(-?\\d+)"`);
            const fromCase = unitCase.match(value)?.[1];
            return fromCase === undefined ? Math.trunc(Number(defaultMargins.match(value)?.[1] ?? 0) / 2) : Number(fromCase);
        };
        const margins = { prev: read('prev'), left: read('left'), right: read('right'), intent: read('intent') };
        if (xml) this.paraPrMarginsCache.set(paraPrId, margins);
        return margins;
    }

    public paraPrSpaceBefore(paraPrId: string): number {
        return this.paraPrMargins(paraPrId).prev;
    }

    /**
     * Paragraph shapes that put a paragraph's space before into a blank
     * paragraph of the same height (SPACE_BEFORE_AS_EMPTY_PARAGRAPH,
     * DECISIONS 3.13). `main` is the shape without space before; a page break
     * before moves to `spacer`, the blank paragraph's shape: no spacing, 100%
     * line spacing (its height is then its character height), no numbering,
     * kept with the next paragraph. The blank paragraph keeps the paragraph
     * border, so the space stays inside a box as before (Hangul paints space
     * before inside the border, DECISIONS 3.12). Hangul joins two adjacent
     * paragraphs into one box only when both have `connect="1"`, so an
     * unconnected box gets `connect="1"` on both shapes (`connectsBox`); the
     * caller uses those only between unconnected neighbours. Null without a
     * positive space before.
     */
    public getSpaceBeforeShapes(paraPrId: string): SpaceBeforeShapes | null {
        const cached = this.spaceBeforeCache.get(paraPrId);
        if (cached !== undefined) return cached;
        const base = this.extractHeaderParaPrXml(paraPrId);
        const height = this.paraPrSpaceBefore(paraPrId);
        if (!base || !(height > 0)) {
            this.spaceBeforeCache.set(paraPrId, null);
            return null;
        }
        const border = base.match(/<hh:border\b[^>]*>/)?.[0] ?? '';
        const fillId = border.match(/\bborderFillIDRef="([^"]*)"/)?.[1];
        const fill = fillId ? this.propertyXml('borderFill', fillId, this.headerXmlRaw) : null;
        const connectsBox = !!fill && borderFillVisible(fill) && !/\bconnect="1"/.test(border);
        const zero = (xml: string, side: 'prev' | 'next'): string =>
            xml.replace(new RegExp(`(<hc:${side}\\b[^>]*\\bvalue=")-?\\d+(")`, 'g'), '$10$2');
        const setAttr = (xml: string, tag: string, name: string, value: string): string =>
            xml.replace(new RegExp(`(<hh:${tag}\\b[^>]*\\b${name}=")[^"]*(")`, 'g'), `$1${value}$2`);
        const connect = (xml: string): string => !connectsBox ? xml : xml.replace(/<hh:border\b[^>]*>/g, (tag) =>
            /\bconnect="/.test(tag) ? tag.replace(/\bconnect="[^"]*"/, 'connect="1"') : tag.replace(/\s*(\/?>)$/, ' connect="1"$1'));
        const add = (xml: string): string => {
            this.maxParaPrId++;
            const id = String(this.maxParaPrId);
            this.extraParaPrXml += connect(xml).replace(/(<hh:paraPr\b[^>]*\bid=")[^"]+(")/, `$1${id}$2`);
            return id;
        };
        const lineSpacing = /<hh:lineSpacing\b[^>]*?(?:\/>|>[\s\S]*?<\/hh:lineSpacing>)/g;
        const fullLine = '<hh:lineSpacing type="PERCENT" value="100" unit="HWPUNIT"/>';
        const main = setAttr(zero(base, 'prev'), 'breakSetting', 'pageBreakBefore', '0');
        let spacer = zero(zero(base, 'prev'), 'next')
            .replace(/<hh:heading\b[^>]*?(?:\/>|>[\s\S]*?<\/hh:heading>)/g, '<hh:heading type="NONE" idRef="0" level="0"/>');
        spacer = /<hh:lineSpacing\b/.test(spacer) ? spacer.replace(lineSpacing, fullLine) : spacer.replace(/<\/hh:margin>/g, `</hh:margin>${fullLine}`);
        spacer = setAttr(setAttr(spacer, 'paraPr', 'fontLineHeight', '0'), 'breakSetting', 'keepWithNext', '1');
        const shapes = { main: add(main), spacer: add(spacer), height, connectsBox };
        this.spaceBeforeCache.set(paraPrId, shapes);
        return shapes;
    }

    public getOrCreateKeepWithNextParaPr(paraPrId: string): string {
        const cached = this.keepWithNextCache.get(paraPrId);
        if (cached !== undefined) return cached;
        const base = this.extractHeaderParaPrXml(paraPrId);
        if (!base) return paraPrId;
        const breakSetting = /<hh:breakSetting\b[^>]*>/g;
        const updated = base.replace(breakSetting, (tag) => /\bkeepWithNext=/.test(tag)
            ? tag.replace(/\bkeepWithNext="[^"]*"/, 'keepWithNext="1"')
            : tag.replace(/\s*(\/?>)$/, ' keepWithNext="1"$1'));
        const withKeep = breakSetting.test(base) ? updated : base.replace(
            /<hh:(?:margin|lineSpacing|border)\b|<hp:switch\b|<\/hh:paraPr>/,
            '<hh:breakSetting keepWithNext="1"/>$&'
        );
        const id = withKeep === base ? paraPrId : String(++this.maxParaPrId);
        if (id !== paraPrId) {
            this.extraParaPrXml += withKeep.replace(/(<hh:paraPr\b[^>]*\bid=")[^"]+("[^>]*>)/, `$1${id}$2`);
        }
        this.keepWithNextCache.set(paraPrId, id);
        return id;
    }

    /** Whether a paragraph shape's border has `connect="1"`: Hangul joins it with a neighbour that has it too. */
    public paraPrConnected(paraPrId: string): boolean {
        const xml = this.propertyXml('paraPr', paraPrId, this.headerXmlRaw + this.extraParaPrXml);
        return /<hh:border\b[^>]*\bconnect="1"/.test(xml ?? '');
    }

    /** A copy of a character shape with another height (pt × 100). */
    public getOrCreateSizedCharPr(baseId: string, height: number): string {
        const key = `${baseId}|height=${height}`;
        const cached = this.charPrCache.get(key);
        if (cached !== undefined) return String(cached);
        const baseXml = this.extractCharPrXml(baseId);
        if (!baseXml || this.charPrAttrFromXml(baseXml, 'height') === String(height)) return baseId;
        this.maxCharPrId++;
        const newId = this.maxCharPrId;
        this.charPrCache.set(key, newId);
        const open = baseXml.match(/^<hh:charPr\b([^>]*?)(\/?)>/);
        const attrs = this.rewriteCharPrAttributes(open?.[1] ?? '', String(newId));
        const sized = /\bheight="[^"]*"/.test(attrs) ? attrs.replace(/\bheight="[^"]*"/, `height="${height}"`) : `${attrs} height="${height}"`;
        this.extraCharPrXml += `<hh:charPr${sized}${open?.[2] ?? ''}>` + baseXml.slice(open?.[0].length ?? baseXml.length);
        return String(newId);
    }

    // ============================================================
    // XML building helpers
    // ============================================================

    public injectIntoHeaderXml(headerXml: string): string {
        let xml = headerXml;

        if (this.extraCharPrXml) {
            xml = this.injectIntoHeaderCollection(xml, 'hh:charPrs', this.extraCharPrXml, 'charPr') ??
                this.injectIntoHeaderCollection(xml, 'hh:charProperties', this.extraCharPrXml, 'charPr') ??
                xml;
        }

        if (this.extraParaPrXml) {
            xml = this.injectIntoHeaderCollection(xml, 'hh:paraPrs', this.extraParaPrXml, 'paraPr') ??
                this.injectIntoHeaderCollection(xml, 'hh:paraProperties', this.extraParaPrXml, 'paraPr') ??
                xml;
        }

        if (this.extraNumberingXml) {
            xml = this.injectIntoHeaderCollection(xml, 'hh:numberings', this.extraNumberingXml, 'numbering') ?? xml;
        }

        if (this.extraBorderFillXml) {
            xml = this.injectIntoHeaderCollection(xml, 'hh:borderFills', this.extraBorderFillXml, 'borderFill') ?? xml;
        }

        return xml;
    }

    private injectIntoHeaderCollection(
        xml: string,
        collectionTag: string,
        fragmentXml: string,
        itemTag: string
    ): string | null {
        const closeTag = `</${collectionTag}>`;
        const insertPos = xml.indexOf(closeTag);
        if (insertPos === -1) return null;

        let updated = xml.slice(0, insertPos) + fragmentXml + xml.slice(insertPos);
        const addedCount = (fragmentXml.match(new RegExp(`<hh:${itemTag}\\b`, 'g')) ?? []).length;
        if (addedCount > 0) {
            const openTagPattern = new RegExp(`(<${collectionTag}\\b[^>]*\\bitemCnt=")(\\d+)(")`);
            updated = updated.replace(openTagPattern, (_match, prefix: string, count: string, suffix: string) =>
                `${prefix}${Number(count) + addedCount}${suffix}`
            );
        }
        return updated;
    }
}

const INLINE_FORMAT_ORDER = ['bold', 'italic', 'underline', 'strikeout', 'highlight', 'link', 'code', 'math'];

/** Solid lines on all four sides and nothing else: no fill, no diagonal strokes. */
function isPlainGrid(fillXml: string): boolean {
    const sides = [...fillXml.matchAll(/<hh:(?:left|right|top|bottom)Border\b[^>]*\btype="([^"]*)"/g)];
    const strokes = [...fillXml.matchAll(/<hh:(?:slash|backSlash)\b[^>]*\btype="([^"]*)"/g)];
    const face = fillXml.match(/<hc:winBrush\b[^>]*\bfaceColor="([^"]*)"/)?.[1];
    return sides.length === 4 && sides.every(([, type]) => type === 'SOLID')
        && strokes.every(([, type]) => type === 'NONE')
        && (!face || face.toLowerCase() === 'none') && !/<hc:(?:gradation|imgBrush)\b/.test(fillXml);
}

/** A borderFill that draws something: a side line, a fill colour, a gradation or a picture. */
function borderFillVisible(fillXml: string): boolean {
    const lines = [...fillXml.matchAll(/<hh:(?:left|right|top|bottom)Border\b[^>]*\btype="([^"]*)"/g)];
    const brush = fillXml.match(/<hc:fillBrush\b[^>]*>([\s\S]*?)<\/hc:fillBrush>/)?.[1] ?? '';
    const face = brush.match(/<hc:winBrush\b[^>]*\bfaceColor="([^"]*)"/)?.[1];
    return lines.some((line) => line[1] !== 'NONE')
        || (!!face && face.toLowerCase() !== 'none')
        || /<hc:(?:gradation|imgBrush)\b/.test(brush);
}

/** Deep-search for all nodes matching a tag name in fast-xml-parser output */
/** A parsed attribute as text; fast-xml-parser gives strings (numbers if configured). */
function attrText(node: Record<string, unknown>, name: string, fallback: string): string {
    const value = node[name];
    return typeof value === 'string' || typeof value === 'number' ? String(value) : fallback;
}

function findAll(obj: unknown, tagName: string): Record<string, unknown>[] {
    const results: Record<string, unknown>[] = [];
    if (!obj || typeof obj !== 'object') return results;
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
        if (key === tagName) {
            if (Array.isArray(value)) results.push(...(value as Record<string, unknown>[]));
            else if (value && typeof value === 'object') results.push(value as Record<string, unknown>);
        } else {
            results.push(...findAll(value, tagName));
        }
    }
    return results;
}
