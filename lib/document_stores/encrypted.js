const fs = require('fs');
const path = require('path');

const HOUR = 60 * 60 * 1000;
const NAME = /^([0-9a-f]{64})\.(bin|meta|comments|who|ip)$/;
const SEALED = ['who', 'ip'];

// Keeps bins as encrypted files. Every bin has a .meta file with what the app
// needs to know, and these parts:
//   .bin      - the text                           (encrypted)
//   .comments - what people wrote below it         (encrypted)
//   .who      - browser, device, language, ...     (sealed)
//   .ip       - the IP address, for 30 days        (sealed)
// Sealed parts arrive sealed, and nobody can open them here.
//
// The caller makes sure that a bin is changed by one request at a time.
//
// options[path] - Where to store
// options[ipRetention] - How long the IP address is kept, in ms
module.exports = class EncryptedDocumentStore {

  constructor(options, vault) {
    this.basePath = options.path;
    this.ipRetention = options.ipRetention;
    this.vault = vault;
    this.owners = new Map(); // user ID -> file names of their bins
    fs.mkdirSync(this.basePath, { recursive: true, mode: 0o700 });
    this.ready = this.loadOwners();
    this.ready.catch(() => {}); // reported by listByOwner
  }

  file(name, type) {
    return path.join(this.basePath, name + '.' + type);
  }

  async readFile(name, type) {
    try {
      return await fs.promises.readFile(this.file(name, type));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  // Write to the side first, so that a crash never leaves half a file
  async replaceFile(name, type, data) {
    const temp = this.file(name, type) + '.tmp';
    await fs.promises.writeFile(temp, data, { mode: 0o600 });
    await fs.promises.rename(temp, this.file(name, type));
  }

  async getMeta(name) {
    const raw = await this.readFile(name, 'meta');
    return raw && JSON.parse(this.vault.decrypt(name + '.meta', raw));
  }

  putMeta(name, meta) {
    return this.replaceFile(
      name, 'meta', this.vault.encrypt(name + '.meta', Buffer.from(JSON.stringify(meta)))
    );
  }

  async getPart(name, type) {
    const raw = await this.readFile(name, type);
    return raw && !SEALED.includes(type) ? this.vault.decrypt(name + '.' + type, raw) : raw;
  }

  encode(name, type, data) {
    return SEALED.includes(type) ? data : this.vault.encrypt(name + '.' + type, data);
  }

  putPart(name, type, data) {
    return this.replaceFile(name, type, this.encode(name, type, data));
  }

  // Returns false when the name is already taken
  async insert(name, meta, parts) {
    const options = { flag: 'wx', mode: 0o600 };
    try {
      await fs.promises.writeFile(this.file(name, 'bin'), this.encode(name, 'bin', parts.bin), options);
    } catch (err) {
      if (err.code === 'EEXIST') return false;
      throw err;
    }
    try {
      for (const type of SEALED) {
        if (parts[type]) await fs.promises.writeFile(this.file(name, type), parts[type], options);
      }
      // Last, because a bin exists once it has its metadata
      await this.putMeta(name, meta);
      this.indexOwner(name, meta);
    } catch (err) {
      await this.remove(name);
      throw err;
    }
    return true;
  }

  async remove(name, meta) {
    const owned = meta && meta.owner && this.owners.get(meta.owner.id);
    if (owned && owned.delete(name) && !owned.size) this.owners.delete(meta.owner.id);
    for (const type of ['meta', 'bin', 'comments', 'who', 'ip']) {
      await fs.promises.rm(this.file(name, type), { force: true });
    }
  }

  // Who owns what is only stored inside the encrypted files, so read them once
  async loadOwners() {
    for (const file of await fs.promises.readdir(this.basePath)) {
      const match = NAME.exec(file);
      if (!match || match[2] !== 'meta') continue;
      const meta = await this.getMeta(match[1]).catch(() => null);
      if (meta) this.indexOwner(match[1], meta);
    }
  }

  indexOwner(name, meta) {
    if (!meta.owner) return;
    if (!this.owners.has(meta.owner.id)) this.owners.set(meta.owner.id, new Set());
    this.owners.get(meta.owner.id).add(name);
  }

  async ownerIds() {
    await this.ready;
    return [...this.owners.keys()];
  }

  async listByOwner(ownerId) {
    await this.ready;
    const bins = [];
    for (const name of [...this.owners.get(ownerId) || []]) {
      const meta = await this.getMeta(name);
      if (meta) bins.push(meta);
    }
    return bins;
  }

  // Delete expired bins, old IP addresses, and leftovers of failed saves.
  // lock runs a change while nothing else changes the same bin.
  async purge(now, lock) {
    const result = { bins: 0, ips: 0, unreadable: 0 };
    const files = await fs.promises.readdir(this.basePath);
    const bins = new Set(files.filter((f) => f.endsWith('.meta')).map((f) => f.slice(0, -5)));

    for (const name of bins) {
      if (!NAME.test(name + '.meta')) continue;
      try {
        await lock(name, async () => {
          const meta = await this.getMeta(name);
          if (meta && meta.expiresAt !== null && meta.expiresAt <= now) {
            await this.remove(name, meta);
            result.bins++;
          }
        });
      } catch (err) {
        result.unreadable++; // most likely another key: never delete these
      }
    }

    for (const file of files) {
      const match = NAME.exec(file);
      if (!match || match[2] === 'meta') continue;
      const full = path.join(this.basePath, file);
      const stat = await fs.promises.stat(full).catch(() => null);
      if (!stat) continue;
      const age = now - stat.mtimeMs;
      const orphan = !bins.has(match[1]) && age > HOUR;
      if (orphan || (match[2] === 'ip' && age > this.ipRetention)) {
        await fs.promises.rm(full, { force: true });
        if (match[2] === 'ip') result.ips++;
      }
    }
    return result;
  }

};
