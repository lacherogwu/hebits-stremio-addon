import { expect, test } from 'vitest';
import { addonBaseUrl, parsePublicUrl } from '../src/public-url';

test('configured HTTPS path is used instead of the request host', () => {
  const url = parsePublicUrl('https://addon.example/hebits/');
  expect(addonBaseUrl(url, 'untrusted.example', 'testtoken')).toBe('https://addon.example/hebits/testtoken');
});

test('LAN installs keep their existing HTTP URL', () => {
  expect(addonBaseUrl(parsePublicUrl(undefined), '127.0.0.1:18700', 'testtoken')).toBe('http://127.0.0.1:18700/testtoken');
});

test.each(['http://addon.example', 'https://user:password@addon.example', 'https://addon.example?a=b', 'https://addon.example#x'])(
  'rejects unsafe public URL %s',
  (url) => {
    expect(() => parsePublicUrl(url)).toThrow();
  },
);
