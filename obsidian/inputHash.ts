/** Digits of a SHA-256 that check_export hands out: models copy 12 without errors, but often miscopy 64. */
const HANDED_OUT = 12;

export const shortHash = (sha256: string | null | undefined): string | null => sha256?.slice(0, HANDED_OUT) ?? null;

export const isHashOrPrefix = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{12,64}$/.test(value);

/** True when the caller named no version, or named this one by its full digest or its first digits. */
export const sameVersion = (expected: unknown, sha256: string): boolean =>
    expected === undefined || (isHashOrPrefix(expected) && sha256.startsWith(expected));
