const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const winston = require('winston');

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

const SESSION_LIFETIME = 30 * DAY;
const CHECK_EVERY = 5 * MINUTE; // how long signing out elsewhere may take to arrive
const RETRY_AFTER = MINUTE;
const USER_CACHE = 10 * MINUTE;
const MAX_CACHED = 10000;

const NAME = /^[0-9a-f]{64}$/;

const random = () => crypto.randomBytes(32).toString('base64url');

// Oldest entries go first, which bounds the memory use
const remember = (map, key, value) => {
  map.delete(key);
  if (map.size >= MAX_CACHED) map.delete(map.keys().next().value);
  map.set(key, value);
};

// Logs people in with their Acro Network account.
//
// acro-api checks who someone is, AcroBin then keeps its own session. The
// sessions are encrypted files, so they survive a restart and can be ended.
module.exports = class Accounts {

  // options[siteUrl] - address of this site
  // options[apiUrl], options[apiKey] - acro-api, and the key it gave AcroBin
  // options[path] - where to keep the sessions
  constructor(options, vault) {
    this.enabled = !!(options.siteUrl && options.apiUrl && options.apiKey);
    if (!this.enabled) return;
    this.siteOrigin = new URL(options.siteUrl).origin;
    this.apiOrigin = new URL(options.apiUrl).origin;
    this.apiKey = options.apiKey;
    this.secure = this.siteOrigin.startsWith('https:');
    this.vault = vault;
    this.path = options.path;
    this.sessions = new Map();
    this.users = new Map();
    fs.mkdirSync(this.path, { recursive: true, mode: 0o700 });
  }

  // ----- acro-api

  async callApi(route, body) {
    const response = await fetch(this.apiOrigin + route, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + this.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error('acro-api answered ' + route + ' with ' + response.status);
    return (await response.json()).data;
  }

  // ----- cookies

  cookieName(name) {
    return (this.secure ? '__Host-' : '') + 'acrobin-' + name;
  }

  readCookie(request, name) {
    const start = this.cookieName(name) + '=';
    const found = (request.headers.cookie || '').split(/; */).find((c) => c.startsWith(start));
    return found ? found.slice(start.length) : '';
  }

  writeCookie(response, name, value, maxAge) {
    const cookies = [].concat(response.getHeader('set-cookie') || []);
    cookies.push(
      this.cookieName(name) + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' +
      Math.floor(maxAge / 1000) + (this.secure ? '; Secure' : '')
    );
    response.setHeader('set-cookie', cookies);
  }

  // ----- logging in

  // Only pages of this site: anything else could send people elsewhere
  static safeReturn(target) {
    return /^\/[\w.-]*$/.test(target || '') ? target : '/';
  }

  // Remember a secret in this browser, and return where to log in
  start(response, target) {
    const verifier = random();
    const state = crypto.createHash('sha256').update(verifier).digest('base64url');
    this.writeCookie(response, 'login', verifier + Accounts.safeReturn(target), 10 * MINUTE);
    return this.apiOrigin + '/services/authorize?' +
      new URLSearchParams({ service: 'acrobin', state: state });
  }

  // Exchange the code for the user. Returns the page to continue on.
  async finish(request, response, code, state) {
    const cookie = this.readCookie(request, 'login');
    this.writeCookie(response, 'login', '', 0);
    const verifier = cookie.slice(0, 43);
    const expected = crypto.createHash('sha256').update(verifier).digest('base64url');
    // Someone else's login link must never log this browser in to their account
    if (verifier.length !== 43 || !code || state !== expected) {
      throw new Error('login was not started in this browser');
    }
    const { sessionId, user } = await this.callApi('/services/token', { code, verifier });

    await this.end(request, response); // a previous session must not stay behind
    const token = random();
    const now = Date.now();
    const session = { user, acroSessionId: sessionId, createdAt: now, expiresAt: now + SESSION_LIFETIME };
    const name = this.vault.fileName('session ' + token);
    await fs.promises.writeFile(
      path.join(this.path, name),
      this.vault.encrypt(name + '.session', Buffer.from(JSON.stringify(session))),
      { flag: 'wx', mode: 0o600 }
    );
    remember(this.sessions, name, { session, checkAt: now + CHECK_EVERY });
    this.writeCookie(response, 'session', token, SESSION_LIFETIME);
    return Accounts.safeReturn(cookie.slice(43));
  }

  // ----- sessions

  sessionName(request) {
    const token = this.enabled && this.readCookie(request, 'session');
    return /^[\w-]{43}$/.test(token) ? this.vault.fileName('session ' + token) : null;
  }

  async loadSession(name) {
    let raw;
    try {
      raw = await fs.promises.readFile(path.join(this.path, name));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    return JSON.parse(this.vault.decrypt(name + '.session', raw));
  }

  // The user who sent the request, or null
  async userOf(request) {
    const name = this.sessionName(request);
    if (!name) return null;
    // Requests that change something must come from our own pages
    const reads = request.method === 'GET' || request.method === 'HEAD';
    if (!reads && request.headers.origin !== this.siteOrigin) return null;

    let entry = this.sessions.get(name);
    if (!entry) {
      const session = await this.loadSession(name);
      if (!session) return null;
      entry = { session, checkAt: 0 };
      remember(this.sessions, name, entry);
    }
    if (entry.session.expiresAt <= Date.now()) {
      await this.forget(name);
      return null;
    }
    if (entry.checkAt <= Date.now()) {
      // Shared, so that simultaneous requests ask acro-api only once
      entry.checking = entry.checking || this.check(entry).finally(() => { entry.checking = null; });
      if (!await entry.checking) {
        await this.forget(name);
        return null;
      }
    }
    return entry.session.user;
  }

  // Ask acro-api whether the user is still signed in there
  async check(entry) {
    try {
      const user = await this.callApi('/services/session', { sessionId: entry.session.acroSessionId });
      if (!user || user.id !== entry.session.user.id) return false;
      entry.session.user = user;
      entry.checkAt = Date.now() + CHECK_EVERY;
    } catch (err) {
      // Don't log everyone out because acro-api restarts
      winston.warn('could not check a session', { error: err.message });
      entry.checkAt = Date.now() + RETRY_AFTER;
    }
    return true;
  }

  async forget(name) {
    this.sessions.delete(name);
    await fs.promises.rm(path.join(this.path, name), { force: true });
  }

  async end(request, response) {
    const name = this.sessionName(request);
    if (name) await this.forget(name);
    this.writeCookie(response, 'session', '', 0);
  }

  async purge(now = Date.now()) {
    if (!this.enabled) return;
    for (const name of await fs.promises.readdir(this.path)) {
      if (!NAME.test(name)) continue;
      const session = await this.loadSession(name).catch(() => null);
      if (session && session.expiresAt <= now) await this.forget(name);
    }
  }

  // ----- other users

  // Find an account by { username } or { email }, for invitations
  lookup(query) {
    return this.callApi('/services/lookup', query);
  }

  // Have acro-api email someone, because AcroBin doesn't know addresses
  async notifyExpiring(userId, count, deleteAt) {
    try {
      await this.callApi('/services/bins-expiring', { userId, count, deleteAt });
    } catch (err) {
      winston.error('could not email a user about expiring bins', { error: err.message });
    }
  }

  // The current name and avatar of a user. The one stored with their bin is
  // shown while acro-api can't be reached.
  async describe(owner) {
    if (!owner) return null;
    let user = owner;
    const cached = this.enabled && this.users.get(owner.id);
    if (cached && cached.until > Date.now()) {
      user = cached.user;
    } else if (this.enabled) {
      try {
        const [found] = await this.callApi('/services/users', { userIds: [owner.id] });
        user = found || { name: 'Deleted user', username: null, image: null };
        remember(this.users, owner.id, { user, until: Date.now() + USER_CACHE });
      } catch (err) {
        winston.warn('could not look up a user', { error: err.message });
        remember(this.users, owner.id, { user, until: Date.now() + RETRY_AFTER });
      }
    }
    return { name: user.name, username: user.username, image: user.image };
  }

};
