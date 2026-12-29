const mysql = require('mysql2/promise');

const TABLES = [
  // name is a hash of the link. Only what is needed to find and delete bins is
  // readable, everything else is encrypted. Times are in ms.
  `CREATE TABLE IF NOT EXISTS bins (
    id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    name CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    ownerId VARCHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    expiresAt BIGINT NULL,
    ipUntil BIGINT NOT NULL,
    meta MEDIUMBLOB NOT NULL,
    bin LONGBLOB NOT NULL,
    comments MEDIUMBLOB NULL,
    who BLOB NULL,
    ip BLOB NULL,
    UNIQUE KEY bins_name (name),
    KEY bins_owner (ownerId),
    KEY bins_expires (expiresAt)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // What AcroBin last knew about the license of someone with bins in here
  `CREATE TABLE IF NOT EXISTS owners (
    userId VARCHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY,
    state VARCHAR(20) CHARACTER SET ascii NOT NULL,
    lostAt BIGINT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
];

const SEALED = ['who', 'ip'];
const PARTS = ['bin', 'comments', 'who', 'ip'];

// Keeps the bins of people with a license, in the same encrypted form as the
// files. See encrypted.js for the parts of a bin.
module.exports = class MariaDocumentStore {

  // options - host, port, user, password, database, ipRetention
  constructor(options, vault) {
    this.vault = vault;
    this.ipRetention = options.ipRetention;
    this.pool = mysql.createPool({
      host: options.host,
      port: options.port,
      user: options.user,
      password: options.password,
      database: options.database,
      connectionLimit: 10,
      connectTimeout: 5000,
      supportBigNumbers: true
    });
  }

  // Create the tables on first use, and try again after a failure
  prepare() {
    if (!this.prepared) {
      this.prepared = (async () => {
        for (const table of TABLES) await this.pool.query(table);
      })();
      this.prepared.catch(() => { this.prepared = null; });
    }
    return this.prepared;
  }

  async query(sql, values) {
    await this.prepare();
    return (await this.pool.query(sql, values))[0];
  }

  readMeta(row) {
    return JSON.parse(this.vault.decrypt(row.id + '.meta', row.meta));
  }

  encodeMeta(meta) {
    return this.vault.encrypt(meta.id + '.meta', Buffer.from(JSON.stringify(meta)));
  }

  encode(meta, type, data) {
    return SEALED.includes(type) ? data : this.vault.encrypt(meta.id + '.' + type, data);
  }

  async getMeta(name) {
    const [row] = await this.query('SELECT id, meta FROM bins WHERE name = ?', [name]);
    if (!row) return null;
    const meta = this.readMeta(row);
    // Rows can't be made to answer to another link
    if (this.vault.fileName(meta.key) !== name) throw new Error('bin has the wrong name');
    return meta;
  }

  async getPart(name, type) {
    if (!PARTS.includes(type)) throw new Error('unknown part');
    const [row] = await this.query('SELECT id, ' + type + ' AS data FROM bins WHERE name = ?', [name]);
    if (!row || !row.data) return null;
    return SEALED.includes(type) ? row.data : this.vault.decrypt(row.id + '.' + type, row.data);
  }

  // Returns false when the name is already taken
  async insert(name, meta, parts) {
    const part = (type) => parts[type] ? this.encode(meta, type, parts[type]) : null;
    try {
      await this.query(
        'INSERT INTO bins (id, name, ownerId, expiresAt, ipUntil, meta, bin, comments, who, ip) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          meta.id, name, meta.owner.id, meta.expiresAt, meta.createdAt + this.ipRetention,
          this.encodeMeta(meta), part('bin'), part('comments'), part('who'), part('ip')
        ]
      );
      return true;
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') return false;
      throw err;
    }
  }

  putMeta(name, meta) {
    return this.update(name, meta, {});
  }

  putPart(name, type, data, meta) {
    return this.update(name, meta, { [type]: data });
  }

  // Change everything at once. The name follows the key in the metadata.
  // Returns false when that name is already taken.
  async update(name, meta, parts) {
    const columns = {
      name: this.vault.fileName(meta.key), expiresAt: meta.expiresAt, meta: this.encodeMeta(meta)
    };
    for (const type of PARTS) {
      if (parts[type]) columns[type] = this.encode(meta, type, parts[type]);
    }
    try {
      await this.query('UPDATE bins SET ? WHERE id = ? AND name = ?', [columns, meta.id, name]);
      return true;
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') return false;
      throw err;
    }
  }

  async remove(name) {
    await this.query('DELETE FROM bins WHERE name = ?', [name]);
  }

  async ownerIds() {
    return (await this.query('SELECT DISTINCT ownerId FROM bins')).map((row) => row.ownerId);
  }

  async listByOwner(ownerId) {
    const rows = await this.query('SELECT id, meta FROM bins WHERE ownerId = ?', [ownerId]);
    return rows.map((row) => this.readMeta(row));
  }

  async getOwner(userId) {
    const [row] = await this.query('SELECT state, lostAt FROM owners WHERE userId = ?', [userId]);
    return row || { state: 'new', lostAt: null };
  }

  async putOwner(userId, state, lostAt) {
    await this.query(
      'INSERT INTO owners (userId, state, lostAt) VALUES (?, ?, ?) ' +
      'ON DUPLICATE KEY UPDATE state = VALUES(state), lostAt = VALUES(lostAt)',
      [userId, state, lostAt || null]
    );
  }

  async purge(now) {
    const bins = await this.query('DELETE FROM bins WHERE expiresAt <= ?', [now]);
    const ips = await this.query('UPDATE bins SET ip = NULL WHERE ip IS NOT NULL AND ipUntil <= ?', [now]);
    return { bins: bins.affectedRows, ips: ips.affectedRows, unreadable: 0 };
  }

};
