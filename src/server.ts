// Hebits Stremio addon. Streams torrents from your own qBittorrent, no debrid service.
import { timingSafeEqual } from 'node:crypto';
import { copyFileSync, statSync, truncateSync } from 'node:fs';
import type { HttpBindings } from '@hono/node-server';
import { serve } from '@hono/node-server';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import { Hebits } from 'hebits-client';
import type { Context } from 'hono';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { type MediaType, makeAddon } from './addon';
import { CONFIG_DIR, loadConfig, writeCookie } from './config';
import type { CookiePageReq, CookiePageRes } from './cookie-page';
import { handleCookiePage } from './cookie-page';
import { CoverCache } from './covers';
import { makeGrabber, UserError } from './grab';
import { createHealthTracker, FAILURE_HINT, type HebitsFailure } from './health';
import { makeHebits } from './hebits';
import { HomeLibrary } from './home';
import { parseHebitsId } from './library';
import { Notifier } from './notify';
import { makePlayer } from './play';
import { addonBaseUrl, parsePublicUrl } from './public-url';
import { QBit } from './qbit';
import { parseFindId } from './search';
import { Store } from './store';
import { TorrentMeta } from './torrentmeta';
import { VERSION } from './version';

const log = (...a: unknown[]): void => console.log(new Date().toISOString(), ...a);

const cfg = loadConfig();
const publicUrl = parsePublicUrl(process.env.HEBITS_PUBLIC_URL);
const store = new Store(CONFIG_DIR, cfg.timezone, (m) => log(m));
// The cookie MUST be a provider, never a bound string - see hebits.ts's makeHebits() for
// why (a paste through /cookie must take effect on the very next call, not the next
// restart).
const hebits = makeHebits(cfg);
const qbit = new QBit(cfg);
store.data.notified ??= {};
const notifier = new Notifier(
  cfg.notify || {},
  store.data.notified,
  () => store.save(),
  (m) => log(m),
);
const home = new HomeLibrary(qbit, log);
const torrentMeta = new TorrentMeta(qbit, log);
const covers = new CoverCache();
const LOG_FILE = cfg.logFile;
const GB = 1024 ** 3;

const { ensureTorrent, daily } = makeGrabber({ cfg, store, hebits, qbit, log });
const { health, noteLogin } = createHealthTracker(notifier, log);
const addon = makeAddon({ cfg, store, hebits, qbit, home, covers, daily, version: VERSION, log, noteLogin });
const player = makePlayer({ cfg, store, qbit, home, torrentMeta, ensureTorrent, cachedItem: addon.cachedItem, log });

function isMediaType(x: string | undefined): x is MediaType {
  return x === 'movie' || x === 'series';
}

// ---- request handling -----------------------------------------------------

function tokenOk(given: string | undefined): boolean {
  const a = Buffer.from(given || '');
  const b = Buffer.from(cfg.token);
  return a.length === b.length && timingSafeEqual(a, b);
}

type AppEnv = { Bindings: HttpBindings };

function json(c: Context<AppEnv>, code: ContentfulStatusCode, body: unknown): Response {
  return c.json(body, code, {
    // c.json()'s own default is a bare `application/json` (no charset); server.js always
    // sent the charset, so it's spelled out here rather than left to Hono's default.
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Private-Network': 'true',
    'Cache-Control': 'no-store',
  });
}

// A stray `%` in a route segment is a malformed request from whoever built the URL, not a
// server error - decodeURIComponent throws URIError on it either way. The handlers below
// take the RAW (still-encoded) id, exactly as server.js's `m[2]` did, so only whether this
// returns null is used by a caller, never the decoded string itself.
//
// Returns the decoded value (never a bare `decodeURIComponent(s);` statement, nor a
// tautology like `.length >= 0` that only exists to have *a* return value) because
// rolldown's dead-code elimination cannot see that decodeURIComponent can throw: a call
// whose result is provably unused - or whose result the optimizer can fold to a constant
// regardless of input - gets removed as "pure", taking the whole try/catch, and this guard,
// out of the shipped bundle. A caller branching on `=== null` genuinely depends on a value
// that cannot be computed without calling decodeURIComponent on a runtime string, so
// there's nothing left for an optimizer to fold away. See test/bundle.test.ts, which
// exercises dist/ for exactly this class of bug.
function decodeOrNull(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

// Private Network Access: lets an https web page fetch from this LAN address.
function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Private-Network': 'true',
    },
  });
}

// Adapts a Hono request into the minimal streaming-body shape handleCookiePage expects, so
// its own body-accumulation and 16KB cutoff (in cookie-page.ts) run unchanged.
function toCookiePageReq(c: Context<AppEnv>): CookiePageReq {
  return {
    method: c.req.method,
    async *[Symbol.asyncIterator]() {
      const reader = c.req.raw.body?.getReader();
      if (!reader) return;
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          yield decoder.decode(value, { stream: true });
        }
      } finally {
        reader.releaseLock();
      }
    },
  };
}

// handleCookiePage writes through a writeHead/end pair (its own CookiePageRes shape); this
// captures that into a real Response instead of a node ServerResponse.
async function runCookiePage(c: Context<AppEnv>): Promise<Response> {
  let statusCode = 200;
  let headers: Record<string, string> = {};
  let body = '';
  const res: CookiePageRes = {
    writeHead(code, h) {
      statusCode = code;
      headers = h;
    },
    end(b = '') {
      body = b;
    },
  };
  // The dependency list handleCookiePage takes is exactly {health, log, hebits,
  // writeCookie, noteLogin} - see cookie-page.ts's CookiePageDeps. Passing a subset would
  // throw a ReferenceError inside the one page that exists to recover from a broken
  // login, so every member is listed here explicitly.
  await handleCookiePage(toCookiePageReq(c), res, {
    health,
    log,
    // A fresh, disposable client bound to the candidate cookie - verifying a paste must
    // never touch the cookie the running server (`hebits` above) is already using. Still a
    // provider (never a bound string), matching CookiePageDeps' own doc comment and
    // hebits.ts's makeHebits() - consistency at this one boundary matters more than the
    // string form being harmless for a single verify-and-discard call.
    hebits: (cookie: string) => new Hebits({ cookie: () => cookie }),
    writeCookie: (cookie: string) => writeCookie(cfg.cookiePath, cookie),
    noteLogin,
  });
  return new Response(body, { status: statusCode, headers });
}

const app = new Hono<AppEnv>();

app.all('*', async (c) => {
  // Parsed from the raw URL, exactly as server.js's `new URL(req.url, 'http://x')` did -
  // never from Hono's own (decoding) path parser - so a malformed `%` in an id surfaces
  // through the same explicit decodeURIComponent/catch below, not through Hono's routing.
  const url = new URL(c.req.url);
  const [, token, ...rest] = url.pathname.split('/');
  if (!tokenOk(token)) return json(c, 404, { error: 'not found' });
  const baseUrl = addonBaseUrl(publicUrl, c.req.header('host'), cfg.token);
  const route = rest.join('/');
  const { incoming, outgoing } = c.env;
  // Set once a handler starts writing straight to the raw node response (poster/play),
  // bypassing Hono's own Response entirely - the catch block below needs to know which
  // response object a failure must be reported through.
  let usedRaw = false;
  try {
    if (!route.startsWith('play/'))
      log(`${c.req.method} ${route} origin=${c.req.header('origin') || '-'} ua=${c.req.header('user-agent') || '-'}`);
    if (c.req.method === 'OPTIONS') return preflight();

    if (route === 'manifest.json') return json(c, 200, addon.manifest);

    let m = route.match(/^catalog\/(movie|series)\/(hebits-home|hebits-search)(?:-movies)?(?:\/([^/]*))?\.json$/);
    if (m) {
      const [, type, kind, extraRaw] = m;
      if (!isMediaType(type) || kind === undefined) return json(c, 404, { error: 'not found' });
      // A malformed `%` in the search text is a bad request from whoever built the URL,
      // not a server error - decodeURIComponent throws URIError on it either way.
      let extra: string | undefined;
      try {
        extra = extraRaw && decodeURIComponent(extraRaw);
      } catch {
        return json(c, 404, { error: 'not found' });
      }
      const handler = kind === 'hebits-search' ? addon.handleSearchCatalog : addon.handleCatalog;
      return json(c, 200, { metas: await handler(type, extra, baseUrl) });
    }

    m = route.match(/^meta\/(movie|series)\/(.+)\.json$/);
    if (m) {
      const [, type, rawId] = m;
      if (!isMediaType(type) || rawId === undefined) return json(c, 404, { error: 'not found' });
      // Same malformed-`%` guard as above: a bad id is a 404, not a 500.
      if (decodeOrNull(rawId) === null) return json(c, 404, { error: 'not found' });
      const find = parseFindId(rawId);
      const meta = find ? await addon.handleFindMeta(type, find, baseUrl) : await addon.handleMeta(rawId, baseUrl);
      return meta ? json(c, 200, { meta }) : json(c, 404, { error: 'not found' });
    }

    m = route.match(/^stream\/(movie|series)\/(.+)\.json$/);
    if (m) {
      const [, type, rawId] = m;
      if (!isMediaType(type) || rawId === undefined) return json(c, 404, { error: 'not found' });
      if (decodeOrNull(rawId) === null) return json(c, 404, { error: 'not found' });
      const findRef = parseFindId(rawId);
      if (findRef) return json(c, 200, { streams: await addon.handleFindStream(type, findRef, baseUrl) });
      if (parseHebitsId(rawId)) return json(c, 200, { streams: await addon.handleLibraryStream(type, rawId, baseUrl) });
      return json(c, 200, { streams: await addon.handleStream(type, rawId, baseUrl) });
    }

    m = route.match(/^poster\/([0-9a-fA-F]{40}|[0-9a-fA-F]{64}|\d+)$/);
    if (m) {
      const [, ref] = m;
      if (ref === undefined) return json(c, 404, { error: 'not found' });
      usedRaw = true;
      await addon.handlePoster(outgoing, ref);
      return RESPONSE_ALREADY_SENT;
    }

    m = route.match(/^play\/h\/([0-9a-fA-F]{40}|[0-9a-fA-F]{64})\/(\d+)\/(\d+)$/);
    if (m) {
      const [, hash, s, e] = m;
      if (hash === undefined || s === undefined || e === undefined) return json(c, 404, { error: 'not found' });
      usedRaw = true;
      await player.handlePlayLocal(incoming, outgoing, hash.toLowerCase(), s, e);
      return RESPONSE_ALREADY_SENT;
    }

    // The search-failure `⚠️` stream's url (see streamsFor in addon.ts): tapping it used
    // to hit no route at all (a bare JSON 404). Give it a readable message instead,
    // through the same UserError path every other play failure already uses. It gives the
    // hint for the CURRENT failure kind: a fixed "check the cookie" here contradicted the
    // stream's own text during an outage.
    if (route === 'play/error/0/0') {
      const state = health.hebitsLogin;
      throw new UserError(
        `Hebits search failed - ${state in FAILURE_HINT ? FAILURE_HINT[state as HebitsFailure] : 'see the warning text in the stream list.'}`,
      );
    }

    m = route.match(/^play\/(\d+)\/(\d+)\/(\d+)$/);
    if (m) {
      const [, hebitsId, s, e] = m;
      if (hebitsId === undefined || s === undefined || e === undefined) return json(c, 404, { error: 'not found' });
      usedRaw = true;
      await player.handlePlay(incoming, outgoing, hebitsId, s, e, url.searchParams);
      return RESPONSE_ALREADY_SENT;
    }

    if (route === 'cookie') return runCookiePage(c);

    if (route === 'notify-test') {
      const sent = await notifier.send('test', 'Hebits addon test', 'Notifications from the Hebits addon work.', { force: true });
      return json(c, sent ? 200 : 502, { sent, enabled: notifier.enabled });
    }

    if (route === 'status') {
      const d = await daily();
      // Read separately from daily() - dailyDownloads() no longer carries stats - and
      // tolerated: /status must still render without an account section when the tracker
      // is unreachable, exactly as a missing d.stats degraded before.
      const st = await hebits.stats().catch((e: Error) => {
        // e.message is a transport/API error (HTTP status, schema mismatch, etc.), never
        // the cookie itself - see grab.ts's identical `hebits daily downloads: …` log for
        // the same pattern against the same client.
        log(`hebits stats: ${e.message}`);
        return undefined;
      });
      return json(c, 200, {
        version: VERSION,
        account: st && {
          class: st.userClass,
          uploadedGB: +(st.uploaded / GB).toFixed(2),
          downloadedGB: +(st.downloaded / GB).toFixed(2),
          ratio: st.ratio,
          requiredRatio: st.requiredRatio,
          towardHebUser: `downloaded ${(st.downloaded / GB).toFixed(1)}/20 GB, ratio ${st.downloaded ? (st.uploaded / st.downloaded).toFixed(2) : '∞'}/1.25`,
        },
        downloadsToday: `${d.used}/${d.limit}`,
        // configIssues surfaces a config.json typo here, rather than leaving it buried in
        // the log as the only trace - see config.ts's loadConfig(). storeIssue is the same
        // idea for state.json: a corrupt ledger moved aside resets today's grab count, and
        // daily() falls back to that count exactly when Hebits' own counter is
        // unreachable - see store.ts's loadIssue. null when state.json loaded cleanly.
        health: { ...health, logFile: LOG_FILE, configIssues: cfg.configIssues, storeIssue: store.loadIssue },
        // null, not 0: freeSpace() throws when qBittorrent is unreachable, and /status is
        // the page you open precisely then - a 500 here (what server.js did) takes out the
        // one diagnostic surface at the moment it is needed. 0 would be a lie in the other
        // direction (a full disk), so an unknown free space says so.
        freeGB: await qbit
          .freeSpace()
          .then((bytes) => Math.round((bytes || 0) / GB))
          .catch((e: Error) => {
            log(`qbit free space: ${e.message}`);
            return null;
          }),
      });
    }

    return json(c, 404, { error: 'not found' });
  } catch (err) {
    const message = (err as Error).message;
    log(`${c.req.method} ${route}: ${message}`);
    const status = err instanceof UserError ? 409 : 500;
    if (usedRaw) {
      if (!outgoing.headersSent) {
        outgoing.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
        outgoing.end(message);
      } else {
        outgoing.destroy();
      }
      return RESPONSE_ALREADY_SENT;
    }
    return c.text(message, status, { 'Content-Type': 'text/plain; charset=utf-8' });
  }
});

// A supervisor that redirects stdout holds LOG_FILE open in append mode for the life of the
// process, so a rename here would leave that fd writing to the old (now unlinked) inode
// forever. Truncating in place is what makes rotation work with a descriptor this process
// does not own: do NOT "simplify" this into a rename/move, it would silently break rotation.
// It also requires that the supervisor writes to this exact path (cfg.logFile) - otherwise
// rotation trims a file nobody writes while the real log grows without bound.
function rotateLog(): void {
  try {
    if (statSync(LOG_FILE).size < 20 * 1024 * 1024) return;
    copyFileSync(LOG_FILE, `${LOG_FILE}.1`);
    truncateSync(LOG_FILE, 0);
    log('log rotated');
  } catch {
    // best-effort; a rotation failure must not take the server down
  }
}

rotateLog();
setInterval(rotateLog, 3600_000);
const runRestoreFocus = (): void => {
  player.restoreFocus().catch((e: Error) => log(`restore focus: ${e.message}`));
};
runRestoreFocus();
setInterval(runRestoreFocus, 30_000);

// The header @hono/node-server marks RESPONSE_ALREADY_SENT with, taken off the sentinel
// itself rather than spelled out, so a rename inside the package cannot quietly turn the
// guard below into a no-op.
const [ALREADY_SENT_HEADER = 'x-hono-already-sent'] = [...RESPONSE_ALREADY_SENT.headers.keys()];

// Hono answers a HEAD by re-dispatching the request as a GET and wrapping the result:
// `new Response(null, res)` (hono-base's #dispatch). The wrapper copies our headers, so
// the already-sent marker survives, but the object it produces is @hono/node-server's own
// optimised Response - `serve()` has replaced globalThis.Response by then - and a null
// body puts that on the responseViaCache fast path, which is checked BEFORE the marker.
// So node-server calls writeHead on a response the poster/play handlers have already
// written and ended; the ERR_HTTP_HEADERS_SENT it throws is handled by destroying the
// socket, and the player's NEXT request on that keep-alive connection - the ranged GET
// after the HEAD probe play.ts documents - gets no response at all.
//
// Handing back the sentinel the package built at import time (a plain global Response,
// with no cache key) puts node-server back on the branch that writes nothing, which is
// what a raw-written response needs. It must be that object: a freshly constructed
// `new Response(null, …)` here would be the optimised class again and reintroduce the bug.
//
// Only HEAD, and that bound is deliberate rather than an optimisation: reading `.headers`
// on an optimised Response is not free of side effects - its getter replaces the cached
// header record with a Headers instance in place, which lowercases every header NAME on
// the way out. Header names are case-insensitive, so nothing breaks, but the three routes
// that hand Hono a plain record (the OPTIONS preflight, the /cookie page, and c.text()
// error bodies) would go out on the wire spelled differently than before this branch, and
// the wire bytes are exactly what this rewrite promises not to change. A HEAD is the only
// request Hono wraps, so it is the only one that needs looking at.
const fetchWithRawHead: typeof app.fetch = async (request, env, ctx) => {
  const res = await app.fetch(request, env, ctx);
  if (request.method !== 'HEAD') return res;
  return res.headers.get(ALREADY_SENT_HEADER) ? RESPONSE_ALREADY_SENT : res;
};

const server = serve({ fetch: fetchWithRawHead, hostname: process.env.HEBITS_BIND_ADDRESS || '0.0.0.0', port: cfg.port }, () =>
  log(`hebits addon v${VERSION} listening on :${cfg.port}`),
);

// A port collision is the one startup failure this process cannot fix by itself: picking a
// free port instead would change the manifest URL, and that URL is installed on a TV. So it
// exits - but it says which port and what to do, because under a supervisor that restarts on
// exit this becomes a loop, and a loop whose log is a stack trace tells nobody anything.
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    log(`port ${cfg.port} is already in use. Set a different "port" in config.json and start again.`);
    process.exit(1);
  }
  throw err;
});
