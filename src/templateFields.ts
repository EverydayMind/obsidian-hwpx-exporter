import { readTemplateSectionFromBytes } from './hwpx/packaging';
import { unescapeXml } from './hwpx/xmlText';
import { META_MARKER } from './templateMarkers';

export const MAX_TEMPLATE_META_FIELDS = 30;
export const MAX_TEMPLATE_META_FIELD_LENGTH = 40;

/**
 * Extracts unique {{META:...}} field names from a template's body section XML
 * (including headers and footers) in document order.
 */
export function extractTemplateMetaFields(sectionXml: string): string[] {
    if (!sectionXml.includes('{{META:')) return [];
    const fields: string[] = [];
    const seen = new Set<string>();
    for (const match of sectionXml.matchAll(META_MARKER)) {
        const name = unescapeXml(match[1]).trim();
        if (!name || [...name].length > MAX_TEMPLATE_META_FIELD_LENGTH) continue;
        const lowered = name.toLowerCase();
        if (seen.has(lowered)) continue;
        seen.add(lowered);
        fields.push(name);
        if (fields.length >= MAX_TEMPLATE_META_FIELDS) break;
    }
    return fields;
}

export async function readTemplateMetaFieldsFromBytes(
    bytes: Uint8Array | Buffer,
    signal?: AbortSignal
): Promise<string[]> {
    const sectionXml = await readTemplateSectionFromBytes(bytes, signal);
    return extractTemplateMetaFields(sectionXml);
}
