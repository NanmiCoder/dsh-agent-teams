/** Tri-lingual messages for direct human supervision and live task editing. Pure data, no React or DOM dependencies. */
export type SupervisionLocale = 'vi' | 'en' | 'zh';
export type SupervisionTranslate = (key: string, params?: Readonly<Record<string, string | number>>) => string;
export declare function normalizeSupervisionLocale(locale: string | undefined): SupervisionLocale;
export declare function supervisionHasMessage(key: string): boolean;
export declare function supervisionMessage(locale: string | undefined, key: string, params?: Readonly<Record<string, string | number>>): string;
export declare function supervisionTranslator(locale: string | undefined): SupervisionTranslate;
