import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { descendants, NS } from '../template-derive/xml';
import { BODY_START_MARKER } from '../template-derive/decompositionRecord';

const CONTENT_START_CONTROL = /<hp:ctrl>\s*<hp:(?:newNum|pageHiding)\b[^>]*\/>\s*<\/hp:ctrl>/g;

/**
 * {{CONTENT}} mode: the template's {{CONTENT}} paragraph stands for the body,
 * so its page break (the body starts on a new page after a cover) and its
 * page-number controls (newNum, pageHiding) go to the first body paragraph.
 */
export function carryContentParagraphStart(contentParagraph: string, body: string): string {
  const startTag = /^<hp:p\b[^>]*>/.exec(contentParagraph)?.[0] ?? '';
  const pageBreak = /\bpageBreak="1"/.test(startTag);
  const controls = (contentParagraph.match(CONTENT_START_CONTROL) ?? []).join('');
  const first = /<hp:p\b[^>]*>/.exec(body);
  if ((!pageBreak && !controls) || !first) return body;
  let tag = first[0];
  if (pageBreak) tag = /\bpageBreak="[^"]*"/.test(tag) ? tag.replace(/\bpageBreak="[^"]*"/, 'pageBreak="1"') : tag.replace(/>$/, ' pageBreak="1">');
  let rest = body.slice(first.index + first[0].length);
  if (controls) {
    const run = /^\s*<hp:run\b[^>]*>/.exec(rest);
    rest = run && !run[0].endsWith('/>')
      ? rest.slice(0, run[0].length) + controls + rest.slice(run[0].length)
      : `<hp:run charPrIDRef="0">${controls}</hp:run>` + rest;
  }
  return body.slice(0, first.index) + tag + rest;
}

/** The holding paragraph is in the discarded rule area; only its controls move. */
export function applyBodyStartControls(section: string, body: string): { body: string; unused: number } {
  if (!section.includes(BODY_START_MARKER)) return { body, unused: 0 };
  const parser = new DOMParser({ onError: (_level, message) => { throw new Error(message); } });
  const template = parser.parseFromString(section, 'application/xml');
  const holder = descendants(template, 'p', NS.para).find(p => descendants(p, 't', NS.para).map(t => t.textContent ?? '').join('') === BODY_START_MARKER);
  const controls = holder ? descendants(holder, 'ctrl', NS.para).filter(c => descendants(c, 'newNum', NS.para).length || descendants(c, 'pageHiding', NS.para).length) : [];
  if (!controls.length) return { body, unused: 0 };
  const paragraph = /<hp:p\b[^>]*>/.exec(body);
  if (!paragraph) return { body, unused: controls.length };
  // Serialize only the controls, with the template root supplying their inherited
  // namespaces. Serializing detached paragraphs would add xmlns on every one.
  const wrapper = template.documentElement!.cloneNode(false);
  for (const control of controls) wrapper.appendChild(control.cloneNode(true));
  const wrapped = new XMLSerializer().serializeToString(wrapper);
  const controlXml = wrapped.slice(wrapped.indexOf('>') + 1, wrapped.lastIndexOf('</'));
  const start = paragraph.index, end = start + paragraph[0].length;
  if (paragraph[0].endsWith('/>')) return { body: body.slice(0, end - 2) + `><hp:run>${controlXml}</hp:run></hp:p>` + body.slice(end), unused: 0 };
  const run = /^\s*<hp:run\b[^>]*>/.exec(body.slice(end));
  if (run) {
    const runEnd = end + run[0].length;
    const insertion = run[0].endsWith('/>') ? runEnd - 2 : runEnd;
    return { body: body.slice(0, insertion) + (run[0].endsWith('/>') ? `>${controlXml}</hp:run>` : controlXml) + body.slice(runEnd), unused: 0 };
  }
  // A new control-only run belongs directly to the first paragraph, never to a
  // nested cell/footnote paragraph. The rest of the rendered string is untouched.
  return { body: body.slice(0, end) + `<hp:run>${controlXml}</hp:run>` + body.slice(end), unused: 0 };
}
