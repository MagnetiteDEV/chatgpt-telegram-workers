import { sanitizeLLMText } from './chat';

describe('sanitizeLLMText', () => {
    it('turns br spam into empty text (triggers fallback)', () => {
        expect(sanitizeLLMText('<br>'.repeat(200))).toBe('');
        expect(sanitizeLLMText('<br/> <br />\n<br>\n  ')).toBe('');
        expect(sanitizeLLMText('&lt;br&gt;'.repeat(50))).toBe('');
    });

    it('converts br and block tags to newlines', () => {
        expect(sanitizeLLMText('سلام<br>دنیا')).toBe('سلام\nدنیا');
        expect(sanitizeLLMText('<p>یک</p><p>دو</p>')).toBe('یک\n\nدو');
    });

    it('strips other HTML tags but keeps text', () => {
        expect(sanitizeLLMText('<b>مهم</b> و <a href="https://x">لینک</a>')).toBe('مهم و لینک');
        expect(sanitizeLLMText('<div><span>متن</span></div>')).toBe('متن');
    });

    it('collapses excessive blank lines', () => {
        expect(sanitizeLLMText('الف\n\n\n\n\nب')).toBe('الف\n\nب');
        expect(sanitizeLLMText('الف<br><br><br><br>ب')).toBe('الف\n\nب');
    });

    it('leaves normal Persian text untouched', () => {
        expect(sanitizeLLMText('داداش، رئال برد 😂')).toBe('داداش، رئال برد 😂');
    });
});
