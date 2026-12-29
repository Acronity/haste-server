// Shows everything recorded about a bin, for administrators:
//   npm run inspect -- <bin key> [private key file]
// Without the private key, the IP and device records stay sealed.

const crypto = require('crypto');
const fs = require('fs');

if (fs.existsSync('.env')) process.loadEnvFile('.env');

const Vault = require('../lib/vault');
const EncryptedDocumentStore = require('../lib/document_stores/encrypted');
const MariaDocumentStore = require('../lib/document_stores/mariadb');

const main = async () => {
  const [key, privateFile] = process.argv.slice(2);
  if (!key) throw new Error('Usage: npm run inspect -- <bin key> [private key file]');

  const config = JSON.parse(fs.readFileSync('config.js', 'utf8'));
  const env = process.env;
  const vault = Vault.fromEnv();
  const name = vault.fileName(key);
  let store = new EncryptedDocumentStore({ path: config.storage.path || './data' }, vault);
  let meta = await store.getMeta(name);
  if (!meta && env.DB_HOST) {
    store = new MariaDocumentStore({
      host: env.DB_HOST, port: Number(env.DB_PORT) || 3306, user: env.DB_USER,
      password: env.DB_PASSWORD, database: env.DB_DATABASE
    }, vault);
    meta = await store.getMeta(name);
  }
  if (!meta) throw new Error('Bin not found');

  const result = { meta };
  for (const type of ['who', 'ip']) {
    const sealed = await store.getPart(name, type);
    if (!sealed) result[type] = 'none';
    else if (!privateFile) result[type] = 'sealed';
    else {
      const privateKey = crypto.createPrivateKey(fs.readFileSync(privateFile));
      result[type] = JSON.parse(Vault.unseal(privateKey, (meta.sealedAs || name) + '.' + type, sealed));
    }
  }
  const dates = (field, value) =>
    typeof value === 'number' && value > 1e12 ? new Date(value).toISOString() : value;
  console.log(JSON.stringify(result, dates, 2));
};

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
}).finally(() => process.exit());
