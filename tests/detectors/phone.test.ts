import test from 'ava';
import { PhoneDetector } from '../../src/detectors/phone.js';

const detector = new PhoneDetector();

// --- Positive Cases ---

test('detects international E.164 phone number', (t) => {
  const findings = detector.detect('Call me at +44 7911 123456 please.');
  t.is(findings.length, 1);
  t.is(findings[0]?.placeholderPrefix, 'Phone');
});

test('detects US number with country code', (t) => {
  const findings = detector.detect('Hotline: +1-800-555-0199');
  t.is(findings.length, 2);
  t.is(findings[0]?.value, '+1-800-555-0199');
  t.is(findings[1]?.value, '800-555-0199');
});

test('detects US number in parentheses format', (t) => {
  const findings = detector.detect('Office: (555) 123-4567');
  t.is(findings.length, 1);
  t.is(findings[0]?.value, '(555) 123-4567');
});

test('detects US number with dashes', (t) => {
  const findings = detector.detect('Fax: 555-123-4567');
  t.is(findings.length, 1);
  t.is(findings[0]?.value, '555-123-4567');
});

test('detects US number with dots', (t) => {
  const findings = detector.detect('Mobile: 555.123.4567');
  t.is(findings.length, 1);
  t.is(findings[0]?.value, '555.123.4567');
});

test('detects multiple phone numbers in one string', (t) => {
  const findings = detector.detect('Call (555) 123-4567 or +44 7911 123456');
  t.is(findings.length, 2);
});

test('returns correct span for US format', (t) => {
  const text = 'Number: 555-123-4567 end';
  const findings = detector.detect(text);
  t.is(findings.length, 1);
  const [start, end] = findings[0]!.span;
  t.is(text.slice(start, end), '555-123-4567');
});

test('detects an international number written in more than four groups in full', (t) => {
  const numbers = [
    '+33 6 12 34 56 78',
    '+33-6-12-34-56-78',
    '+33.6.12.34.56.78',
    '+41 44 668 18 00',
    '+32 2 123 45 67',
    '+45 12 34 56 78',
    '+46 8 123 456 78',
    '+48 12 345 67 89',
    '+55 11 91234 5678',
  ];
  for (const number of numbers) {
    const text = `Call ${number} today`;
    const findings = detector.detect(text);
    t.is(findings.length, 1, number);
    t.is(findings[0]?.value, number);
    const [start, end] = findings[0]!.span;
    t.is(text.slice(start, end), number);
  }
});

test('detects an international number with a (0) trunk prefix in full', (t) => {
  for (const number of ['+44 (0) 20 7946 0958', '+44 (0)20 7946 0958', '+49 (0) 30 1234 5678']) {
    const findings = detector.detect(`Office: ${number}, ask for Sam`);
    t.is(findings.length, 1, number);
    t.is(findings[0]?.value, number);
  }
});

test('does not take a group that would put the number over 15 digits', (t) => {
  const findings = detector.detect('Call +44 7911 123456 2024');
  t.is(findings.length, 1);
  t.is(findings[0]?.value, '+44 7911 123456');
});

test('does not take a single digit after an international number', (t) => {
  const findings = detector.detect('Call +44 20 7946 0958 2 times');
  t.is(findings.length, 1);
  t.is(findings[0]?.value, '+44 20 7946 0958');
});

// --- Negative Cases ---

test('does not match a plain date', (t) => {
  const findings = detector.detect('Date: 2024-06-24');
  t.is(findings.length, 0);
});

test('does not match a version number', (t) => {
  const findings = detector.detect('Version 1.2.3 is released');
  t.is(findings.length, 0);
});

test('does not match a bare 5-digit number', (t) => {
  const findings = detector.detect('Zip code 90210');
  t.is(findings.length, 0);
});

test('returns empty for plain text', (t) => {
  const findings = detector.detect('No phone numbers here at all.');
  t.is(findings.length, 0);
});

test('detects but rejects a string with fewer than 7 digits', (t) => {
  const findings = detector.detect('Short: +1 234');
  t.is(findings.length, 0);
});

test('resolves overlapping matches by picking the longer one', (t) => {
  // Intl match: +1-23-4-567-890-1234 (20 chars, 6 groups, 15 digits)
  // Dashes match: 567-890-1234 (12 chars), inside it
  // The Intl match overlaps and is longer, so it should win. Before it took the
  // extra groups it stopped at +1-23-4-567, lost, and left +1-23-4- in the clear.
  const findings = detector.detect('Call +1-23-4-567-890-1234');
  t.is(findings.length, 2);
  // It returns both the shorter and longer match, since deduplication is now handled centrally.
  t.is(findings[0]?.value, '+1-23-4-567-890-1234');
  t.is(findings[1]?.value, '567-890-1234');
});

test('span accurately reflects value slice in text', (t) => {
  const text = 'Call me at +1-555-123-4567 or (555) 123-4567 anytime.';
  const findings = detector.detect(text);
  for (const finding of findings) {
    const [start, end] = finding.span;
    t.is(text.slice(start, end), finding.value);
  }
});

// --- Confidence ---

test('scores a marked phone number above a bare 3-3-4 group', (t) => {
  const international = detector.detect('Call +44 7911 123456 today');
  t.is(international[0]?.confidence, 0.9);
  t.is(international[0]?.method, 'structural');

  const parenthesised = detector.detect('Call (555) 123-4567 today');
  t.is(parenthesised[0]?.confidence, 0.9);

  const dashed = detector.detect('Call 555-123-4567 today');
  t.is(dashed[0]?.confidence, 0.8);
});
