import type { Detector, Finding } from '../types/index.js';

// Phone number patterns — conservative to avoid false positives on dates, versions, zip codes.
// Requires structural markers: +prefix, parentheses, or dashes/dots between groups.
// A bare 3-3-4 group scores lower: it is also the shape of an id or part number.
const PHONE_PATTERNS: { regex: RegExp; confidence: number }[] = [
  // International E.164: +1 800 555 0199, +44-7911-123456, +353 1 234 5678.
  // Many countries write the number in more groups (+33 6 12 34 56 78,
  // +44 (0) 20 7946 0958), so up to four more separated groups of 2-4 digits
  // follow. Without them the tail of the number was left in the clear.
  {
    regex:
      /(?<!\d)(\+\d{1,3}[\s\-.]?\(?\d{1,4}\)?[\s\-.]?\d{1,4}[\s\-.]?\d{1,9}(?:[\s\-.]\d{2,4}){0,4})(?!\d)/g,
    confidence: 0.9,
  },
  // US: (555) 123-4567, (555)123-4567
  { regex: /(?<!\d)(\(\d{3}\)[\s\-.]?\d{3}[\s\-.]?\d{4})(?!\d)/g, confidence: 0.9 },
  // US/local with dashes or dots: 555-123-4567, 555.123.4567
  { regex: /(?<!\d)(\d{3}[-.]\d{3}[-.]\d{4})(?!\d)/g, confidence: 0.8 },
];

// E.164 caps a number at 15 digits. A trailing group that would take a match past
// that is not part of the number (`+44 7911 123456 2024`), so it is dropped.
const MAX_DIGITS = 15;
const TRAILING_GROUP = /[\s\-.]\d{2,4}$/;

// A `(0)` trunk prefix is written but not dialled, so it does not count.
function countDigits(value: string): number {
  return value.replace('(0)', '').replace(/\D/g, '').length;
}

export class PhoneDetector implements Detector {
  readonly name = 'PhoneDetector';

  detect(text: string): Finding[] {
    const raw: Finding[] = [];

    for (const { regex, confidence } of PHONE_PATTERNS) {
      regex.lastIndex = 0;
      let match: RegExpExecArray | null;

      while ((match = regex.exec(text)) !== null) {
        let value = match[1] ?? match[0];
        const start = match.index + (match[0].length - value.length);

        while (countDigits(value) > MAX_DIGITS && TRAILING_GROUP.test(value)) {
          value = value.replace(TRAILING_GROUP, '');
        }

        const digits = value.replace(/\D/g, '');
        if (digits.length < 7) continue;

        raw.push({
          category: 'Phone',
          span: [start, start + value.length],
          value,
          placeholderPrefix: 'Phone',
          confidence,
          method: 'structural',
        });
      }
    }

    raw.sort((a, b) => a.span[0] - b.span[0]);
    return raw;
  }
}
