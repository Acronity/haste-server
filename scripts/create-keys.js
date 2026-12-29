// Creates the encryption keys of this server: npm run keys

const fs = require('fs');

const Vault = require('../lib/vault');

const ENV_FILE = '.env';
const PRIVATE_FILE = 'acrobin-private-key.pem';

const env = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';

if (/^\s*ACROBIN_(DATA_KEY|SEAL_PUBLIC_KEY)\s*=\s*\S/m.test(env) || fs.existsSync(PRIVATE_FILE)) {
  console.error('There are keys already. New ones would make every existing bin unreadable.');
  process.exit(1);
}

const keys = Vault.generateKeys();
fs.writeFileSync(PRIVATE_FILE, keys.sealPrivateKey, { flag: 'wx', mode: 0o600 });
fs.appendFileSync(
  ENV_FILE,
  (env && !env.endsWith('\n') ? '\n' : '') +
  'ACROBIN_DATA_KEY=' + keys.dataKey + '\n' +
  'ACROBIN_SEAL_PUBLIC_KEY=' + keys.sealPublicKey + '\n',
  { mode: 0o600 }
);

console.log('Added the server keys to ' + ENV_FILE + '. Back them up: without them, bins are lost.');
console.log('Created ' + PRIVATE_FILE + ', which opens IP and device records.');
console.log('Move it OFF this server to a safe place. The server does not need it.');
