const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const winston = require('winston');

const UserError = require('./user_error');

const DAY = 24 * 60 * 60 * 1000;
const GRACE = 7 * DAY; // between losing a license and losing what it gave
const MAX_REMEMBERED_VIEWS = 500000;
const DEFAULT_KEY_LENGTH = 10;

const MAX_FILES = 20;
const MAX_INVITES = 50;
const MAX_COMMENTS = 200;
const MAX_COMMENT_LENGTH = 1000;

const CUSTOM_KEY = /^[a-z0-9][a-z0-9_-]{1,48}[a-z0-9]$/;
// Pages of this site, now or later, and names that would look official
const RESERVED = [
  'about', 'account', 'accounts', 'acro', 'acrobin', 'acronet', 'acronetwork', 'acro-network',
  'admin', 'administrator', 'api', 'bin', 'bins', 'contact', 'discord', 'documents', 'help',
  'home', 'index', 'legal', 'license', 'login', 'logout', 'new', 'official', 'pricing',
  'privacy', 'raw', 'register', 'search', 'security', 'settings', 'shop', 'staff', 'static',
  'status', 'support', 'terms'
];

const UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]/u;

const notFound = () => new UserError(404, 'Document not found.');

const cleanName = (value, length, what) => {
  const name = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (name.length > length) throw new UserError(400, what + ' can have up to ' + length + ' characters.');
  if (UNSAFE.test(name)) throw new UserError(400, what + ' contains characters that are not allowed.');
  return name;
};

// Everything that can be done with bins, wherever they are kept: as files, or
// in the database for people with a license.
//
// options[files] - EncryptedDocumentStore
// options[database] - MariaDocumentStore, or null to only have free bins
// options[licenses], options[accounts], options[vault], options[keyGenerator]
// options[keyLength], options[maxLength], options[retentionDays]
// options[reserved] - more names that can't be a custom link
class Bins {

  constructor(options) {
    this.files = options.files;
    this.database = options.database || null;
    this.licenses = options.licenses;
    this.accounts = options.accounts;
    this.vault = options.vault;
    this.keyGenerator = options.keyGenerator;
    this.keyLength = options.keyLength || DEFAULT_KEY_LENGTH;
    this.maxLength = options.maxLength;
    this.retention = (options.retentionDays || 30) * DAY;
    this.reserved = new Set(RESERVED.concat(options.reserved || []));
    this.locks = new Map();
    this.resetVisitors();
  }

  // Run changes to the same bin one after the other
  async lock(name, run) {
    const previous = this.locks.get(name) || Promise.resolve();
    const current = previous.then(run, run);
    this.locks.set(name, current);
    try {
      return await current;
    } finally {
      if (this.locks.get(name) === current) this.locks.delete(name);
    }
  }

  // ----- finding bins

  // Returns { name, store, meta } or null
  async find(key) {
    const name = this.vault.fileName(key);
    let store = this.files;
    let meta = await this.files.getMeta(name) || await this.adopt(key, name);
    if (!meta && this.database) {
      store = this.database;
      meta = await this.database.getMeta(name);
    }
    if (!meta || (meta.expiresAt !== null && meta.expiresAt <= Date.now())) return null;
    return { name, store, meta };
  }

  static isOwner(meta, user) {
    return !!(user && meta.owner && meta.owner.id === user.id);
  }

  static canRead(meta, user) {
    if (meta.access !== 'private' || Bins.isOwner(meta, user)) return true;
    return !!user && !meta.locked && (meta.invites || []).some((invite) => invite.userId === user.id);
  }

  // Like find, but everyone who may not see the bin gets "not found"
  async open(key, user) {
    const found = await this.find(key);
    if (!found || !Bins.canRead(found.meta, user)) throw notFound();
    return found;
  }

  // Change a bin, while nothing else does. Only the owner, unless it's shared.
  async change(key, user, run, options = {}) {
    return this.lock(this.vault.fileName(key), async () => {
      const found = await this.open(key, user);
      if (!options.shared && !Bins.isOwner(found.meta, user)) throw notFound();
      return run(found);
    });
  }

  static parseContent(meta, raw) {
    const text = raw.toString('utf8');
    return meta.format === 'files' ? JSON.parse(text) : [{ name: '', data: text }];
  }

  // Returns { meta, files }. Without files, the bin wants to be revealed first.
  async read(key, user, visitor) {
    const { name, store, meta } = await this.open(key, user);
    const isOwner = Bins.isOwner(meta, user);
    if (meta.burn && !isOwner) return { meta, files: null };
    const raw = await store.getPart(name, 'bin');
    if (!raw) throw notFound(); // deleted in the meantime
    const files = Bins.parseContent(meta, raw);
    const counts = visitor && !isOwner && this.isNewVisitor(name, visitor);
    return { meta: counts ? await this.countView(name, store) || meta : meta, files };
  }

  // Read a bin that is deleted after reading. Only one person gets the text.
  reveal(key, user) {
    return this.change(key, user, async ({ name, store, meta }) => {
      if (!meta.burn || Bins.isOwner(meta, user)) throw notFound();
      const raw = await store.getPart(name, 'bin');
      if (!raw) throw notFound();
      await store.remove(name, meta);
      return { meta, files: Bins.parseContent(meta, raw) };
    }, { shared: true });
  }

  // ----- views

  countView(name, store) {
    return this.lock(name, async () => {
      const meta = await store.getMeta(name);
      if (!meta) return null;
      meta.views++;
      await store.putMeta(name, meta);
      return meta;
    });
  }

  // Unique per day. Visitors are only remembered in memory, as a hash with a
  // random secret that changes daily, so nobody can be traced through it.
  resetVisitors() {
    this.visitorDay = Math.floor(Date.now() / DAY);
    this.visitorSecret = crypto.randomBytes(32);
    this.visitors = new Set();
  }

  isNewVisitor(name, visitor) {
    if (this.visitorDay !== Math.floor(Date.now() / DAY) ||
      this.visitors.size >= MAX_REMEMBERED_VIEWS) {
      this.resetVisitors();
    }
    const hash = crypto.createHmac('sha256', this.visitorSecret)
      .update(name + '\n' + visitor).digest('base64');
    if (this.visitors.has(hash)) return false;
    this.visitors.add(hash);
    return true;
  }

  // ----- saving

  acceptableKey() {
    return this.keyGenerator.createKey(this.keyLength);
  }

  checkFiles(files) {
    if (!Array.isArray(files) || !files.length) throw new UserError(400, 'Document is empty.');
    if (files.length > MAX_FILES) throw new UserError(400, 'A bin can have up to ' + MAX_FILES + ' files.');
    const clean = files.map((file) => {
      if (!file || typeof file.data !== 'string') throw new UserError(400, 'Could not read the document.');
      return { name: cleanName(file.name, 100, 'A file name'), data: file.data };
    });
    if (!clean.some((file) => file.data)) throw new UserError(400, 'Document is empty.');
    const length = clean.reduce((sum, file) => sum + file.data.length, 0);
    if (this.maxLength && length > this.maxLength) {
      throw new UserError(400, 'Document exceeds maximum length.');
    }
    return clean;
  }

  // Put the wanted changes into the metadata, when the license allows them.
  // Undoing something never needs a license. The files must be checked before.
  applyOptions(meta, options, license) {
    const need = (feature) => {
      if (this.database && license.features.includes(feature)) return;
      throw new UserError(403, 'This needs an active AcroBin Premium license.');
    };
    if (options.files !== undefined) {
      const files = options.files;
      const named = files.length > 1 || files[0].name;
      if (named) need('multi_file');
      meta.format = named ? 'files' : 'text';
      meta.length = files.reduce((sum, file) => sum + file.data.length, 0);
      meta.fileCount = files.length;
    }
    if (options.name !== undefined) {
      const name = cleanName(options.name, 80, 'The name') || null;
      if (name && name !== meta.name) need('custom_name');
      meta.name = name;
    }
    if (options.access !== undefined && options.access !== meta.access) {
      if (options.access === 'private') need('private');
      else if (options.access !== 'public') throw new UserError(400, 'Unknown access.');
      meta.access = options.access;
      meta.locked = false;
    }
    if (options.burn !== undefined && !!options.burn !== !!meta.burn) {
      if (options.burn) need('burn_after_read');
      meta.burn = !!options.burn;
    }
    if (options.url && options.url !== meta.key) {
      need('custom_url');
      if (!CUSTOM_KEY.test(options.url)) {
        throw new UserError(400, 'A link can have 3 to 50 lowercase letters, numbers, - and _, ' +
          'and starts and ends with a letter or number.');
      }
      if (this.reserved.has(options.url)) throw new UserError(409, 'This link is not available.');
      this.setKey(meta, options.url, true);
    }
  }

  setKey(meta, key, custom) {
    meta.key = key;
    meta.customKey = custom;
    meta.keyHistory.push({ key: key, since: Date.now() });
  }

  static encodeContent(meta, files) {
    return Buffer.from(meta.format === 'files' ? JSON.stringify(files) : files[0].data);
  }

  // options: files, and optionally name, url, access, burn
  // origin.ip and origin.who are sealed: the app can't read them back.
  async create(input, user, origin = {}) {
    const options = Object.assign({}, input, { files: this.checkFiles(input.files) });
    const license = await this.licenses.of(user);
    const now = Date.now();
    const meta = {
      id: crypto.randomUUID(),
      key: null,
      keyHistory: [],
      customKey: false,
      name: null,
      owner: user ? { id: user.id, name: user.name, username: user.username, image: user.image } : null,
      access: 'public',
      locked: false,
      burn: false,
      invites: [],
      comments: 0,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + this.retention,
      views: 0
    };
    meta.sealedAs = meta.id;
    this.applyOptions(meta, options, license);

    let store = this.files;
    if (this.database && license.features.includes('permanent')) {
      store = this.database;
      meta.expiresAt = null;
    }
    const parts = { bin: Bins.encodeContent(meta, options.files) };
    for (const type of ['ip', 'who']) {
      if (origin[type]) parts[type] = this.sealOrigin(meta, type, origin[type]);
    }

    if (meta.customKey) {
      const name = this.vault.fileName(meta.key);
      const taken = () => new UserError(409, 'This link is already taken.');
      return this.lock(name, async () => {
        if (await this.files.getMeta(name) || !await store.insert(name, meta, parts)) throw taken();
        return meta;
      });
    }
    // Keep choosing keys until one isn't taken
    for (let i = 0; i < 20; i++) {
      const key = this.acceptableKey();
      if (this.reserved.has(key)) continue;
      this.setKey(meta, key, false);
      if (await store.insert(this.vault.fileName(key), meta, parts)) return meta;
      meta.keyHistory.pop();
    }
    throw new Error('Could not find a free key');
  }

  sealOrigin(meta, type, details) {
    const record = Object.assign({ binId: meta.id, at: meta.createdAt }, details);
    return this.vault.seal(meta.sealedAs + '.' + type, Buffer.from(JSON.stringify(record)));
  }

  // The author opening their own bin is not a view
  ignoreVisitor(key, visitor) {
    this.isNewVisitor(this.vault.fileName(key), visitor);
  }

  // options: any of files, name, url, access, burn. With options.base, the
  // change is refused when the bin was edited after that time.
  async update(key, user, input) {
    const options = Object.assign({}, input);
    if (input.files !== undefined) options.files = this.checkFiles(input.files);
    const license = await this.licenses.of(user);
    return this.change(key, user, async (found) => {
      let { store, meta } = found;
      const { name } = found;
      if (options.files !== undefined && options.base !== meta.updatedAt) {
        throw new UserError(409, 'This bin was changed somewhere else. Copy your text and reload the page.');
      }
      if (options.files !== undefined && !license.features.includes('edit')) {
        throw new UserError(403, 'This needs an active AcroBin Premium license.');
      }
      const changed = JSON.parse(JSON.stringify(meta));
      this.applyOptions(changed, options, license);
      if (store === this.files) {
        // Nothing of a free bin can be changed
        if (!this.database || !license.features.includes('permanent')) {
          throw new UserError(403, 'This needs an active AcroBin Premium license.');
        }
        await this.move(name, meta);
        store = this.database;
        changed.expiresAt = null;
        changed.sealedAs = meta.sealedAs;
      }
      const parts = {};
      if (options.files !== undefined) {
        parts.bin = Bins.encodeContent(changed, options.files);
        // Two edits within a millisecond must still differ
        changed.updatedAt = Math.max(Date.now(), meta.updatedAt + 1);
      }
      const newName = this.vault.fileName(changed.key);
      if (newName !== name && await this.files.getMeta(newName) ||
        !await store.update(name, changed, parts)) {
        throw new UserError(409, 'This link is already taken.');
      }
      return changed;
    });
  }

  // ----- bins of one user

  async listByOwner(ownerId) {
    const lists = await Promise.all([
      this.files.listByOwner(ownerId), this.database ? this.database.listByOwner(ownerId) : []
    ]);
    const seen = new Map(); // a bin is in both places for a moment while it moves
    for (const meta of lists.flat()) {
      if (meta.expiresAt === null || meta.expiresAt > Date.now()) seen.set(meta.id, meta);
    }
    return [...seen.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  removeOwned(key, user) {
    return this.change(key, user, ({ name, store, meta }) => store.remove(name, meta));
  }

  // ----- invitations

  async invite(key, user, who) {
    const license = await this.licenses.of(user);
    if (!license.features.includes('private')) {
      throw new UserError(403, 'This needs an active AcroBin Premium license.');
    }
    const text = typeof who === 'string' ? who.trim() : '';
    let invite;
    if (/^@?[A-Za-z0-9_]{1,32}$/.test(text)) {
      const found = await this.accounts.lookup({ username: text.replace('@', '') });
      if (!found) throw new UserError(404, 'There is no account with this username.');
      invite = { userId: found.id, label: '@' + found.username };
    } else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) && text.length <= 254) {
      // Whether the email has an account must stay secret, so always go on
      const found = await this.accounts.lookup({ email: text });
      invite = { userId: found ? found.id : null, label: text.toLowerCase() };
    } else {
      throw new UserError(400, 'Enter a username or an email address.');
    }
    return this.change(key, user, async ({ name, store, meta }) => {
      if (meta.access !== 'private') throw new UserError(400, 'Only private bins have invitations.');
      const others = (meta.invites || []).filter((other) => other.label !== invite.label);
      if (others.length >= MAX_INVITES) {
        throw new UserError(400, 'A bin can have up to ' + MAX_INVITES + ' invitations.');
      }
      meta.invites = others.concat(Object.assign({ id: crypto.randomUUID() }, invite));
      meta.locked = false;
      await store.putMeta(name, meta);
      return meta;
    });
  }

  uninvite(key, user, id) {
    return this.change(key, user, async ({ name, store, meta }) => {
      meta.invites = (meta.invites || []).filter((invite) => invite.id !== id);
      await store.putMeta(name, meta);
      return meta;
    });
  }

  // ----- comments

  static async readComments(store, name) {
    const raw = await store.getPart(name, 'comments');
    return raw ? JSON.parse(raw) : [];
  }

  async listComments(key, user) {
    const { name, store, meta } = await this.open(key, user);
    return { meta, comments: await Bins.readComments(store, name) };
  }

  // Comments can be made by everyone who may read the bin
  changeComments(key, user, run) {
    return this.change(key, user, async ({ name, store, meta }) => {
      const comments = run(await Bins.readComments(store, name), meta);
      meta.comments = comments.length;
      await store.putPart(name, 'comments', Buffer.from(JSON.stringify(comments)), meta);
      await store.putMeta(name, meta);
      return { meta, comments };
    }, { shared: true });
  }

  async addComment(key, user, value) {
    const text = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
    if (!text) throw new UserError(400, 'Write something first.');
    if (text.length > MAX_COMMENT_LENGTH) {
      throw new UserError(400, 'A comment can have up to ' + MAX_COMMENT_LENGTH + ' characters.');
    }
    return this.changeComments(key, user, (comments, meta) => {
      if (meta.burn) throw notFound();
      if (comments.length >= MAX_COMMENTS) throw new UserError(400, 'This bin has too many comments.');
      return comments.concat({
        id: crypto.randomUUID(),
        author: { id: user.id, name: user.name, username: user.username, image: user.image },
        text: text,
        createdAt: Date.now()
      });
    });
  }

  // By whoever wrote it, or the owner of the bin
  removeComment(key, user, id) {
    return this.changeComments(key, user, (comments, meta) => comments.filter((comment) =>
      comment.id !== id || !(Bins.isOwner(meta, user) || comment.author.id === user.id)
    ));
  }

  // ----- licenses that come and go

  // Copy a file into the database, where it is kept for good
  async move(name, meta) {
    meta.expiresAt = null;
    // Files from before this field were sealed under their file name
    meta.sealedAs = meta.sealedAs || name;
    const parts = {};
    for (const type of ['bin', 'comments', 'who', 'ip']) parts[type] = await this.files.getPart(name, type);
    if (!await this.database.insert(name, meta, parts)) {
      // Copied before, but interrupted before the file was deleted
      const copy = await this.database.getMeta(name);
      if (!copy || copy.id !== meta.id) throw new Error('two bins have the same key');
    }
    await this.files.remove(name, meta);
  }

  // Bring all bins in line with the licenses of their owners
  async sync(now = Date.now()) {
    if (!this.database || !this.accounts.enabled) return;
    const ids = new Set(await this.database.ownerIds());
    for (const id of await this.files.ownerIds()) ids.add(id);
    // Throws when acro-api is down, so that nobody loses anything by accident
    const licenses = await this.licenses.fetch([...ids]);
    for (const [id, license] of licenses) {
      try {
        await this.settle(id, license, now);
      } catch (err) {
        winston.error('could not update the bins of a user', { error: err.message });
      }
    }
  }

  async settle(userId, license, now) {
    if (license.features.includes('permanent')) {
      await this.keep(userId);
      return this.database.putOwner(userId, 'active');
    }
    if (license.status === 'suspended') return this.database.putOwner(userId, 'suspended');

    const permanent = (await this.database.listByOwner(userId)).filter((meta) => meta.expiresAt === null);
    if (!permanent.length) return;
    const owner = await this.database.getOwner(userId);
    // A suspended license already had its grace period. Everything else gets
    // one here, for example when someone only unlinked their Discord account.
    if (owner.state !== 'suspended') {
      if (!owner.lostAt) return this.database.putOwner(userId, 'lost', now);
      if (now - owner.lostAt < GRACE) return;
    }
    const deleteAt = now + this.retention;
    let count = 0;
    for (const meta of permanent) {
      if (await this.downgrade(meta.key, deleteAt)) count++;
    }
    await this.database.putOwner(userId, 'ended');
    winston.info('a license ended', { bins: count });
    if (count) await this.accounts.notifyExpiring(userId, count, deleteAt);
  }

  // The license is back: nothing expires, and private bins can be shared again
  async keep(userId) {
    for (const meta of await this.files.listByOwner(userId)) {
      const name = this.vault.fileName(meta.key);
      await this.lock(name, async () => {
        const current = await this.files.getMeta(name);
        if (current && current.expiresAt > Date.now()) await this.move(name, current);
      });
    }
    for (const { key, expiresAt, locked } of await this.database.listByOwner(userId)) {
      if (expiresAt === null && !locked) continue;
      const name = this.vault.fileName(key);
      await this.lock(name, async () => {
        const meta = await this.database.getMeta(name);
        if (!meta) return;
        meta.expiresAt = null;
        meta.locked = false;
        await this.database.putMeta(name, meta);
      });
    }
  }

  // The text stays the same. Private bins never become public by themselves.
  downgrade(key, deleteAt) {
    const name = this.vault.fileName(key);
    return this.lock(name, async () => {
      const meta = await this.database.getMeta(name);
      if (!meta || meta.expiresAt !== null) return false;
      meta.name = null;
      meta.invites = [];
      meta.locked = meta.access === 'private';
      meta.expiresAt = deleteAt;
      const custom = meta.customKey;
      for (let i = 0; i < 20; i++) {
        if (custom) this.setKey(meta, this.acceptableKey(), false);
        if (await this.database.update(name, meta, {})) return true;
        meta.keyHistory.pop();
      }
      throw new Error('Could not find a free key');
    });
  }

  // Bins from before encryption are plain files named after the md5 of their
  // key. The key is only known once someone opens the link, so move them then.
  async adopt(key, name) {
    const old = path.join(this.files.basePath, crypto.createHash('md5').update(key).digest('hex'));
    let data, stat;
    try {
      data = await fs.promises.readFile(old);
      stat = await fs.promises.stat(old);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    const createdAt = Math.round(stat.mtimeMs);
    const id = crypto.randomUUID();
    const meta = {
      id: id, sealedAs: id, key: key, keyHistory: [{ key: key, since: createdAt }], owner: null,
      access: 'public', createdAt: createdAt, updatedAt: createdAt,
      expiresAt: Date.now() + this.retention, views: 0, length: data.toString('utf8').length
    };
    if (!await this.files.insert(name, meta, { bin: data })) return this.files.getMeta(name);
    await fs.promises.rm(old, { force: true });
    winston.info('encrypted a bin from the old store');
    return meta;
  }

  async purge(now = Date.now()) {
    const results = [await this.files.purge(now, (name, run) => this.lock(name, run))];
    if (this.database) results.push(await this.database.purge(now));
    const total = { bins: 0, ips: 0, unreadable: 0 };
    for (const result of results) {
      for (const field of Object.keys(total)) total[field] += result[field];
    }
    if (total.unreadable) {
      winston.error('some bins can not be decrypted, was ACROBIN_DATA_KEY changed?', total);
    } else if (total.bins || total.ips) {
      winston.info('purged', total);
    }
    return total;
  }

}

Bins.defaultKeyLength = DEFAULT_KEY_LENGTH;

module.exports = Bins;
