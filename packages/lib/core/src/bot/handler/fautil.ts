// Shared helpers for the Persian natural-language handlers
// (reminder / poll / translate / summary / weather / inline).

/** Persian/Arabic digits -> Latin digits. */
export function faDigitsToLatin(s: string): string {
    return s
        .replace(/[۰-۹]/g, d => `${'۰۱۲۳۴۵۶۷۸۹'.indexOf(d)}`)
        .replace(/[٠-٩]/g, d => `${'٠١٢٣٤٥٦٧٨٩'.indexOf(d)}`);
}

/** Normalize Arabic ي/ك and ZWNJ so pattern matching is forgiving. */
export function normalizeFa(s: string): string {
    return faDigitsToLatin(s).replace(/ي/g, 'ی').replace(/ك/g, 'ک').replace(/‌/g, ' ');
}

export function hasWakeWord(text: string): boolean {
    return /(?:^|\s)(?:گودی|goodi)(?=\s|$)/iu.test(text);
}

/** Remove a leading/trailing wake word («گودی …» / «… گودی»). */
export function stripWakeWord(text: string): string {
    return text
        .trim()
        .replace(/^(?:گودی|goodi)[\s،,:]+/iu, '')
        .replace(/[\s،,]+(?:گودی|goodi)$/iu, '')
        .trim();
}

export function escHtml(v: unknown): string {
    return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
