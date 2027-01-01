export type SafetyLocale = 'vi' | 'en' | 'zh';
export type SafetyTranslate = (key: string, params?: Readonly<Record<string, string | number>>) => string;
export declare function normalizeSafetyLocale(locale: string | undefined | null): SafetyLocale;
export declare function safetyHasMessage(key: string): boolean;
export declare function safetyMessage(locale: string | undefined | null, key: string, params?: Readonly<Record<string, string | number>>): string;
export declare function safetyTranslator(locale: string | undefined | null): SafetyTranslate;
export declare const SAFETY_TRANSLATION_KEYS: readonly string[];
