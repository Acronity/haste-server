/* global describe, it, before, beforeEach, after, afterEach */

var assert = require('assert');
var crypto = require('crypto');
var fs = require('fs');
var os = require('os');
var path = require('path');

var Bins = require('../lib/bins');
var Generator = require('../lib/key_generators/phonetic');
var Licenses = require('../lib/licenses');
var FileStore = require('../lib/document_stores/encrypted');
var MariaStore = require('../lib/document_stores/mariadb');
var Vault = require('../lib/vault');

var DAY = 24 * 60 * 60 * 1000;
var ALL = ['permanent', 'custom_name', 'custom_url', 'edit', 'private', 'multi_file', 'burn_after_read'];

var ann = { id: 'ann', name: 'Ann', username: 'ann' };
var bob = { id: 'bob', name: 'Bob', username: 'bob' };
var eve = { id: 'eve', name: 'Eve', username: 'eve' };

var text = function(value) { return { files: [{ name: '', data: value }] }; };
var refused = function(status) { return function(err) { return err.status === status; }; };

describe('bins', function() {

  var dir, keys, files, database, bins, states, notices, apiDown;

  var open = function(k) {
    var vault = new Vault(k || keys);
    files = new FileStore({ path: dir, ipRetention: 30 * DAY }, vault);
    var accounts = {
      enabled: true,
      callApi: async function(route, body) {
        if (apiDown) throw new Error('down');
        var result = {};
        body.userIds.forEach(function(id) {
          result[id] = {};
          if (states[id]) ALL.forEach(function(f) { result[id]['acrobin.' + f] = { status: states[id], until: null }; });
        });
        return result;
      },
      lookup: async function(query) {
        return [ann, bob, eve].find(function(u) {
          return u.username === query.username || u.username + '@x.co' === query.email;
        }) || null;
      },
      notifyExpiring: async function(id, count, at) { notices.push([id, count, at]); }
    };
    bins = new Bins({
      files: files, database: database, licenses: new Licenses(accounts), accounts: accounts,
      vault: vault, keyGenerator: new Generator(), keyLength: 14, maxLength: 1000
    });
    if (database) database.vault = vault;
    return bins;
  };

  var set = async function(user, state) {
    states[user.id] = state;
    bins.licenses.cache.clear();
  };

  var read = async function(key, user, visitor) {
    return (await bins.read(key, user, visitor)).files[0].data;
  };

  var everything = function() {
    return fs.readdirSync(dir).map(function(file) {
      return file + fs.readFileSync(path.join(dir, file), 'latin1');
    }).join('\n');
  };

  beforeEach(function() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acrobin-'));
    keys = Vault.generateKeys();
    states = {};
    notices = [];
    apiDown = false;
    open();
  });

  afterEach(function() {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('should give back what was saved, also after a restart', async function() {
    var meta = await bins.create(text('h\u00e9llo \u{1F600}'), null);
    assert.equal(meta.key.length, 14);
    assert.equal(await open().read(meta.key).then(function(r) { return r.files[0].data; }), 'h\u00e9llo \u{1F600}');
    await assert.rejects(bins.read('other'), refused(404));
  });

  it('should not leave anything readable on disk', async function() {
    var meta = await bins.create(text('the-content'), ann, { ip: { ip: '203.0.113.9' }, who: { userAgent: 'Firefox' } });
    await bins.addComment(meta.key, bob, 'the-comment');
    assert.equal(fs.readdirSync(dir).length, 5);
    [meta.key, 'the-content', 'the-comment', '203.0.113.9', 'Firefox', 'createdAt', 'Ann'].forEach(function(value) {
      assert.ok(!everything().includes(value), value);
    });
  });

  it('should only open sealed records with the private key', async function() {
    var meta = await bins.create(text('x'), null, { ip: { ip: '203.0.113.9' } });
    var sealed = await files.getPart(bins.vault.fileName(meta.key), 'ip');
    var unseal = function(pem, context) {
      return JSON.parse(Vault.unseal(crypto.createPrivateKey(pem), context, sealed));
    };
    assert.equal(unseal(keys.sealPrivateKey, meta.sealedAs + '.ip').ip, '203.0.113.9');
    assert.throws(function() { unseal(Vault.generateKeys().sealPrivateKey, meta.sealedAs + '.ip'); });
    assert.throws(function() { unseal(keys.sealPrivateKey, 'another.ip'); });
  });

  it('should notice changed or swapped files', async function() {
    var a = await bins.create(text('a'), null);
    var b = await bins.create(text('b'), null);
    var fileA = files.file(bins.vault.fileName(a.key), 'bin');
    var fileB = files.file(bins.vault.fileName(b.key), 'bin');
    fs.copyFileSync(fileB, fileA);
    await assert.rejects(bins.read(a.key));
    var raw = fs.readFileSync(fileB);
    raw[raw.length - 1] ^= 1;
    fs.writeFileSync(fileB, raw);
    await assert.rejects(bins.read(b.key));
  });

  it('should count each visitor once, without losing any', async function() {
    var meta = await bins.create(text('x'), ann);
    var visits = [bins.read(meta.key, ann, 'owner')];
    for (var i = 0; i < 40; i++) visits.push(bins.read(meta.key, null, 'visitor ' + (i % 20)));
    await Promise.all(visits);
    assert.equal((await bins.read(meta.key)).meta.views, 20);
  });

  it('should purge expired bins and nothing else', async function() {
    var meta = await bins.create(text('x'), ann, { ip: { ip: '1.1.1.1' }, who: {} });
    assert.equal((await bins.purge(Date.now() + 29 * DAY)).bins, 0);
    assert.equal(await read(meta.key), 'x');
    fs.writeFileSync(path.join(dir, 'unrelated'), 'keep');
    assert.equal((await bins.purge(Date.now() + 31 * DAY)).bins, 1);
    assert.deepEqual(fs.readdirSync(dir), ['unrelated']);
    assert.equal(files.owners.size, 0);
  });

  it('should delete nothing when the key was changed', async function() {
    var meta = await bins.create(text('x'), null);
    var result = await open(Vault.generateKeys()).purge(Date.now() + 90 * DAY);
    assert.deepEqual([result.bins, result.unreadable], [0, 1]);
    open();
    assert.equal(await read(meta.key), 'x');
  });

  it('should encrypt old plain bins when they are opened', async function() {
    fs.writeFileSync(path.join(dir, crypto.createHash('md5').update('oldkey').digest('hex')), 'plain old text');
    await Promise.allSettled([bins.read('oldkey'), bins.read('oldkey')]);
    assert.equal(await read('oldkey'), 'plain old text');
    assert.ok(!everything().includes('plain old text'));
  });

  it('should list and delete bins for their owner only', async function() {
    var a = await bins.create(text('a'), ann);
    await bins.create(text('b'), bob);
    var guest = await bins.create(text('c'), null);
    var keysOf = async function(user) {
      return (await bins.listByOwner(user.id)).map(function(meta) { return meta.key; });
    };
    open(); // also after a restart
    assert.deepEqual(await keysOf(ann), [a.key]);
    assert.deepEqual(await keysOf(eve), []);
    for (var key of [a.key, guest.key]) await assert.rejects(bins.removeOwned(key, bob), refused(404));
    await assert.rejects(bins.removeOwned(guest.key, null), refused(404));
    await bins.removeOwned(a.key, ann);
    await assert.rejects(bins.read(a.key), refused(404));
  });

  it('should keep comments, and let only the right people delete them', async function() {
    var meta = await bins.create(text('x'), ann);
    var first = (await bins.addComment(meta.key, bob, ' hi\r\nthere ')).comments[0];
    assert.equal(first.text, 'hi\nthere');
    await bins.addComment(meta.key, bob, 'two');
    assert.equal((await bins.removeComment(meta.key, eve, first.id)).comments.length, 2);
    var left = (await bins.removeComment(meta.key, bob, first.id)).comments;
    assert.equal((await bins.removeComment(meta.key, ann, left[0].id)).meta.comments, 0);
    await assert.rejects(bins.addComment(meta.key, bob, 'x'.repeat(1001)), refused(400));
    await assert.rejects(bins.addComment(meta.key, bob, '  '), refused(400));
  });

  it('should refuse everything premium without a license', async function() {
    var wanted = [{ name: 'n' }, { url: 'my-link' }, { access: 'private' }, { burn: true },
      { files: [{ name: 'a.js', data: 'x' }] }, { files: [{ name: '', data: 'x' }, { name: '', data: 'y' }] }];
    for (var options of wanted) {
      for (var user of [null, ann]) {
        await assert.rejects(bins.create(Object.assign(text('x'), options), user), refused(403));
      }
    }
    var meta = await bins.create(text('x'), ann);
    await assert.rejects(bins.update(meta.key, ann, Object.assign(text('y'), { base: meta.updatedAt })), refused(403));
    await assert.rejects(bins.update(meta.key, bob, { name: 'x' }), refused(404));
    await assert.rejects(bins.invite(meta.key, ann, 'bob'), refused(403));
  });

  it('should refuse to start without keys', function() {
    assert.throws(function() { Vault.fromEnv({}); }, /npm run keys/);
  });

  (process.env.TEST_DB_HOST ? describe : describe.skip)('with a license', function() {

    before(async function() {
      var env = process.env;
      database = new MariaStore({
        host: env.TEST_DB_HOST, port: Number(env.TEST_DB_PORT), user: env.TEST_DB_USER,
        password: env.TEST_DB_PASSWORD, database: env.TEST_DB_DATABASE, ipRetention: 30 * DAY
      });
      await database.prepare();
    });

    after(async function() {
      await database.pool.end();
      database = null;
    });

    beforeEach(async function() {
      await database.query('DELETE FROM bins');
      await database.query('DELETE FROM owners');
      await set(ann, 'active');
    });

    var rows = function() { return database.query('SELECT * FROM bins'); };

    it('should keep bins for good, encrypted in the database', async function() {
      var meta = await bins.create({
        files: [{ name: 'a.js', data: 'the-content' }, { name: '', data: 'two' }], name: 'My Name', url: 'my-link'
      }, ann, { ip: { ip: '203.0.113.9' }, who: { userAgent: 'Firefox' } });
      assert.equal(meta.expiresAt, null);
      assert.equal(fs.readdirSync(dir).length, 0);
      var raw = JSON.stringify((await rows()).map(function(row) {
        return Object.values(row).map(function(v) { return Buffer.isBuffer(v) ? v.toString('latin1') : v; });
      }));
      ['the-content', 'My Name', 'my-link', 'a.js', '203.0.113.9', 'Firefox'].forEach(function(value) {
        assert.ok(!raw.includes(value), value);
      });
      assert.equal((await bins.read('my-link')).files[1].data, 'two');
      await bins.purge(Date.now() + 31 * DAY);
      var row = (await rows())[0];
      assert.ok(row && row.ip === null && row.who);
    });

    it('should refuse links that are taken, reserved, or strange', async function() {
      await bins.create(Object.assign(text('x'), { url: 'mine' }), ann);
      var other = await bins.create(text('x'), ann);
      for (var url of ['mine', 'login', 'privacy']) {
        await assert.rejects(bins.create(Object.assign(text('x'), { url: url }), ann), refused(409));
        await assert.rejects(bins.update(other.key, ann, { url: url }), refused(409));
      }
      for (url of ['ab', 'A-B-C', 'a.b.c', 'a/b', '-abc', 'x'.repeat(51), '__proto__']) {
        await assert.rejects(bins.create(Object.assign(text('x'), { url: url }), ann), refused(400));
      }
      var made = await Promise.allSettled([1, 2, 3].map(function() {
        return bins.create(Object.assign(text('x'), { url: 'race' }), ann);
      }));
      assert.equal(made.filter(function(m) { return m.status === 'fulfilled'; }).length, 1);
    });

    it('should edit in place, and refuse an outdated edit', async function() {
      var meta = await bins.create(text('one'), ann);
      var edited = await bins.update(meta.key, ann, Object.assign(text('two'), { base: meta.updatedAt }));
      assert.equal(await read(meta.key), 'two');
      await assert.rejects(bins.update(meta.key, ann, Object.assign(text('three'), { base: meta.updatedAt })), refused(409));
      await assert.rejects(bins.update(meta.key, bob, Object.assign(text('x'), { base: edited.updatedAt })), refused(404));
      var moved = await bins.update(meta.key, ann, { url: 'new-link' });
      assert.deepEqual(moved.keyHistory.map(function(k) { return k.key; }), [meta.key, 'new-link']);
      assert.equal(moved.updatedAt, edited.updatedAt);
      await assert.rejects(bins.read(meta.key), refused(404));
      assert.equal(await read('new-link'), 'two');
    });

    it('should show private bins only to the owner and invited people', async function() {
      var meta = await bins.create(Object.assign(text('x'), { access: 'private' }), ann);
      for (var user of [null, bob, eve]) {
        await assert.rejects(bins.read(meta.key, user), refused(404));
        await assert.rejects(bins.listComments(meta.key, user), refused(404));
        await assert.rejects(bins.addComment(meta.key, user || {}, 'x'), refused(404));
      }
      await bins.invite(meta.key, ann, '@bob');
      await bins.invite(meta.key, ann, 'Eve@x.co');
      var invites = (await bins.invite(meta.key, ann, 'nobody@x.co')).invites;
      assert.deepEqual(invites.map(function(i) { return i.label; }), ['@bob', 'eve@x.co', 'nobody@x.co']);
      await assert.rejects(bins.invite(meta.key, ann, 'nobody'), refused(404));
      await assert.rejects(bins.read(meta.key, null), refused(404));
      assert.equal(await read(meta.key, bob), 'x');
      await assert.rejects(bins.invite(meta.key, bob, 'eve'));
      await bins.uninvite(meta.key, ann, invites[0].id);
      await assert.rejects(bins.read(meta.key, bob), refused(404));
    });

    it('should give a bin that burns to one reader only', async function() {
      var meta = await bins.create(Object.assign(text('secret'), { burn: true }), ann);
      assert.equal((await bins.read(meta.key, bob)).files, null);
      assert.equal(await read(meta.key, ann), 'secret');
      await assert.rejects(bins.reveal(meta.key, ann), refused(404));
      var got = await Promise.allSettled([1, 2, 3, 4].map(function() { return bins.reveal(meta.key, null); }));
      assert.equal(got.filter(function(g) { return g.status === 'fulfilled'; }).length, 1);
      assert.equal((await rows()).length, 0);
      var normal = await bins.create(text('x'), ann);
      await assert.rejects(bins.reveal(normal.key, null), refused(404));
    });

    it('should move free bins when someone gets a license', async function() {
      await set(ann, null);
      var one = await bins.create(text('one'), ann, { ip: { ip: '1.2.3.4' }, who: {} });
      var two = await bins.create(text('two'), ann);
      await bins.addComment(one.key, bob, 'hi');
      await set(ann, 'active');
      await bins.update(two.key, ann, { name: 'Two' }); // before the next check
      await bins.sync();
      assert.equal(fs.readdirSync(dir).length, 0);
      assert.deepEqual((await bins.listByOwner('ann')).map(function(m) { return m.expiresAt; }), [null, null]);
      assert.equal((await bins.listComments(one.key)).comments[0].text, 'hi');
      var name = bins.vault.fileName(one.key);
      var record = Vault.unseal(crypto.createPrivateKey(keys.sealPrivateKey), one.sealedAs + '.ip', await database.getPart(name, 'ip'));
      assert.equal(JSON.parse(record).ip, '1.2.3.4');
    });

    var prepare = async function() {
      await bins.create(Object.assign(text('x'), { url: 'open', name: 'Name' }), ann);
      await bins.create(Object.assign(text('y'), { url: 'closed', access: 'private' }), ann);
      await bins.invite('closed', ann, 'bob');
      await bins.sync();
    };
    var isUntouched = async function() {
      assert.equal((await bins.read('open')).meta.name, 'Name');
      assert.equal((await bins.read('closed', bob)).meta.expiresAt, null);
      assert.equal(notices.length, 0);
    };

    it('should change nothing while suspended, or while acro-api is down', async function() {
      await prepare();
      await set(ann, 'suspended');
      await bins.sync(Date.now() + 6 * DAY);
      await isUntouched();
      await assert.rejects(bins.update('open', ann, { name: 'Other' }), refused(403));
      await assert.rejects(bins.invite('closed', ann, 'eve'), refused(403));
      assert.ok((await bins.create(text('x'), ann)).expiresAt);
      await set(ann, null);
      apiDown = true;
      await assert.rejects(bins.sync(Date.now() + 90 * DAY));
      await isUntouched();
    });

    it('should take premium away once a suspended license is lost', async function() {
      await prepare();
      await set(ann, 'suspended');
      await bins.sync();
      await set(ann, null);
      await bins.sync();
      await assert.rejects(bins.read('open'), refused(404));
      await assert.rejects(bins.read('closed', ann), refused(404));
      var list = await bins.listByOwner('ann');
      assert.equal(list.length, 2);
      for (var meta of list) {
        assert.equal(meta.name, null);
        assert.ok(Math.abs(meta.expiresAt - Date.now() - 30 * DAY) < 60000);
        if (meta.access === 'public') {
          assert.equal(await read(meta.key), 'x');
        } else {
          assert.ok(meta.locked);
          await assert.rejects(bins.read(meta.key, bob), refused(404));
          assert.equal(await read(meta.key, ann), 'y');
          assert.equal((await bins.update(meta.key, ann, { access: 'public' })).locked, false);
        }
      }
      assert.equal(notices.length, 1);
      assert.equal(notices[0][1], 2);
      await bins.sync(Date.now() + 1000);
      assert.equal(notices.length, 1);
      // and everything is kept again with a new license
      await set(ann, 'active');
      await bins.sync();
      assert.ok((await bins.listByOwner('ann')).every(function(m) { return m.expiresAt === null && !m.locked; }));
    });

    it('should wait 7 days when a license is gone at once', async function() {
      await prepare();
      await set(ann, null);
      await bins.sync();
      await bins.sync(Date.now() + 6 * DAY);
      await isUntouched();
      await set(ann, 'active'); // linked Discord again
      await bins.sync(Date.now() + 6 * DAY);
      await set(ann, null);
      await bins.sync(Date.now() + 8 * DAY);
      await bins.sync(Date.now() + 14 * DAY);
      await isUntouched();
      await bins.sync(Date.now() + 16 * DAY);
      assert.equal(notices.length, 1);
      await bins.purge(Date.now() + 47 * DAY);
      assert.equal((await rows()).length, 0);
    });

    it('should notice rows that were tampered with', async function() {
      var a = await bins.create(text('a'), ann);
      var b = await bins.create(Object.assign(text('b'), { access: 'private' }), ann);
      var nameA = bins.vault.fileName(a.key);
      var nameB = bins.vault.fileName(b.key);
      await database.query('UPDATE bins SET name = ? WHERE name = ?', ['0'.repeat(64), nameA]);
      await database.query('UPDATE bins SET name = ? WHERE name = ?', [nameA, nameB]);
      await assert.rejects(bins.read(a.key, ann), /wrong name/);
    });

  });

});
