const winston = require('winston');
const busboy = require('busboy');

const readBody = require('./read_body');
const sendJson = require('./send_json');
const UserError = require('./user_error');
const visitor = require('./visitor');

const MINUTE = 60 * 1000;

const keyOf = (request) => request.params.id.split('.')[0];

// For handling everything that has to do with bins
module.exports = class DocumentHandler {

  // options[documents] - texts that belong to the site itself, like "about"
  constructor(options) {
    this.bins = options.bins;
    this.accounts = options.accounts;
    this.licenses = options.licenses;
    this.maxLength = options.maxLength; // none by default
    this.documents = new Map(Object.entries(options.documents || {}));
    this.recent = new Map(); // user ID -> times of their last comments and invitations
  }

  // What visitors may see about a bin. Never pass the metadata itself along.
  async describe(meta, user) {
    const isOwner = this.bins.constructor.isOwner(meta, user);
    const info = {
      key: meta.key,
      name: meta.name || meta.key,
      owner: await this.accounts.describe(meta.owner), // null for a guest
      isOwner: isOwner,
      access: meta.access,
      burn: !!meta.burn,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      expiresAt: meta.expiresAt,
      views: meta.views,
      comments: meta.comments || 0
    };
    if (isOwner) {
      info.customName = meta.name || '';
      info.locked = !!meta.locked;
      info.invites = (meta.invites || []).map(({ id, label }) => ({ id, label }));
    }
    return info;
  }

  async answer(response, { meta, files }, user) {
    sendJson(response, 200, {
      key: meta.key,
      data: files ? files[0].data : null,
      files: files,
      info: await this.describe(meta, user)
    });
  }

  // ----- reading

  async handleGet(request, response) {
    const key = keyOf(request);
    if (this.documents.has(key)) {
      const data = this.documents.get(key);
      return sendJson(response, 200, { key: key, data: data, files: [{ name: '', data: data }], info: null });
    }
    const user = await this.accounts.userOf(request);
    const viewer = request.method === 'HEAD' ? null : visitor.fingerprint(request, user);
    await this.answer(response, await this.bins.read(key, user, viewer), user);
  }

  // The plain text of a bin, or of one of its files: /raw/key/2
  async handleRawGet(request, response) {
    const key = keyOf(request);
    let files;
    if (this.documents.has(key)) {
      files = [{ data: this.documents.get(key) }];
    } else {
      const user = await this.accounts.userOf(request);
      const viewer = request.method === 'HEAD' ? null : visitor.fingerprint(request, user);
      files = (await this.bins.read(key, user, viewer)).files;
      if (!files) throw new UserError(403, 'This bin can only be opened once, on its own page.');
    }
    const file = files[Number(request.params.file || 1) - 1];
    if (!file) throw new UserError(404, 'Document not found.');
    response.writeHead(200, {
      'content-type': 'text/plain; charset=UTF-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex'
    });
    response.end(request.method === 'HEAD' ? undefined : file.data);
  }

  async handleReveal(request, response) {
    const user = await this.accounts.userOf(request);
    await this.answer(response, await this.bins.reveal(keyOf(request), user), user);
  }

  // Search engines may only show bins that someone made with an account
  async isIndexable(id) {
    const key = id.split('.')[0];
    if (this.documents.has(key)) return true;
    const found = await this.bins.find(key);
    return !!found && !!found.meta.owner && found.meta.access === 'public' && !found.meta.burn;
  }

  // ----- saving

  // Plain text, for the console: curl --data-binary @file .../documents
  async handlePost(request, response) {
    let data;
    try {
      data = await this.readText(request);
    } catch (err) {
      winston.warn('unreadable upload', { error: err.message });
      throw new UserError(400, 'Could not read the document.');
    }
    if (data === null) throw new UserError(400, 'Document exceeds maximum length.');
    await this.create(request, response, { files: [{ name: '', data: data }] });
  }

  // From the website: { files, name, url, access, burn }
  async handleCreate(request, response) {
    await this.create(request, response, await this.readJson(request));
  }

  async create(request, response, options) {
    const user = await this.accounts.userOf(request);
    const meta = await this.bins.create(options, user, visitor.origin(request, user));
    this.bins.ignoreVisitor(meta.key, visitor.fingerprint(request, user));
    sendJson(response, 200, { key: meta.key, info: await this.describe(meta, user) });
  }

  async handleUpdate(request, response) {
    const user = await this.member(request);
    const meta = await this.bins.update(keyOf(request), user, await this.readJson(request));
    sendJson(response, 200, { key: meta.key, info: await this.describe(meta, user) });
  }

  async handleDelete(request, response) {
    await this.bins.removeOwned(keyOf(request), await this.member(request));
    sendJson(response, 200, {});
  }

  // ----- invitations and comments

  async handleInvite(request, response) {
    const user = await this.member(request);
    this.slowDown(user);
    const { who } = await this.readJson(request);
    const meta = await this.bins.invite(keyOf(request), user, who);
    sendJson(response, 200, { info: await this.describe(meta, user) });
  }

  async handleUninvite(request, response) {
    const user = await this.member(request);
    const meta = await this.bins.uninvite(keyOf(request), user, request.params.invite);
    sendJson(response, 200, { info: await this.describe(meta, user) });
  }

  async sendComments(response, { meta, comments }, user) {
    const isOwner = this.bins.constructor.isOwner(meta, user);
    sendJson(response, 200, {
      comments: await Promise.all(comments.map(async (comment) => ({
        id: comment.id,
        author: await this.accounts.describe(comment.author),
        text: comment.text,
        createdAt: comment.createdAt,
        canDelete: isOwner || !!user && comment.author.id === user.id
      })))
    });
  }

  async handleComments(request, response) {
    const user = await this.accounts.userOf(request);
    await this.sendComments(response, await this.bins.listComments(keyOf(request), user), user);
  }

  async handleAddComment(request, response) {
    const user = await this.member(request);
    this.slowDown(user);
    const { text } = await this.readJson(request);
    await this.sendComments(response, await this.bins.addComment(keyOf(request), user, text), user);
  }

  async handleRemoveComment(request, response) {
    const user = await this.member(request);
    const result = await this.bins.removeComment(keyOf(request), user, request.params.comment);
    await this.sendComments(response, result, user);
  }

  // ----- the account

  async handleMe(request, response) {
    const user = await this.accounts.userOf(request);
    sendJson(response, 200, {
      enabled: this.accounts.enabled,
      user: user && { name: user.name, username: user.username, image: user.image },
      license: user && this.bins.database ? await this.licenses.of(user) : null
    });
  }

  async handleBins(request, response) {
    const user = await this.member(request);
    const bins = await this.bins.listByOwner(user.id);
    sendJson(response, 200, {
      bins: bins.map((meta) => ({
        key: meta.key,
        name: meta.name || meta.key,
        access: meta.access,
        locked: !!meta.locked,
        burn: !!meta.burn,
        createdAt: meta.createdAt,
        expiresAt: meta.expiresAt,
        views: meta.views,
        length: meta.length,
        files: meta.fileCount || 1
      }))
    });
  }

  // ----- helpers

  async member(request) {
    const user = await this.accounts.userOf(request);
    if (!user) throw new UserError(401, 'Please log in first.');
    return user;
  }

  // At most 10 comments and invitations a minute. Looking up accounts through
  // invitations must stay slow.
  slowDown(user) {
    const now = Date.now();
    if (this.recent.size > 10000) this.recent.clear();
    const times = (this.recent.get(user.id) || []).filter((time) => time > now - MINUTE);
    if (times.length >= 10) throw new UserError(429, 'That was fast. Please wait a minute.');
    this.recent.set(user.id, times.concat(now));
  }

  async readJson(request) {
    // Escaped characters take up to 6 bytes. The exact check comes afterwards.
    const text = await readBody(request, this.maxLength ? this.maxLength * 6 + 20000 : Infinity);
    if (text === null) throw new UserError(400, 'Document exceeds maximum length.');
    let value;
    try {
      value = JSON.parse(text);
    } catch (err) {
      throw new UserError(400, 'Could not read the request.');
    }
    if (!value || typeof value !== 'object') throw new UserError(400, 'Could not read the request.');
    return value;
  }

  // The text of an upload, or null when it is too large to be accepted
  readText(request) {
    // A character takes up to 4 bytes
    const maxBytes = this.maxLength ? this.maxLength * 4 : Infinity;
    const type = (request.headers['content-type'] || '').split(';')[0];
    if (type !== 'multipart/form-data') return readBody(request, maxBytes);

    // Parse a form to grab the data
    return new Promise((resolve, reject) => {
      let text = '';
      const form = busboy({ headers: request.headers, limits: { fieldSize: maxBytes, files: 0 } });
      form.on('field', (name, value, info) => {
        if (name === 'data') text = info.valueTruncated ? null : value;
      });
      form.on('error', reject);
      form.on('close', () => resolve(text));
      request.on('error', reject);
      request.on('aborted', () => reject(new Error('aborted')));
      request.pipe(form);
    });
  }

};
