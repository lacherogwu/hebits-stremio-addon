import { LoginExpiredError, UnavailableError } from 'hebits-client';
import { expect, test } from 'vitest';
import type { CookiePageDeps, CookiePageReq, CookiePageRes } from '../src/cookie-page';
import { handleCookiePage } from '../src/cookie-page';
import type { Health } from '../src/health';

// A POST whose body is a single `cookie` field, streamed the way http.IncomingMessage
// streams a real request body (an async iterable of chunks).
function reqWith(cookie: string): CookiePageReq {
  const chunk = `cookie=${encodeURIComponent(cookie)}`;
  return {
    method: 'POST',
    async *[Symbol.asyncIterator]() {
      yield chunk;
    },
  };
}

function res(): CookiePageRes & { statusCode: number; body: string } {
  return {
    statusCode: 0,
    body: '',
    writeHead(statusCode: number) {
      this.statusCode = statusCode;
    },
    end(body = '') {
      this.body = body;
    },
  };
}

// Fakes only - nothing here touches the network or the filesystem. `checkLogin` and
// `writeCookie` are the two collaborators the tests care about; everything else is a
// harmless default so the dependency list stays complete without every test restating it.
function deps(
  over: { checkLogin?: (cookie: string) => Promise<void>; writeCookie?: (cookie: string) => void; log?: (message: string) => void } = {},
): CookiePageDeps {
  const health: Health = { hebitsLogin: 'unknown', checkedAt: null, error: null };
  const checkLogin = over.checkLogin ?? (async () => {});
  return {
    health,
    log: over.log ?? (() => {}),
    hebits: (cookie: string) => ({ checkLogin: () => checkLogin(cookie) }),
    writeCookie: over.writeCookie ?? (() => {}),
    // A minimal stand-in for health.ts's real noteLogin: enough to prove handleCookiePage
    // calls it (and mutates the same `health` the page reads), without re-testing
    // noteLogin's own throttling/notification behaviour, which is health.test.ts's job.
    noteLogin: (ok: boolean, err?: unknown) => {
      health.hebitsLogin = ok ? 'ok' : 'failing';
      health.checkedAt = new Date().toISOString();
      health.error = ok ? null : String(err ?? '') || null;
    },
  };
}

test('a valid cookie is verified then written', async () => {
  const writes: string[] = [];
  const seen: string[] = [];
  await handleCookiePage(
    reqWith('session=good'),
    res(),
    deps({
      checkLogin: async (c) => {
        seen.push(c);
      },
      writeCookie: (c: string) => writes.push(c),
    }),
  );
  // Verified before written, and with the same candidate value.
  expect(seen).toEqual(['session=good']);
  expect(writes).toEqual(['session=good']);
});

test('a dead cookie is rejected and nothing is written', async () => {
  const writes: string[] = [];
  const out = res();
  await handleCookiePage(
    reqWith('session=dead'),
    out,
    deps({
      checkLogin: async () => {
        throw new LoginExpiredError('not logged in');
      },
      writeCookie: (c: string) => writes.push(c),
    }),
  );
  expect(writes).toEqual([]);
  expect(out.body).not.toContain('session=dead');
});

// A paste during a Hebits outage never reaches a page that could judge the cookie. It must
// not be saved, and it must not read as "rejected" either - that sends the owner hunting for
// a fresh cookie when theirs is fine. The dead-cookie test above is the control: same
// handler, a real rejection, a 400 and no "could not be tested".
test('a paste during an outage is not saved, and says the cookie was not tested', async () => {
  const writes: string[] = [];
  const out = res();
  await handleCookiePage(
    reqWith('session=fine'),
    out,
    deps({
      checkLogin: async () => {
        throw new UnavailableError('Hebits is unavailable: HTTP 503 for /');
      },
      writeCookie: (c: string) => writes.push(c),
    }),
  );
  expect(writes).toEqual([]);
  expect(out.statusCode).toBe(503);
  expect(out.body).toContain('could not be tested');
  expect(out.body).toContain('HTTP 503');
});

test('control: a dead cookie is a 400 and not reported as untested', async () => {
  const out = res();
  await handleCookiePage(
    reqWith('session=dead'),
    out,
    deps({
      checkLogin: async () => {
        throw new LoginExpiredError('not logged in');
      },
    }),
  );
  expect(out.statusCode).toBe(400);
  expect(out.body).not.toContain('could not be tested');
});

test('the status line explains an outage instead of asking for a cookie', async () => {
  const d = deps();
  d.health.hebitsLogin = 'down';
  const out = res();
  await handleCookiePage({ method: 'GET', async *[Symbol.asyncIterator]() {} }, out, d);
  expect(out.body).toContain('Hebits is down');
  expect(out.body).toContain('not the problem');
});

test('the pasted value never appears in the response body on the success path either', async () => {
  const out = res();
  await handleCookiePage(reqWith('session=topsecret'), out, deps({ checkLogin: async () => {} }));
  expect(out.body).not.toContain('session=topsecret');
});

test('the pasted value never appears in a logged line on the failure path', async () => {
  const logs: string[] = [];
  await handleCookiePage(
    reqWith('session=dead-and-secret'),
    res(),
    deps({
      checkLogin: async () => {
        throw new LoginExpiredError('not logged in');
      },
      log: (m) => logs.push(m),
    }),
  );
  expect(logs.length).toBeGreaterThan(0); // the failure path does log something - just never the cookie
  for (const line of logs) expect(line).not.toContain('session=dead-and-secret');
});

test('the pasted value never appears in a logged line on the success path', async () => {
  const logs: string[] = [];
  await handleCookiePage(reqWith('session=good-and-secret'), res(), deps({ checkLogin: async () => {}, log: (m) => logs.push(m) }));
  for (const line of logs) expect(line).not.toContain('session=good-and-secret');
});

test('a successful save flips health to ok immediately, not on the next tick', async () => {
  const built = deps({ checkLogin: async () => {} });
  expect(built.health.hebitsLogin).toBe('unknown');
  await handleCookiePage(reqWith('session=good'), res(), built);
  expect(built.health.hebitsLogin).toBe('ok');
});

test('a GET renders the page without touching checkLogin or writeCookie', async () => {
  let checked = false;
  const writes: string[] = [];
  const out = res();
  await handleCookiePage(
    { method: 'GET', async *[Symbol.asyncIterator]() {} },
    out,
    deps({
      checkLogin: async () => {
        checked = true;
      },
      writeCookie: (c) => writes.push(c),
    }),
  );
  expect(checked).toBe(false);
  expect(writes).toEqual([]);
  expect(out.statusCode).toBe(200);
});

test('a value with no "=" is rejected before checkLogin is ever called', async () => {
  let checked = false;
  const out = res();
  await handleCookiePage(
    reqWith('not-a-cookie'),
    out,
    deps({
      checkLogin: async () => {
        checked = true;
      },
    }),
  );
  expect(checked).toBe(false);
  expect(out.statusCode).toBe(400);
});
