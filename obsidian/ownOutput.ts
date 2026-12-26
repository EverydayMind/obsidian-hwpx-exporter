interface Owner { pluginId?: string; conversationId?: string }

const MAX_REMEMBERED = 256;

/**
 * Exports that this plugin wrote: for which conversation, where, and with which bytes.
 * A caller may have one of them replaced while the file still holds those bytes.
 * Kept in memory only, so nothing can be replaced after a restart.
 */
export class OwnOutputs {
    private readonly written = new Set<string>();

    private key(owner: Owner, path: string, sha256: string): string {
        return JSON.stringify([owner.pluginId ?? '', owner.conversationId ?? '', path, sha256]);
    }

    remember(owner: Owner, path: string, sha256: string): void {
        const key = this.key(owner, path, sha256);
        this.written.delete(key);
        this.written.add(key);
        if (this.written.size > MAX_REMEMBERED) this.written.delete(this.written.values().next().value as string);
    }

    has(owner: Owner, path: string, sha256: string): boolean {
        return this.written.has(this.key(owner, path, sha256));
    }

    clear(): void {
        this.written.clear();
    }
}
