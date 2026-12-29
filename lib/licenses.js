const winston = require('winston');

const CACHE = 60 * 1000;
const MAX_CACHED = 10000;
const PER_REQUEST = 100;
const NOTHING = { status: 'none', until: null, features: [] };

// What someone may use depends on their AcroBin license, which acro-api knows
module.exports = class Licenses {

  constructor(accounts) {
    this.accounts = accounts;
    this.cache = new Map();
  }

  // From { "acrobin.edit": { status, until } } to what AcroBin works with
  static summarize(entitlements) {
    const names = Object.keys(entitlements || {});
    const active = names.filter((name) => entitlements[name].status === 'active');
    const best = entitlements && (entitlements[active[0]] || entitlements[names[0]]);
    return {
      status: active.length ? 'active' : names.length ? 'suspended' : 'none',
      until: best && best.until ? Date.parse(best.until) : null,
      features: active.map((name) => name.replace(/^acrobin\./, ''))
    };
  }

  // Throws when acro-api can't be reached: never treat that as "no license"
  async fetch(userIds) {
    const result = new Map();
    for (let i = 0; i < userIds.length; i += PER_REQUEST) {
      const ids = userIds.slice(i, i + PER_REQUEST);
      const data = await this.accounts.callApi('/licenses/entitlements', { userIds: ids });
      for (const id of ids) {
        const license = Licenses.summarize(data[id]);
        this.remember(id, license, CACHE);
        result.set(id, license);
      }
    }
    return result;
  }

  remember(id, license, time) {
    this.cache.delete(id);
    if (this.cache.size >= MAX_CACHED) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(id, { license, until: Date.now() + time });
  }

  // The license of one user, for deciding what they may do right now
  async of(user) {
    if (!user) return NOTHING;
    const cached = this.cache.get(user.id);
    if (cached && cached.until > Date.now()) return cached.license;
    try {
      return (await this.fetch([user.id])).get(user.id);
    } catch (err) {
      winston.warn('could not check a license', { error: err.message });
      const license = cached ? cached.license : NOTHING;
      this.remember(user.id, license, CACHE / 4);
      return license;
    }
  }

};
