import * as fs from 'fs';
import { readTemplateMetaFieldsFromBytes } from '../src/templateFields';
import { readBoundedPreflightInput } from './preflightTemplate';
import { TEMPLATE_MAX_BYTES } from './templateLoader';

/** One value per template file, measured again when the file's mtime or size changes and dropped when the template is gone. */
export class TemplateFileCache<T> {
    private readonly entries = new Map<string, { mtimeMs: number; size: number; value: T }>();
    private readonly running = new Map<string, Promise<T>>();
    constructor(private readonly measure: (bytes: Uint8Array) => Promise<T>,
        private readonly readBytes: (path: string, maxBytes: number) => Uint8Array = readBoundedPreflightInput) {}

    retain(existingPaths: ReadonlySet<string>): void {
        for (const path of this.entries.keys()) if (!existingPaths.has(path)) this.entries.delete(path);
    }

    async get(path: string): Promise<T> {
        let stat: fs.Stats;
        try { stat = fs.statSync(path); } catch (error) { this.entries.delete(path); throw error; }
        if (!stat.isFile()) { this.entries.delete(path); throw new Error('Template is not a file.'); }
        const cached = this.entries.get(path);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.value;
        const key = `${stat.mtimeMs} ${stat.size} ${path}`;
        let running = this.running.get(key);
        if (!running) {
            running = this.read(path, stat).finally(() => this.running.delete(key));
            this.running.set(key, running);
        }
        return running;
    }

    private async read(path: string, stat: fs.Stats): Promise<T> {
        const value = await this.measure(this.readBytes(path, TEMPLATE_MAX_BYTES));
        try {
            const after = fs.statSync(path);
            if (after.mtimeMs === stat.mtimeMs && after.size === stat.size) this.entries.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, value });
        } catch { this.entries.delete(path); }
        return value;
    }
    get size(): number { return this.entries.size; }
}

/** {{META:...}} field names per template. */
export class TemplateFieldsCache {
    private readonly cache: TemplateFileCache<string[]>;
    constructor(readBytes: (path: string, maxBytes: number) => Uint8Array = readBoundedPreflightInput) {
        this.cache = new TemplateFileCache(readTemplateMetaFieldsFromBytes, readBytes);
    }
    retain(paths: ReadonlySet<string>): void { this.cache.retain(paths); }
    async get(path: string): Promise<string[]> { return [...await this.cache.get(path)]; }
    get size(): number { return this.cache.size; }
}
