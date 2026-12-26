interface Privacy { isBlocked(path: string): unknown; extensions?: unknown }

const PROVIDER = Symbol.for('dev.agentinterop.capability-provider');
const INDEX_NOTE = /^(.+(\.[^./]+))\.index\.md$/i;

/** The rules that enabled plugins declare; an answer other than `false` keeps the document from the AI. */
function privacyRules(plugins: Iterable<unknown>): Privacy[] {
    const rules: Privacy[] = [];
    for (const plugin of plugins) {
        const { [PROVIDER]: provider, api } = (plugin ?? {}) as { [PROVIDER]?: { privacy?: unknown }; api?: { privacy?: unknown } };
        for (const rule of [provider?.privacy, api?.privacy]) {
            if (rule && typeof (rule as Privacy).isBlocked === 'function') rules.push(rule as Privacy);
        }
    }
    return rules;
}

function blocks(rule: Privacy, extension: string, paths: string[]): boolean {
    if (Array.isArray(rule.extensions) && !rule.extensions.includes(extension.toLowerCase())) return false;
    return paths.some((path) => {
        try { return rule.isBlocked(path) !== false; } catch { return true; }
    });
}

/**
 * Whether a note holds text of a document that the user keeps from the AI: the index note beside it.
 * A Dataview result can carry that text into a file which an agent may read afterwards.
 */
export function hasAiPrivateNote(notePaths: Iterable<string>, plugins: Iterable<unknown>): boolean {
    const rules = privacyRules(plugins);
    if (!rules.length) return false;
    for (const path of notePaths) {
        const document = INDEX_NOTE.exec(path);
        if (document && rules.some((rule) => blocks(rule, document[2], [path, document[1]]))) return true;
    }
    return false;
}
