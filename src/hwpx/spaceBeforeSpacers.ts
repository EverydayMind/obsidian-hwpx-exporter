import { extractParagraphAt, extractParagraphAttr, extractParagraphStartTag, replaceParagraphAttr } from './packaging';
import { splitTopLevelParagraphs } from './xmlText';

/** Paragraph shapes that move a space before into a blank paragraph (StyleRegistry.getSpaceBeforeShapes). */
export interface SpaceBeforeShapes {
    main: string;
    spacer: string;
    height: number;
    /** The shapes connect an unconnected box, so they are used only between unconnected neighbours. */
    connectsBox: boolean;
}

export interface SpaceBeforeHost {
    /** Shapes for a paragraph shape with positive space before, else null. */
    shapes(paraPrId: string): SpaceBeforeShapes | null;
    /** Whether a paragraph shape joins the border of a neighbour that also has `connect="1"`. */
    connected(paraPrId: string): boolean;
    /** A character shape like `charPrId` with `height` (pt × 100). */
    sizedCharPr(charPrId: string, height: number): string;
    nextParagraphId(): number;
    /** The exact rewrite of one paragraph, for the output anchors. */
    rewritten?(original: string, rewritten: string): void;
    /** A paragraph that keeps its space before because a connected neighbour would join its box. */
    kept?(paraXml: string): void;
}

export interface SpaceBeforeOptions {
    /** The first paragraph merges into the template's section paragraph and stays as it is. */
    keepFirst?: boolean;
    /** Template paragraphs printed right before and after `xml`, for the border neighbours. */
    before?: string;
    after?: string;
}

/**
 * SPACE_BEFORE_AS_EMPTY_PARAGRAPH (DECISIONS 3.13): each top-level paragraph of
 * `xml` whose paragraph shape has space before gets a blank paragraph of that
 * height in front of it, and its own space before becomes 0. A page or column
 * break on the paragraph moves to the blank paragraph, so the new page starts
 * with the space as before. Paragraphs nested in cells, footnotes and other
 * sub-lists stay as they are.
 *
 * `keepFirst` leaves the first paragraph alone: the packer merges it into the
 * template's section paragraph, whose control run's character height also
 * sets that line's height, so a blank paragraph there would not have the
 * height of the space.
 *
 * Hangul joins two adjacent paragraphs into one box when both have
 * `connect="1"`, whatever their borders. An unconnected box keeps its space
 * inside its border only through a connected blank paragraph, which would also
 * join a connected neighbour, so such a paragraph keeps its space before when
 * the paragraph before or after it is connected.
 */
export function replaceSpaceBeforeWithSpacers(xml: string, host: SpaceBeforeHost, options: SpaceBeforeOptions = {}): string {
    const paragraphs = topLevelParagraphs(xml);
    const shapeOf = (paraXml: string): string => {
        const startTag = extractParagraphStartTag(paraXml);
        return startTag ? extractParagraphAttr(startTag, 'paraPrIDRef') : '';
    };
    const lastBefore = options.before ? splitTopLevelParagraphs(options.before).pop() : undefined;
    const firstAfter = options.after ? splitTopLevelParagraphs(options.after)[0] : undefined;
    const connectedAt = (paraXml: string | undefined): boolean => !!paraXml && host.connected(shapeOf(paraXml));
    let previousConnected = connectedAt(lastBefore);
    let result = '';
    let cursor = 0;
    paragraphs.forEach((para, index) => {
        const startTag = extractParagraphStartTag(para.paraXml);
        const paraPrId = shapeOf(para.paraXml);
        let shapes = startTag && !(options.keepFirst && index === 0) ? host.shapes(paraPrId) : null;
        const next = index + 1 < paragraphs.length ? paragraphs[index + 1].paraXml : firstAfter;
        if (shapes?.connectsBox && (previousConnected || connectedAt(next))) {
            host.kept?.(para.paraXml);
            shapes = null;
        }
        let value = para.paraXml;
        if (startTag && shapes) {
            // The paragraph's first run is its own: nested paragraphs sit inside a run.
            const charPrId = para.paraXml.match(/<hp:run\b[^>]*\bcharPrIDRef="([^"]*)"/)?.[1] ?? '0';
            const pageBreak = extractParagraphAttr(startTag, 'pageBreak') === '1';
            const columnBreak = extractParagraphAttr(startTag, 'columnBreak') === '1';
            let mainTag = replaceParagraphAttr(startTag, 'paraPrIDRef', shapes.main);
            if (pageBreak) mainTag = replaceParagraphAttr(mainTag, 'pageBreak', '0');
            if (columnBreak) mainTag = replaceParagraphAttr(mainTag, 'columnBreak', '0');
            const main = mainTag + para.paraXml.slice(startTag.length);
            const style = extractParagraphAttr(startTag, 'styleIDRef') || '0';
            const spacer = `<hp:p id="${host.nextParagraphId()}" paraPrIDRef="${shapes.spacer}" styleIDRef="${style}" ` +
                `pageBreak="${pageBreak ? '1' : '0'}" columnBreak="${columnBreak ? '1' : '0'}" merged="0">` +
                `<hp:run charPrIDRef="${host.sizedCharPr(charPrId, shapes.height)}"><hp:t/></hp:run></hp:p>`;
            host.rewritten?.(para.paraXml, main);
            value = `${spacer}\n${main}`;
            previousConnected = shapes.connectsBox || host.connected(paraPrId);
        } else {
            previousConnected = host.connected(paraPrId);
        }
        result += xml.slice(cursor, para.paraStart) + value;
        cursor = para.paraEnd;
    });
    return result + xml.slice(cursor);
}

function topLevelParagraphs(xml: string): Array<{ paraXml: string; paraStart: number; paraEnd: number }> {
    const paragraphs: Array<{ paraXml: string; paraStart: number; paraEnd: number }> = [];
    const pattern = /<hp:p\b[^>]*>/g;
    for (let match = pattern.exec(xml); match; match = pattern.exec(xml)) {
        const para = extractParagraphAt(xml, match.index);
        if (!para) break;
        paragraphs.push(para);
        pattern.lastIndex = para.paraEnd;
    }
    return paragraphs;
}
