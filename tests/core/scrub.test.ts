import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'ava';
import { rehydrate } from '../../src/core/rehydrate.js';
import { DEFAULT_CONFIDENCE, scrub } from '../../src/core/scrub.js';
import { getSessionStoragePath } from '../../src/session/storage.js';
import type { Detector } from '../../src/types/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const tmpConfigDir = path.join(__dirname, '.tmp-config-scrub');

test.before(() => {
  // PROMPT_SCRUB_CONFIG_DIR is honored on every platform; XDG_CONFIG_HOME is only
  // read on Linux, so it does not isolate storage on macOS/Windows (which caused
  // tests to read/write the user's real session dir).
  process.env.PROMPT_SCRUB_CONFIG_DIR = tmpConfigDir;
  if (fs.existsSync(tmpConfigDir)) {
    fs.rmSync(tmpConfigDir, { recursive: true, force: true });
  }
});

test.after.always(() => {
  if (fs.existsSync(tmpConfigDir)) {
    fs.rmSync(tmpConfigDir, { recursive: true, force: true });
  }
});

// --- String Input ---

test('scrubs a single email from a plain string', (t) => {
  const result = scrub({ content: 'My email is hello@example.com' });
  t.is(result.scrubbedContent, 'My email is «Email_1»');
  t.truthy(result.sessionId);
});

test('keeps an allowlisted subdomain URL whole next to another detector match', (t) => {
  const result = scrub({
    content: 'Mail alice@corp.com about https://docs.example.org/page',
    options: { urlAllowlist: ['docs.example.org'] },
  });
  t.is(result.scrubbedContent, 'Mail «Email_1» about https://docs.example.org/page');
});

test('scrubs multiple finding types in one pass', (t) => {
  const result = scrub({
    content: 'Email: alice@foo.com  URL: https://api.example.com',
  });
  const scrubbed = result.scrubbedContent as string;
  t.false(scrubbed.includes('alice@foo.com'));
  t.false(scrubbed.includes('https://api.example.com'));
  t.regex(scrubbed, /Email_\d/);
  t.regex(scrubbed, /Url_\d/);
});

test('a Windows path is redacted even when an email follows it on the same line', (t) => {
  const result = scrub({
    content: 'Config at C:\\app\\cfg.ini owner alice@corp.com',
    sessionMap: {},
  });
  t.is(result.scrubbedContent, 'Config at «Path_1» owner «Email_1»');
  t.is(result.sessionMap?.['«Path_1»'], 'C:\\app\\cfg.ini');
});

test('a Windows path ending in a space-bearing segment is redacted in full', (t) => {
  const result = scrub({ content: 'User dir C:\\Users\\John Doe', sessionMap: {} });
  t.is(result.scrubbedContent, 'User dir «Path_1»');
  t.is(result.sessionMap?.['«Path_1»'], 'C:\\Users\\John Doe');
});

test('a space-bearing Windows path is redacted alongside a following email', (t) => {
  const result = scrub({
    content: 'Owner C:\\Users\\John Doe mailed alice@corp.com',
    sessionMap: {},
  });
  t.is(result.scrubbedContent, 'Owner «Path_1» mailed «Email_1»');
  t.is(result.sessionMap?.['«Path_1»'], 'C:\\Users\\John Doe');
});

test('an over-matched Windows path is narrowed against the email inside it', (t) => {
  // The detector treats "alice@corp.com" as a filename and keeps going; the
  // resolver narrows the Path back. Nothing reaches the model in cleartext.
  const result = scrub({ content: 'C:\\Users\\John Doe alice@corp.com', sessionMap: {} });
  t.is(result.scrubbedContent, '«Path_1» «Email_1»');
  t.is(result.sessionMap?.['«Path_1»'], 'C:\\Users\\John Doe');
  t.is(result.sessionMap?.['«Email_1»'], 'alice@corp.com');
});

// Lowercase space-bearing segments: these leaked a surname, employer or filename
// in cleartext next to a placeholder before the detector was reworked.

test('a Windows path with a lowercase space-bearing segment leaks nothing', (t) => {
  const result = scrub({
    content: 'Home C:\\Users\\john smith\\AppData\\creds.json',
    sessionMap: {},
  });
  t.is(result.scrubbedContent, 'Home «Path_1»');
  t.is(result.sessionMap?.['«Path_1»'], 'C:\\Users\\john smith\\AppData\\creds.json');
});

test('an employer name inside a Windows path is not left in cleartext', (t) => {
  const result = scrub({ content: 'C:\\dev\\acme corp\\client list.csv', sessionMap: {} });
  t.is(result.scrubbedContent, '«Path_1»');
  t.is(result.sessionMap?.['«Path_1»'], 'C:\\dev\\acme corp\\client list.csv');
});

test('a project name inside a Windows path is not left in cleartext', (t) => {
  const result = scrub({
    content: 'Build failed in C:\\repos\\my project\\src\\config.ini',
    sessionMap: {},
  });
  t.is(result.scrubbedContent, 'Build failed in «Path_1»');
  t.is(result.sessionMap?.['«Path_1»'], 'C:\\repos\\my project\\src\\config.ini');
});

// A second drive spec on the same line (#127 follow-up): without a guard the
// first path's match ran into the second path's drive letter, destroying its
// "X:\" prefix so the tail ("\dest\bin") was left in cleartext next to a
// placeholder that made the line look scrubbed.

test('a copy command redacts both source and destination paths', (t) => {
  // Replacement runs right-to-left (see the Address_2/Address_1 test above),
  // so the rightmost finding is numbered first.
  const result = scrub({ content: 'copy C:\\src\\bin D:\\dest\\bin', sessionMap: {} });
  t.is(result.scrubbedContent, 'copy «Path_2» «Path_1»');
  t.is(result.sessionMap?.['«Path_2»'], 'C:\\src\\bin');
  t.is(result.sessionMap?.['«Path_1»'], 'D:\\dest\\bin');
});

test('a comma-separated list of paths redacts both entries, not the separator', (t) => {
  const result = scrub({ content: 'Files: C:\\a\\b, D:\\c\\d', sessionMap: {} });
  t.is(result.scrubbedContent, 'Files: «Path_2», «Path_1»');
  t.is(result.sessionMap?.['«Path_2»'], 'C:\\a\\b');
  t.is(result.sessionMap?.['«Path_1»'], 'D:\\c\\d');
});

test('scrubbing the same value twice generates the same placeholder', (t) => {
  const result1 = scrub({ content: 'Contact: repeat@example.com' });
  const result2 = scrub({
    content: 'Again: repeat@example.com',
    sessionId: result1.sessionId,
  });
  t.is(result1.scrubbedContent, 'Contact: «Email_1»');
  t.is(result2.scrubbedContent, 'Again: «Email_1»');
});

test('an international phone number written in many groups leaks none of its digits', (t) => {
  const result = scrub({
    content: 'Call +33 6 12 34 56 78 or +44 (0) 20 7946 0958.',
    sessionMap: {},
  });
  t.is(result.scrubbedContent, 'Call «Phone_2» or «Phone_1».');
  t.is(result.sessionMap?.['«Phone_2»'], '+33 6 12 34 56 78');
  t.is(result.sessionMap?.['«Phone_1»'], '+44 (0) 20 7946 0958');
});

test('an IP address right after a phone number keeps its own placeholder', (t) => {
  const result = scrub({ content: 'Call +1 415 555 2671 192.168.1.1', sessionMap: {} });
  t.is(result.scrubbedContent, 'Call «Phone_1» «IpAddress_1»');
  t.is(result.sessionMap?.['«Phone_1»'], '+1 415 555 2671');
  t.is(result.sessionMap?.['«IpAddress_1»'], '192.168.1.1');
});

test('returns a valid sessionId', (t) => {
  const result = scrub({ content: 'Call +44 7911 123456' });
  t.truthy(result.sessionId);
  t.is(typeof result.sessionId, 'string');
});

test('a sessionMap keeps scrub off the disk lock, even while the session is locked', (t) => {
  // The in-memory path (the proxy's) must neither wait on nor touch the session
  // lock. If it did, this call would block on the held lock and then throw.
  const lockPath = `${getSessionStoragePath('stateless-lock')}.lock`;
  const owner = `${process.pid}:another-process`; // live and fresh: neither stale nor ours
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, owner);
  try {
    const result = scrub({
      content: 'mail stateless@example.com',
      sessionId: 'stateless-lock',
      sessionMap: {},
    });
    t.is(result.scrubbedContent, 'mail «Email_1»');
    t.is(fs.readFileSync(lockPath, 'utf-8'), owner);
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
});

test('disabledDetectors suppresses named detector', (t) => {
  const result = scrub({
    content: 'Email me at test@example.com',
    options: { disabledDetectors: ['EmailDetector'] },
  });
  // Email should NOT be scrubbed
  t.is(result.scrubbedContent, 'Email me at test@example.com');
});

test('disabledDetectors suppresses named detector even without Detector suffix', (t) => {
  const result = scrub({
    content: 'Email me at test@example.com',
    options: { disabledDetectors: ['Email'] },
  });
  t.is(result.scrubbedContent, 'Email me at test@example.com');
});

test('scrub works gracefully when options is empty object', (t) => {
  const result = scrub({
    content: 'My email is test@example.com',
    options: {},
  });
  t.is(result.scrubbedContent, 'My email is «Email_1»');
});

test('customDetectors option adds a detector on top of defaults', (t) => {
  const customDetector = {
    name: 'CustomDetector',
    detect: (text: string) => {
      const match = text.match(/CustomToken/);
      if (match) {
        return [
          {
            category: 'Custom',
            span: [match.index!, match.index! + match[0].length] as [number, number],
            value: match[0],
            placeholderPrefix: 'Custom',
          },
        ];
      }
      return [];
    },
  };

  const result = scrub({
    content: 'Check test@example.com and CustomToken.',
    options: { customDetectors: [customDetector] },
  });
  t.is(result.scrubbedContent, 'Check «Email_1» and «Custom_1».');
});

test('no disk write when nothing is scrubbed', (t) => {
  const sessionsBefore = fs.existsSync(path.join(tmpConfigDir, 'prompt-scrub', 'sessions'))
    ? fs.readdirSync(path.join(tmpConfigDir, 'prompt-scrub', 'sessions')).length
    : 0;

  scrub({ content: 'This string has no sensitive content at all.' });

  const sessionsAfter = fs.existsSync(path.join(tmpConfigDir, 'prompt-scrub', 'sessions'))
    ? fs.readdirSync(path.join(tmpConfigDir, 'prompt-scrub', 'sessions')).length
    : 0;

  t.is(sessionsBefore, sessionsAfter);
});

// --- Message[] Input ---

test('Message[] input: scrubs each message independently and preserves structure', (t) => {
  const result = scrub({
    content: [
      { role: 'user', content: 'My email is user@example.com' },
      { role: 'assistant', content: 'Hello! How can I help?' },
    ],
  });

  t.false(typeof result.scrubbedContent === 'string');
  const messages = result.scrubbedContent as Array<{ role: string; content: string }>;

  t.is(messages.length, 2);
  t.is(messages[0]?.role, 'user');
  t.is(messages[0]?.content, 'My email is «Email_1»');
  t.is(messages[1]?.role, 'assistant');
  // Assistant message has no PII — should be unchanged
  t.is(messages[1]?.content, 'Hello! How can I help?');
});

test('Message[] input: each message gets its own scrubbing within shared session', (t) => {
  const result = scrub({
    content: [
      { role: 'user', content: 'From alice@example.com' },
      { role: 'user', content: 'Also from alice@example.com' },
    ],
  });

  const messages = result.scrubbedContent as Array<{ role: string; content: string }>;
  // Same email in both messages should map to same placeholder
  t.is(messages[0]?.content, 'From «Email_1»');
  t.is(messages[1]?.content, 'Also from «Email_1»');
});

test('postal address round-tripping works correctly', (t) => {
  const text = 'Send it to 123 Main Street or 1600 Pennsylvania Ave.';
  const scrubbed = scrub({ content: text });

  t.is(scrubbed.scrubbedContent, 'Send it to «Address_2» or «Address_1»');

  const restored = rehydrate({
    content: scrubbed.scrubbedContent as string,
    sessionId: scrubbed.sessionId,
  });

  t.is(restored.content, text);
});

test('NameDetector is off by default', (t) => {
  const text = 'John Doe lives in London.';
  const scrubbed = scrub({ content: text });

  // NameDetector should not run, so the text should remain unmodified
  t.is(scrubbed.scrubbedContent, text);
});

test('NameDetector works when explicitly enabled', (t) => {
  const text = 'John Doe lives in London.';
  const scrubbed = scrub({
    content: text,
    options: { enabledDetectors: ['NameDetector'] },
  });
  t.is(scrubbed.scrubbedContent, '«Name_2» lives in «Name_1».');
});

test('NameDetector works in strict mode', (t) => {
  // Names and unknown proper nouns are detected, while allowlisted countries are not.
  const text = 'John visited France and London.';
  const scrubbed = scrub({
    content: text,
    options: {
      enabledDetectors: ['NameDetector'],
      strictNameDetector: true,
    },
  });

  t.is(scrubbed.scrubbedContent, '«Name_2» visited France and «Name_1».');
});

test('NameDetector round-trips correctly', (t) => {
  const text = 'Alice went to Paris.';
  const scrubbed = scrub({
    content: text,
    options: { enabledDetectors: ['NameDetector'] },
  });
  t.is(scrubbed.scrubbedContent, '«Name_2» went to «Name_1».');

  const restored = rehydrate({
    content: scrubbed.scrubbedContent as string,
    sessionId: scrubbed.sessionId,
  });

  t.is(restored.content, text);
});

test('CodeTellDetector is a no-op by default', (t) => {
  const text = 'const instance = new SecretClass();';
  const scrubbed = scrub({ content: text });
  t.is(scrubbed.scrubbedContent, text);
});

test('CodeTellDetector runs when terms are provided and round-trips correctly', (t) => {
  const text = 'const instance = new SecretClass();';
  const scrubbed = scrub({
    content: text,
    options: { codeTellTerms: ['SecretClass'] },
  });
  t.is(scrubbed.scrubbedContent, 'const instance = new «CodeTell_1»();');

  const restored = rehydrate({
    content: scrubbed.scrubbedContent as string,
    sessionId: scrubbed.sessionId,
  });
  t.is(restored.content, text);
});

// --- Statistics ---

test('stats report totals and per-category counts in order of appearance', (t) => {
  const result = scrub({
    content:
      'Mail alice@foo.com about sk-abcdefghijklmnopqrstuvwxyz and sk-0123456789abcdefghijklm',
  });

  t.is(result.stats.totalEntities, 3);
  t.deepEqual(result.stats.byCategory, { Email: 1, Secret: 2 });
  t.deepEqual(Object.keys(result.stats.byCategory), ['Email', 'Secret']);
});

test('stats count every replacement, including repeats of the same value', (t) => {
  const result = scrub({ content: 'dup@example.com and dup@example.com' });

  t.is(result.scrubbedContent, '«Email_1» and «Email_1»');
  t.is(result.stats.totalEntities, 2);
  t.deepEqual(result.stats.byCategory, { Email: 2 });
});

test('stats are zeroed when nothing is detected', (t) => {
  const result = scrub({ content: 'nothing sensitive here' });

  t.is(result.stats.totalEntities, 0);
  t.deepEqual(result.stats.byCategory, {});
});

test('stats aggregate across every message of a Message[] input', (t) => {
  const result = scrub({
    content: [
      { role: 'user', content: 'Mail alice@foo.com' },
      { role: 'assistant', content: 'See https://api.example.com and bob@foo.com' },
    ],
  });

  t.is(result.stats.totalEntities, 3);
  t.deepEqual(result.stats.byCategory, { Email: 2, Url: 1 });
});

test('stats cover only the current call when a session is reused', (t) => {
  const first = scrub({ content: 'Mail alice@foo.com', sessionId: 'stats-session' });
  const second = scrub({
    content: 'Mail alice@foo.com and bob@foo.com',
    sessionId: 'stats-session',
  });

  t.is(first.stats.totalEntities, 1);
  t.is(second.stats.totalEntities, 2);
  t.deepEqual(second.stats.byCategory, { Email: 2 });
});

test('stats include categories contributed by custom detectors', (t) => {
  const result = scrub({
    content: 'ticket JIRA-42 for alice@foo.com',
    options: {
      customDetectors: [
        {
          name: 'TicketDetector',
          detect: (text: string) => {
            const match = text.match(/JIRA-\d+/);
            if (!match || match.index === undefined) return [];
            return [
              {
                category: 'Ticket',
                span: [match.index, match.index + match[0].length] as [number, number],
                value: match[0],
                placeholderPrefix: 'Ticket',
              },
            ];
          },
        },
      ],
    },
  });

  t.is(result.stats.totalEntities, 2);
  t.deepEqual(result.stats.byCategory, { Ticket: 1, Email: 1 });
});

test('a placeholder already present in the text is never reissued to a new value', (t) => {
  const sessionMap: Record<string, string> = {};
  const result = scrub({
    content: 'the token «Email_1» is literal, contact a@b.com',
    sessionMap,
  });

  t.is(result.scrubbedContent, 'the token «Email_1» is literal, contact «Email_2»');
  t.deepEqual(sessionMap, { '«Email_2»': 'a@b.com' });
  t.is(
    rehydrate({ content: result.scrubbedContent as string, sessionMap }).content,
    'the token «Email_1» is literal, contact a@b.com',
    'the literal token survives and only the real value is restored',
  );
});

test('the placeholder guard is order-independent across a Message[] payload', (t) => {
  // The literal token is in the LAST message. Reserving per message would only
  // protect against literals seen at or before the message being scrubbed, so
  // message 1 would happily mint «Email_1» for a real address and both tokens
  // would mean two different things.
  const sessionMap: Record<string, string> = {};
  const result = scrub({
    content: [
      { role: 'user', content: 'real x@y.com' },
      { role: 'user', content: 'literal «Email_1» here' },
    ],
    sessionMap,
  });

  const messages = result.scrubbedContent as Message[];
  t.is(messages[0]?.content, 'real «Email_2»');
  t.is(messages[1]?.content, 'literal «Email_1» here');
  t.deepEqual(sessionMap, { '«Email_2»': 'x@y.com' });

  const back = rehydrate({ content: messages, sessionMap }).content as Message[];
  t.is(back[0]?.content, 'real x@y.com');
  t.is(back[1]?.content, 'literal «Email_1» here', 'the literal token is left alone');
});

test('the placeholder guard covers non-alphabetic rule-pack prefixes', (t) => {
  // `placeholderPrefix` is free-form on the public extension surface, so a pack
  // may mint «Ticket2_1». A guard that only recognised [A-Za-z]+ prefixes would
  // leave exactly the collision it exists to prevent reachable for rule packs.
  const ticketDetector = {
    name: 'TicketDetector',
    detect: (text: string) => {
      const index = text.indexOf('TKT-99');
      return index === -1
        ? []
        : [
            {
              category: 'Ticket2',
              span: [index, index + 'TKT-99'.length] as [number, number],
              value: 'TKT-99',
              placeholderPrefix: 'Ticket2',
            },
          ];
    },
  };

  const sessionMap: Record<string, string> = {};
  const result = scrub({
    content: 'literal «Ticket2_1» plus TKT-99',
    sessionMap,
    options: { customDetectors: [ticketDetector] },
  });

  t.is(result.scrubbedContent, 'literal «Ticket2_1» plus «Ticket2_2»');
  t.deepEqual(sessionMap, { '«Ticket2_2»': 'TKT-99' });
  t.is(
    rehydrate({ content: result.scrubbedContent as string, sessionMap }).content,
    'literal «Ticket2_1» plus TKT-99',
    'and the value round-trips — a distinct token that never rehydrates is no fix',
  );
});

test('a non-alphabetic prefix resumes its counter across a reused session', (t) => {
  // rebuildCategoryCounts reads the prefix back off the map. A counter that
  // cannot parse «Ticket2_5» restarts at 1 and hands out «Ticket2_1» — a name
  // an earlier run may well have used for something else. The gap is the point:
  // the `newPlaceholder in this.map` guard alone would not catch this, because
  // «Ticket2_1» is genuinely absent from the map.
  const sessionMap: Record<string, string> = { '«Ticket2_5»': 'TKT-5' };
  const makeDetector = (value: string) => ({
    name: 'TicketDetector',
    detect: (text: string) => {
      const index = text.indexOf(value);
      return index === -1
        ? []
        : [
            {
              category: 'Ticket2',
              span: [index, index + value.length] as [number, number],
              value,
              placeholderPrefix: 'Ticket2',
            },
          ];
    },
  });

  const result = scrub({
    content: 'next is TKT-2',
    sessionMap,
    options: { customDetectors: [makeDetector('TKT-2')] },
  });

  t.is(result.scrubbedContent, 'next is «Ticket2_6»');
  t.deepEqual(sessionMap, { '«Ticket2_5»': 'TKT-5', '«Ticket2_6»': 'TKT-2' });
});

const germanAddressDetector: Detector = {
  name: 'AddressDeDetector',
  locales: ['de-DE'],
  detect(text) {
    const regex = /[A-ZÄÖÜ][a-zäöüß]+(?:straße|str\.)\s+\d{1,4}/g;
    const findings = [];
    let match: RegExpExecArray | null;
    regex.lastIndex = 0;
    while ((match = regex.exec(text)) !== null) {
      findings.push({
        category: 'Address',
        span: [match.index, match.index + match[0].length] as [number, number],
        value: match[0],
        placeholderPrefix: 'Address',
      });
    }
    return findings;
  },
};

test('a locale-scoped detector stays inactive when no locale is set', (t) => {
  const text = 'Ich wohne in der Musterstraße 12';
  const result = scrub({ content: text, options: { customDetectors: [germanAddressDetector] } });
  t.is(result.scrubbedContent, text);
});

test('a locale-scoped detector runs when its locale is active', (t) => {
  const result = scrub({
    content: 'Ich wohne in der Musterstraße 12',
    options: { customDetectors: [germanAddressDetector], locale: 'de-DE' },
  });
  t.is(result.scrubbedContent, 'Ich wohne in der «Address_1»');
});

test('a locale-scoped detector runs for a language-level locale', (t) => {
  const result = scrub({
    content: 'Ich wohne in der Musterstraße 12',
    options: { customDetectors: [germanAddressDetector], locale: 'de' },
  });
  t.is(result.scrubbedContent, 'Ich wohne in der «Address_1»');
});

test('a locale-scoped detector stays inactive for a different locale', (t) => {
  const text = 'Ich wohne in der Musterstraße 12';
  const result = scrub({
    content: text,
    options: { customDetectors: [germanAddressDetector], locale: 'fr-FR' },
  });
  t.is(result.scrubbedContent, text);
});

test('locale-agnostic custom detectors are unaffected by the active locale', (t) => {
  const codenameDetector: Detector = {
    name: 'CodenameDetector',
    detect: (text) =>
      text.includes('Apollo')
        ? [
            {
              category: 'Codename',
              span: [text.indexOf('Apollo'), text.indexOf('Apollo') + 6] as [number, number],
              value: 'Apollo',
              placeholderPrefix: 'Codename',
            },
          ]
        : [],
  };

  const result = scrub({
    content: 'Project Apollo',
    options: { customDetectors: [codenameDetector], locale: 'ja-JP' },
  });
  t.is(result.scrubbedContent, 'Project «Codename_1»');
});

test('an active locale does not change how English input is scrubbed', (t) => {
  const text = 'Write to alice@example.com or visit 123 Main Street.';
  const withLocale = scrub({
    content: text,
    options: { customDetectors: [germanAddressDetector], locale: 'de-DE' },
  });
  const withoutLocale = scrub({ content: text });
  t.is(withLocale.scrubbedContent, withoutLocale.scrubbedContent);
});

function addressDetectorFor(match: string, locales?: string[]): Detector {
  const detector: Detector = {
    name: `Address-${match}-Detector`,
    detect: (text) => {
      const idx = text.indexOf(match);
      return idx === -1
        ? []
        : [
            {
              category: 'Address',
              span: [idx, idx + match.length] as [number, number],
              value: match,
              placeholderPrefix: 'Address',
            },
          ];
    },
  };
  if (locales) {
    detector.locales = locales;
  }
  return detector;
}

test('a locale finding replaces an overlapping built-in finding of the same span', (t) => {
  const text = 'Adresse: 10 Downing St, Berlin';

  // The built-in AddressDetector already covers "10 Downing St"; a locale pack
  // matching the same span takes over so its own value/placeholder is used.
  const result = scrub({
    content: text,
    options: { customDetectors: [addressDetectorFor('10 Downing St', ['de-DE'])], locale: 'de-DE' },
  });

  t.is(result.scrubbedContent, 'Adresse: «Address_1», Berlin');
  t.is(Object.values(result.sessionMap ?? {})[0], '10 Downing St');
});

test('a locale finding never narrows what the built-in detector redacted', (t) => {
  const text = 'Adresse: 10 Downing St, Berlin';
  const withoutLocale = scrub({ content: text });

  // "Downing St" sits strictly inside the built-in match. Letting the locale
  // pack win here would leak the leading "10 ", so coverage is kept instead.
  const withLocale = scrub({
    content: text,
    options: { customDetectors: [addressDetectorFor('Downing St', ['de-DE'])], locale: 'de-DE' },
  });

  t.is(withoutLocale.scrubbedContent, 'Adresse: «Address_1», Berlin');
  t.is(withLocale.scrubbedContent, withoutLocale.scrubbedContent);
});

test('a locale finding wins when it redacts more than the built-in finding', (t) => {
  const text = 'Adresse: 10 Downing St, Berlin';

  const result = scrub({
    content: text,
    options: {
      customDetectors: [addressDetectorFor('10 Downing St, Berlin', ['de-DE'])],
      locale: 'de-DE',
    },
  });

  t.is(result.scrubbedContent, 'Adresse: «Address_1»');
});

test('a locale finding round-trips through rehydrate', (t) => {
  const text = 'Meine Adresse ist Musterstraße 12';
  const scrubbed = scrub({
    content: text,
    options: { customDetectors: [germanAddressDetector], locale: 'de-DE' },
  });
  const restored = rehydrate({
    content: scrubbed.scrubbedContent as string,
    sessionId: scrubbed.sessionId,
  });
  t.is(restored.content, text);
});

// --- Confidence Filtering ---

// 'ask' stays lowercase: NameDetector would otherwise read 'Ask Alice' as one name.
const NAME_AND_EMAIL = 'ask Alice about alice@example.com';

test('every finding is scored by default, and nothing is filtered', (t) => {
  const result = scrub({
    content: NAME_AND_EMAIL,
    options: { enabledDetectors: ['NameDetector'] },
  });
  t.is(result.scrubbedContent, 'ask «Name_1» about «Email_1»');
});

test('minConfidence drops findings scored below the threshold', (t) => {
  // NameDetector scores 0.5, EmailDetector 0.95.
  const result = scrub({
    content: NAME_AND_EMAIL,
    options: { enabledDetectors: ['NameDetector'], minConfidence: 0.8 },
  });
  t.is(result.scrubbedContent, 'ask Alice about «Email_1»');
  t.is(result.stats.totalEntities, 1);
  t.deepEqual(result.stats.byCategory, { Email: 1 });
});

test('a threshold above every score leaves the content untouched', (t) => {
  const result = scrub({ content: NAME_AND_EMAIL, options: { minConfidence: 1 } });
  t.is(result.scrubbedContent, NAME_AND_EMAIL);
  t.is(result.stats.totalEntities, 0);
  t.deepEqual(result.sessionMap, {});
});

test('minConfidence applies to every message in a Message[] payload', (t) => {
  const result = scrub({
    content: [
      { role: 'user', content: 'ask Alice' },
      { role: 'user', content: 'mail alice@example.com' },
    ],
    options: { enabledDetectors: ['NameDetector'], minConfidence: 0.8 },
  });
  t.deepEqual(result.scrubbedContent, [
    { role: 'user', content: 'ask Alice' },
    { role: 'user', content: 'mail «Email_1»' },
  ]);
});

test('a detector that reports no confidence is scored as DEFAULT_CONFIDENCE', (t) => {
  const unscored = {
    name: 'UnscoredDetector',
    detect: (text: string) => {
      const index = text.indexOf('CustomToken');
      return index === -1
        ? []
        : [
            {
              category: 'Custom',
              span: [index, index + 'CustomToken'.length] as [number, number],
              value: 'CustomToken',
              placeholderPrefix: 'Custom',
            },
          ];
    },
  };

  const kept = scrub({
    content: 'Check CustomToken.',
    options: { customDetectors: [unscored], minConfidence: DEFAULT_CONFIDENCE },
  });
  t.is(kept.scrubbedContent, 'Check «Custom_1».');

  const dropped = scrub({
    content: 'Check CustomToken.',
    options: { customDetectors: [unscored], minConfidence: DEFAULT_CONFIDENCE + 0.1 },
  });
  t.is(dropped.scrubbedContent, 'Check CustomToken.');
});

test('a filtered-out finding cannot suppress the overlapping finding it outranks', (t) => {
  // Secret beats Email in collision resolution, so unfiltered this fabricated
  // low-confidence Secret swallows the address. Filtering runs first, so once
  // it is below the threshold the Email is detected instead of being masked.
  const weakSecret = {
    name: 'WeakSecretDetector',
    detect: (text: string) => {
      const index = text.indexOf('alice@example.com');
      return index === -1
        ? []
        : [
            {
              category: 'Secret',
              span: [index, index + 'alice@example.com'.length] as [number, number],
              value: 'alice@example.com',
              placeholderPrefix: 'Secret',
              confidence: 0.3,
              method: 'entropy',
            },
          ];
    },
  };

  const unfiltered = scrub({
    content: 'mail alice@example.com',
    options: { customDetectors: [weakSecret] },
  });
  t.is(unfiltered.scrubbedContent, 'mail «Secret_1»');

  const filtered = scrub({
    content: 'mail alice@example.com',
    options: { customDetectors: [weakSecret], minConfidence: 0.8 },
  });
  t.is(filtered.scrubbedContent, 'mail «Email_1»');
});

// --- What a threshold suppressed -------------------------------------------
//
// Silent under-redaction is the dangerous direction for a redaction tool, so
// the pipeline has to be able to say what a threshold cost the caller.

test('stats.suppressed records what the threshold left in the clear', (t) => {
  const result = scrub({
    content: 'mail alice@example.com and call 555-123-4567',
    options: { minConfidence: 0.9 },
  });

  t.is(result.scrubbedContent, 'mail «Email_1» and call 555-123-4567');
  t.is(result.stats.totalEntities, 1);
  t.deepEqual(result.stats.suppressed, { total: 1, byCategory: { Phone: 1 } });
});

test('stats.suppressed is populated even when nothing survived the threshold', (t) => {
  // The worst case: the output is byte-identical to a prompt that never had a
  // phone number in it, so the stats are the only thing that can say otherwise.
  const result = scrub({ content: 'call 555-123-4567', options: { minConfidence: 0.95 } });

  t.is(result.scrubbedContent, 'call 555-123-4567');
  t.is(result.stats.totalEntities, 0);
  t.deepEqual(result.stats.suppressed, { total: 1, byCategory: { Phone: 1 } });
});

test('stats.suppressed is absent when no threshold is set', (t) => {
  const result = scrub({ content: 'mail alice@example.com and call 555-123-4567' });

  t.is(result.stats.totalEntities, 2);
  t.is(result.stats.suppressed, undefined);
});

test('stats.suppressed is absent when the threshold dropped nothing', (t) => {
  const result = scrub({ content: 'mail alice@example.com', options: { minConfidence: 0.9 } });

  t.is(result.stats.totalEntities, 1);
  t.is(result.stats.suppressed, undefined);
});

test('a dropped finding that another finding still redacts is not reported', (t) => {
  // The fabricated weak Secret covers exactly the same span as the Email that
  // replaces it. The address is still redacted, so reporting it as suppressed
  // would be crying wolf — and a summary that cries wolf gets ignored.
  const weakSecret = {
    name: 'WeakSecretDetector',
    detect: (text: string) => {
      const index = text.indexOf('alice@example.com');
      return index === -1
        ? []
        : [
            {
              category: 'Secret',
              span: [index, index + 'alice@example.com'.length] as [number, number],
              value: 'alice@example.com',
              placeholderPrefix: 'Secret',
              confidence: 0.3,
              method: 'entropy',
            },
          ];
    },
  };

  const result = scrub({
    content: 'mail alice@example.com',
    options: { customDetectors: [weakSecret], minConfidence: 0.8 },
  });

  t.is(result.scrubbedContent, 'mail «Email_1»');
  t.is(result.stats.suppressed, undefined);
});

test('a dropped finding only partly covered is reported', (t) => {
  // Same shape, but the weak finding reaches past the email into text nothing
  // else redacts. That tail really is left in the clear, so it must be named.
  const wideWeak = {
    name: 'WideWeakDetector',
    detect: (text: string) => {
      const index = text.indexOf('alice@example.com');
      return index === -1
        ? []
        : [
            {
              category: 'Secret',
              span: [index, text.length] as [number, number],
              value: text.slice(index),
              placeholderPrefix: 'Secret',
              confidence: 0.3,
              method: 'entropy',
            },
          ];
    },
  };

  const result = scrub({
    content: 'mail alice@example.com plus trailing text',
    options: { customDetectors: [wideWeak], minConfidence: 0.8 },
  });

  t.is(result.scrubbedContent, 'mail «Email_1» plus trailing text');
  t.deepEqual(result.stats.suppressed, { total: 1, byCategory: { Secret: 1 } });
});

test('suppressed counts accumulate across a Message[] payload', (t) => {
  const result = scrub({
    content: [
      { role: 'user', content: 'call 555-123-4567' },
      { role: 'assistant', content: 'or 555-987-6543' },
      { role: 'user', content: 'mail alice@example.com' },
    ],
    options: { minConfidence: 0.9 },
  });

  t.is(result.stats.totalEntities, 1);
  t.deepEqual(result.stats.suppressed, { total: 2, byCategory: { Phone: 2 } });
});

test('a non-finite minConfidence is clamped to 0 rather than dropping everything', (t) => {
  // finding.confidence >= NaN is always false, so an unclamped NaN — e.g. from
  // a library caller doing Number(process.env.MIN_CONF) on a bad value — would
  // silently discard every finding. That is fail-open in exactly the direction
  // this feature exists to prevent.
  const result = scrub({
    content: 'mail alice@example.com and key sk-abcdefghijklmnopqrstuvwxyz',
    options: { minConfidence: Number.NaN },
  });
  t.is(result.scrubbedContent, 'mail «Email_1» and key «Secret_1»');
  t.is(result.stats.totalEntities, 2);
});

test('an out-of-range minConfidence is clamped into 0-1', (t) => {
  const tooHigh = scrub({ content: NAME_AND_EMAIL, options: { minConfidence: 2 } });
  t.is(tooHigh.scrubbedContent, NAME_AND_EMAIL);

  const tooLow = scrub({
    content: NAME_AND_EMAIL,
    options: { enabledDetectors: ['NameDetector'], minConfidence: -1 },
  });
  t.is(tooLow.scrubbedContent, 'ask «Name_1» about «Email_1»');
});

test('overlapping low-confidence findings collapse to one suppressed region', (t) => {
  // Two weak detectors firing on the same span is one region left in the
  // clear, not two, so the count reflects regions rather than detector hits.
  const weakAt = (name: string, category: string) => ({
    name,
    detect: (text: string) => {
      const index = text.indexOf('555-123-4567');
      return index === -1
        ? []
        : [
            {
              category,
              span: [index, index + '555-123-4567'.length] as [number, number],
              value: '555-123-4567',
              placeholderPrefix: category,
              confidence: 0.2,
              method: 'entropy',
            },
          ];
    },
  });

  const result = scrub({
    content: 'call 555-123-4567',
    options: {
      customDetectors: [weakAt('WeakA', 'Name'), weakAt('WeakB', 'CodeTell')],
      minConfidence: 0.9,
    },
  });

  t.is(result.stats.suppressed?.total, 1);
});

test('ip address scrubbing and round-tripping works correctly', (t) => {
  const original = 'Server at 192.168.1.1 and ipv6 2001:db8::1';
  const scrubResult = scrub({ content: original });
  t.is(scrubResult.scrubbedContent, 'Server at «IpAddress_2» and ipv6 «IpAddress_1»');

  const rehydrated = rehydrate({
    content: scrubResult.scrubbedContent,
    sessionMap: scrubResult.sessionMap,
  });
  t.is(rehydrated.content, original);
});

// The worst failure mode for this project is partial disclosure that looks scrubbed:
// before the IPv4-embedded IPv6 branches existed, this emitted "«IpAddress_1».0.2.1".
test('an IPv4-mapped IPv6 address scrubs whole, leaving no digits behind', (t) => {
  const original = 'mapped ::ffff:192.0.2.1 here';
  const scrubResult = scrub({ content: original });
  t.is(scrubResult.scrubbedContent, 'mapped «IpAddress_1» here');

  const rehydrated = rehydrate({
    content: scrubResult.scrubbedContent,
    sessionMap: scrubResult.sessionMap,
  });
  t.is(rehydrated.content, original);
});

test('credit card scrubbing and round-tripping works correctly', (t) => {
  const original = 'Visa: 4532-0150-0000-0007, Amex: 3782 822463 10005';
  const scrubResult = scrub({ content: original });
  t.is(scrubResult.scrubbedContent, 'Visa: «CreditCard_2», Amex: «CreditCard_1»');

  const rehydrated = rehydrate({
    content: scrubResult.scrubbedContent,
    sessionMap: scrubResult.sessionMap,
  });
  t.is(rehydrated.content, original);
});

test('ssn scrubbing and round-tripping works correctly', (t) => {
  const original = 'User SSN is 123-45-6789.';
  const scrubResult = scrub({ content: original });
  t.is(scrubResult.scrubbedContent, 'User SSN is «Ssn_1».');

  const rehydrated = rehydrate({
    content: scrubResult.scrubbedContent,
    sessionMap: scrubResult.sessionMap,
  });
  t.is(rehydrated.content, original);
});

test('iban scrubbing and round-tripping works correctly', (t) => {
  const original = 'Wire to GB82 WEST 1234 5698 7654 32 today';
  const scrubResult = scrub({ content: original });
  t.is(scrubResult.scrubbedContent, 'Wire to «Iban_1» today');

  const rehydrated = rehydrate({
    content: scrubResult.scrubbedContent,
    sessionMap: scrubResult.sessionMap,
  });
  t.is(rehydrated.content, original);
});

test('disabledDetectors suppresses the high-risk PII detectors', (t) => {
  const original = 'Card 4532-0150-0000-0007, SSN 123-45-6789, IBAN GB82 WEST 1234 5698 7654 32';
  const result = scrub({
    content: original,
    options: {
      disabledDetectors: ['CreditCardDetector', 'SsnDetector', 'IbanDetector'],
    },
  });

  t.is(result.scrubbedContent, original);
  t.is(result.stats.totalEntities, 0);
});

test('disabledDetectors normalises IpAddressDetector without the Detector suffix', (t) => {
  const result = scrub({
    content: 'Server at 192.168.1.1',
    options: { disabledDetectors: ['IpAddress'] },
  });

  t.is(result.scrubbedContent, 'Server at 192.168.1.1');
});

test('an IP inside a URL resolves to the higher-priority Url finding', (t) => {
  const result = scrub({ content: 'Admin at http://192.168.1.1:8080/admin now' });

  t.is(result.scrubbedContent, 'Admin at «Url_1» now');
  t.deepEqual(result.stats.byCategory, { Url: 1 });
});

// CreditCard (priority 2) outranks Url (priority 6), so a card-shaped token
// inside a URL query string is pulled out as its own finding and the URL is
// narrowed around it. Pinned here so a future reorder of the priority table
// cannot silently re-leak the card number behind a redacted URL fragment.
test('a credit-card-shaped token inside a URL query is pulled out as its own finding', (t) => {
  const result = scrub({
    content: 'Pay at https://example.com/checkout?card=4532-0150-0000-0007&amount=10',
  });

  // The exact two-Url + one-CreditCard breakdown is the consequence of
  // collision-resolver narrowing the Url around the higher-priority card.
  t.is(result.scrubbedContent, 'Pay at «Url_2»«CreditCard_1»«Url_1»');
  t.deepEqual(result.stats.byCategory, { Url: 2, CreditCard: 1 });
});

// IbanDetector (priority 3) outranks UrlDetector (priority 6), so an IBAN in
// a URL path is pulled out and the URL is narrowed around it. The IBAN itself
// is Luhn-style validated, so a fake IBAN in the URL would stay inside the
// Url finding — the test uses the canonical valid GB IBAN to pin the split.
test('an IBAN inside a URL path is pulled out as its own finding', (t) => {
  const result = scrub({
    content: 'Send receipt to https://example.com/wire/GB82WEST12345698765432/ref',
  });

  t.is(result.scrubbedContent, 'Send receipt to «Url_2»«Iban_1»«Url_1»');
  t.deepEqual(result.stats.byCategory, { Url: 2, Iban: 1 });
});

// Realistic non-PII strings that the high-risk detectors must leave untouched.
// The four detectors added for #89 all sit above Email/Url/Path/Phone in the
// priority table, so a false positive here silently mangles ordinary content.
const NEGATIVE_CORPUS = [
  'Order number 123456789 shipped.',
  'Error code 402551234 returned.',
  'Invoice 987654321 is overdue',
  'Upgrade from 1.2.3 to 2.0.0',
  'Release 10.15.7 build 4532015000000007x',
  'Timestamp 1735689600000 recorded',
  'Device MAC: 00:1A:2B:3C:4D:5E on eth0',
  'Commit 9f2b4c1a8e3d5f7b0c2a4e6d8b1f3a5c7e9d0b2f landed',
  'Namespace std::vector and a :: b in prose',
  'Tracking 1Z999AA10123456784 delivered',
  'Zip 90210-1234 and phone extension 4567',
  'Latency was 000 12 3456 ms across runs',
  'Rows 402 00 1234 and 666 20 3000 in the table',
];

for (const sample of NEGATIVE_CORPUS) {
  test(`negative corpus: leaves "${sample}" untouched`, (t) => {
    const result = scrub({ content: sample });
    t.is(result.scrubbedContent, sample);
    t.is(result.stats.totalEntities, 0);
  });
}

test('scrub preserves trailing markdown punctuation and parentheses around URLs', (t) => {
  const result = scrub({ content: 'Check (https://example.com/api).' });
  t.is(result.scrubbedContent, 'Check («Url_1»).');
  t.is(result.sessionMap?.['«Url_1»'], 'https://example.com/api');

  const restored = rehydrate({
    content: result.scrubbedContent as string,
    sessionMap: result.sessionMap!,
  });
  t.is(restored.content, 'Check (https://example.com/api).');
});

test('scrub preserves markdown link formatting around URLs', (t) => {
  const result = scrub({ content: 'See [link](https://example.com/docs).' });
  t.is(result.scrubbedContent, 'See [link](«Url_1»).');
  t.is(result.sessionMap?.['«Url_1»'], 'https://example.com/docs');

  const restored = rehydrate({
    content: result.scrubbedContent as string,
    sessionMap: result.sessionMap!,
  });
  t.is(restored.content, 'See [link](https://example.com/docs).');
});

test('scrub handles URL with trailing markdown punctuation adjacent to email', (t) => {
  const result = scrub({
    content: 'Contact us at alice@example.com or visit (https://example.com/support).',
  });
  t.is(result.scrubbedContent, 'Contact us at «Email_1» or visit («Url_1»).');
  t.is(result.sessionMap?.['«Url_1»'], 'https://example.com/support');
  t.is(result.sessionMap?.['«Email_1»'], 'alice@example.com');

  const restored = rehydrate({
    content: result.scrubbedContent as string,
    sessionMap: result.sessionMap!,
  });
  t.is(restored.content, 'Contact us at alice@example.com or visit (https://example.com/support).');
});

test('scrubs a value named like an Object.prototype member and restores it', (t) => {
  for (const word of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    const result = scrub({
      content: `call ${word}() now`,
      sessionMap: {},
      options: { codeTellTerms: [word] },
    });
    t.is(result.scrubbedContent, 'call «CodeTell_1»() now', word);
    t.deepEqual(result.sessionMap, { '«CodeTell_1»': word }, word);
    t.deepEqual(result.stats.byCategory, { CodeTell: 1 });
  }
});

test('scrubs the issue example: a key whose value is "constructor"', (t) => {
  const result = scrub({ content: 'api_key = constructor', sessionMap: {} });
  t.is(result.scrubbedContent, 'api_key = «Secret_1»');
  t.deepEqual(result.sessionMap, { '«Secret_1»': 'constructor' });
});

test('counts findings for a category named like an Object.prototype member', (t) => {
  const detector = {
    name: 'ProtoDetector',
    detect: (text: string) => {
      const i = text.indexOf('zz');
      return i < 0
        ? []
        : [
            {
              category: 'constructor',
              span: [i, i + 2] as [number, number],
              value: 'zz',
              placeholderPrefix: 'constructor',
            },
          ];
    },
  };
  const result = scrub({
    content: 'a zz b',
    sessionMap: {},
    options: { customDetectors: [detector] },
  });
  t.is(result.scrubbedContent, 'a «constructor_1» b');
  t.is(Object.keys(result.stats.byCategory).join(), 'constructor');
  t.is(result.stats.byCategory.constructor, 1);
});

test('a connection string is one secret, not a secret beside an email fragment', (t) => {
  for (const url of [
    'postgres://admin:s3cretPass@db.internal:5432/app',
    'mongodb+srv://u:p%40ss@cluster0.x.mongodb.net/test',
    'https://user:pass@example.com/x',
  ]) {
    const result = scrub({ content: `connect with ${url} now`, sessionMap: {} });
    t.is(result.scrubbedContent, 'connect with «Secret_1» now', url);
    t.deepEqual(result.stats.byCategory, { Secret: 1 }, url);
    t.deepEqual(result.sessionMap, { '«Secret_1»': url }, url);
  }
});

test('a connection string stays one secret next to an email address', (t) => {
  const result = scrub({
    content: 'mail ops@example.com, db postgres://admin:pw@db.internal/app.',
    sessionMap: {},
  });
  t.is(result.scrubbedContent, 'mail «Email_1», db «Secret_1».');
});

test('secrets and emails on one line keep their own spans', (t) => {
  const json = scrub({
    content: '{ "api_key": "mysecretvalue123", "user": "alice@example.com" }',
    sessionMap: {},
  });
  t.is(json.scrubbedContent, '{ "api_key": "«Secret_1»", "user": "«Email_1»" }');
  t.deepEqual(json.sessionMap, {
    '«Secret_1»': 'mysecretvalue123',
    '«Email_1»': 'alice@example.com',
  });

  const mixed = scrub({
    content: 'path /home/alice/.env then password=hunter2hunter2 and bob@example.org.',
    sessionMap: {},
  });
  t.is(mixed.scrubbedContent, 'path «Path_1» then password=«Secret_1» and «Email_1».');
});

test('an email before a full stop and a phone number both survive on one line', (t) => {
  const result = scrub({ content: 'Contact alice@example.com. Call 555-123-4567', sessionMap: {} });
  t.is(result.scrubbedContent, 'Contact «Email_1». Call «Phone_1»');
});

test('a token in a URL query is redacted with its URL, not split from it', (t) => {
  const result = scrub({
    content: 'https://api.example.com/v1?token=abcdefghijklmnop',
    sessionMap: {},
  });
  t.is(result.scrubbedContent, '«Url_1»');
});

test('scrubs a document with thousands of findings in well under a second', (t) => {
  const emails = Array.from({ length: 10_000 }, (_, i) => `user${i}@example.com`);
  const start = Date.now();
  const result = scrub({ content: emails.join(' '), sessionMap: {} });
  t.true(Date.now() - start < 1000, `took ${Date.now() - start}ms`);
  t.is(result.stats.totalEntities, 10_000);
  t.false((result.scrubbedContent as string).includes('@example.com'));
});

test('numbers placeholders right-to-left and rebuilds the text in order', (t) => {
  const result = scrub({ content: 'a alice@x.com b bob@y.org c', sessionMap: {} });
  t.is(result.scrubbedContent, 'a «Email_2» b «Email_1» c');
});
