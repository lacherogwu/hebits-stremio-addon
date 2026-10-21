import { expect, test } from 'vitest';
import { LoginExpiredError, UnavailableError } from 'hebits-client';
import { createHealthTracker, failureKind } from '../src/health';
import type { Notifier } from '../src/notify';

interface SentCall {
  kind: string;
  title: string;
  message: string;
  opts?: { force?: boolean };
}

function fakeNotifier(): Pick<Notifier, 'send' | 'reset'> & { sent: SentCall[]; resets: string[] } {
  const sent: SentCall[] = [];
  const resets: string[] = [];
  return {
    sent,
    resets,
    send: async (kind, title, message, opts) => {
      sent.push({ kind, title, message, opts });
      return true;
    },
    reset: (kind) => {
      resets.push(kind);
    },
  };
}

test('cold start: unknown -> ok updates health but sends no notification', () => {
  const notifier = fakeNotifier();
  const { health, noteLogin } = createHealthTracker(notifier, () => {});

  expect(health.hebitsLogin).toBe('unknown');
  noteLogin(true);
  expect(health.hebitsLogin).toBe('ok');
  expect(notifier.sent).toEqual([]);
  expect(notifier.resets).toEqual([]);
});

const DOWN = new UnavailableError('Hebits is unavailable: HTTP 503 for ajax.php');
const EXPIRED = new LoginExpiredError('Hebits redirected to login — the cookie has expired');
const OTHER = new Error('ajax.php?action=browse: response.results is missing');

test('the error class decides the state: dead cookie, outage, or anything else', () => {
  expect(failureKind(EXPIRED)).toBe('expired');
  expect(failureKind(DOWN)).toBe('down');
  expect(failureKind(OTHER)).toBe('failing');
  expect(failureKind('a string')).toBe('failing');
});

test('ok -> expired sends the login alert', () => {
  const notifier = fakeNotifier();
  const { health, noteLogin } = createHealthTracker(notifier, () => {});

  noteLogin(true); // reach 'ok' silently first
  noteLogin(false, EXPIRED);
  expect(health.hebitsLogin).toBe('expired');
  expect(health.error).toBe(EXPIRED.message);
  expect(notifier.sent.map((s) => s.kind)).toEqual(['login']);
});

test('expired -> ok sends login-ok and resets every failure throttle', () => {
  const notifier = fakeNotifier();
  const { health, noteLogin } = createHealthTracker(notifier, () => {});

  noteLogin(false, EXPIRED);
  noteLogin(true);
  expect(health.hebitsLogin).toBe('ok');
  expect(health.error).toBeNull();
  expect(notifier.resets).toEqual(['login', 'hebits-down', 'hebits-failing']);
  expect(notifier.sent.map((s) => s.kind)).toEqual(['login', 'login-ok']);
});

test('a repeated success while already ok sends nothing', () => {
  const notifier = fakeNotifier();
  const { health, noteLogin } = createHealthTracker(notifier, () => {});

  noteLogin(true); // unknown -> ok
  noteLogin(true); // ok -> ok, unchanged
  expect(health.hebitsLogin).toBe('ok');
  expect(notifier.sent).toEqual([]);
});

test('a repeated failure of the same kind does not re-fire', () => {
  const notifier = fakeNotifier();
  const { health, noteLogin } = createHealthTracker(notifier, () => {});

  noteLogin(false, DOWN);
  noteLogin(false, DOWN);
  expect(health.hebitsLogin).toBe('down');
  expect(notifier.sent.map((s) => s.kind)).toEqual(['hebits-down']);
});

// An outage that ends with the cookie dead must still say so: the second failure is a
// different kind under a different throttle key, so the outage cannot swallow it.
test('down -> expired still sends the login alert', () => {
  const notifier = fakeNotifier();
  const { health, noteLogin } = createHealthTracker(notifier, () => {});

  noteLogin(false, DOWN);
  noteLogin(false, EXPIRED);
  expect(health.hebitsLogin).toBe('expired');
  expect(notifier.sent.map((s) => s.kind)).toEqual(['hebits-down', 'login']);
});

// Pin: `login-ok` uses `force: true` so it fires immediately even though `noteLogin(false, ...)`
// above just recorded a send under a *different* kind's throttle window - this recovery alert
// must never wait out a quiet period.
test('the recovery alert is forced, bypassing any throttle', () => {
  const notifier = fakeNotifier();
  const { noteLogin } = createHealthTracker(notifier, () => {});

  noteLogin(false, DOWN);
  noteLogin(true);
  const recovery = notifier.sent.find((s) => s.kind === 'login-ok');
  expect(recovery?.opts?.force).toBe(true);
});

// The alert body is the owner's only signal that the addon has gone blind. 2026-10-21:
// Hebits went into maintenance (HTTP 503), and the alert - then one text for every failure -
// told the owner to paste a fresh cookie. Pin what must hold for each kind: it carries the
// underlying error, it never embeds a credential, and ONLY a dead cookie points at /cookie.
test('the login alert names /cookie, carries the error, and leaks no credential', () => {
  const notifier = fakeNotifier();
  const { noteLogin } = createHealthTracker(notifier, () => {});

  noteLogin(true); // reach 'ok' silently so the next call is a real transition
  noteLogin(false, EXPIRED);

  expect(notifier.sent).toHaveLength(1);
  const alert = notifier.sent[0];
  expect(alert?.kind).toBe('login'); // persisted throttle key - renaming it resets the throttle
  expect(alert?.title).toBe('Hebits login expired');
  expect(alert?.message).toContain('/cookie');
  expect(alert?.message).toContain('the cookie has expired');

  // Nothing cookie-shaped may appear. health.ts never receives the cookie, and this is what
  // stops a later "include the cookie so we can debug it" from shipping.
  const text = `${alert?.title} ${alert?.message}`;
  expect(text).not.toMatch(/PHPSESSID|session=/i);
});

test('the outage alert says Hebits is down, carries the status, and does not ask for a cookie', () => {
  const notifier = fakeNotifier();
  const { noteLogin } = createHealthTracker(notifier, () => {});

  noteLogin(true);
  noteLogin(false, DOWN);

  const alert = notifier.sent[0];
  expect(alert?.kind).toBe('hebits-down');
  expect(alert?.title).toBe('Hebits is down or unreachable');
  expect(alert?.message).toContain('HTTP 503');
  expect(alert?.message).not.toContain('/cookie');
});

test('any other failure alerts without claiming a dead cookie or an outage', () => {
  const notifier = fakeNotifier();
  const { noteLogin } = createHealthTracker(notifier, () => {});

  noteLogin(true);
  noteLogin(false, OTHER);

  const alert = notifier.sent[0];
  expect(alert?.kind).toBe('hebits-failing');
  expect(alert?.title).toBe('Hebits searches are failing');
  expect(alert?.message).toContain('response.results is missing');
  expect(alert?.message).not.toContain('/cookie');
  expect(alert?.message).not.toMatch(/is down/);
});
