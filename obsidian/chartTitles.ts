import { parse } from 'yaml';

function field(value: unknown, key: string): unknown {
    return value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key)
        ? (value as Record<string, unknown>)[key] : undefined;
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#36': '$' };

export function chartTitle(value: unknown): string {
    if (typeof value !== 'string') return '';
    const text = value.replace(/\s+/g, ' ').trim();
    return Array.from(text).slice(0, 200).join('').trimEnd();
}

export function sourceChartTitle(language: 'plotly' | 'chart-hands-static', source: string): string {
    try {
        if (language === 'chart-hands-static') return chartTitle(field(JSON.parse(source), 'title'));
        const layoutTitle = field(field(parse(source, { logLevel: 'silent' }), 'layout'), 'title');
        const title = typeof layoutTitle === 'string' ? layoutTitle : field(layoutTitle, 'text');
        if (typeof title !== 'string') return '';
        return chartTitle(title.replace(/<br\s*\/?\s*>/gi, ' ').replace(/<\/?[a-z][^>]*>/gi, '')
            .replace(/&(amp|lt|gt|quot|#36);/g, (_, entity: string) => entities[entity]));
    } catch {
        return '';
    }
}
