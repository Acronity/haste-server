const crypto = require('crypto');

// Everything AcroBin writes to disk goes through here.
//
// - encrypt/decrypt: data the app itself has to read. AES-256-GCM with a key
//   from the environment, so a copy of the data folder alone is useless.
// - seal/unseal: data only a person may read (IP, device). Sealed with a public
//   key (X25519); the server has no way to open it again.

const VERSION = 1;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const SPKI_LENGTH = 44; // an X25519 public key in DER form

const aesEncrypt = (key, context, data) => {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
};

const aesDecrypt = (key, context, data) => {
  const iv = data.subarray(0, IV_LENGTH);
  const tag = data.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LENGTH });
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data.subarray(IV_LENGTH + TAG_LENGTH)), decipher.final()]);
};

const derive = (secret, salt, info) =>
  Buffer.from(crypto.hkdfSync('sha256', secret, salt, info, 32));

const withVersion = (data) => Buffer.concat([Buffer.from([VERSION]), data]);

const withoutVersion = (data) => {
  if (data[0] !== VERSION) throw new Error('Unknown encryption version');
  return data.subarray(1);
};

const sealKey = (privateKey, publicKey, ephemeral, recipient) => derive(
  crypto.diffieHellman({ privateKey, publicKey }),
  Buffer.concat([ephemeral, recipient]),
  'acrobin seal'
);

const toDer = (publicKey) => publicKey.export({ type: 'spki', format: 'der' });

class Vault {

  constructor({ dataKey, sealPublicKey }) {
    const master = Buffer.from(dataKey || '', 'base64');
    if (master.length !== 32 || !sealPublicKey) {
      throw new Error(
        'ACROBIN_DATA_KEY or ACROBIN_SEAL_PUBLIC_KEY is missing or invalid. ' +
        'Run "npm run keys" once to create them.'
      );
    }
    this.contentKey = derive(master, '', 'acrobin content');
    this.nameKey = derive(master, '', 'acrobin file names');
    this.publicKey = crypto.createPublicKey({
      key: Buffer.from(sealPublicKey, 'base64'), type: 'spki', format: 'der'
    });
    if (this.publicKey.asymmetricKeyType !== 'x25519') {
      throw new Error('ACROBIN_SEAL_PUBLIC_KEY must be an X25519 key');
    }
  }

  static fromEnv(env = process.env) {
    return new Vault({
      dataKey: env.ACROBIN_DATA_KEY,
      sealPublicKey: env.ACROBIN_SEAL_PUBLIC_KEY
    });
  }

  // File names must not reveal the links of the bins
  fileName(key) {
    return crypto.createHmac('sha256', this.nameKey).update(key).digest('hex');
  }

  // The context ties the data to its file: swapping files makes decryption fail
  encrypt(context, data) {
    return withVersion(aesEncrypt(this.contentKey, context, data));
  }

  decrypt(context, data) {
    return aesDecrypt(this.contentKey, context, withoutVersion(data));
  }

  seal(context, data) {
    const pair = crypto.generateKeyPairSync('x25519');
    const ephemeral = toDer(pair.publicKey);
    const key = sealKey(pair.privateKey, this.publicKey, ephemeral, toDer(this.publicKey));
    return withVersion(Buffer.concat([ephemeral, aesEncrypt(key, context, data)]));
  }

  static unseal(privateKey, context, sealed) {
    const data = withoutVersion(sealed);
    const ephemeral = data.subarray(0, SPKI_LENGTH);
    const recipient = toDer(crypto.createPublicKey(privateKey));
    const sender = crypto.createPublicKey({ key: ephemeral, type: 'spki', format: 'der' });
    return aesDecrypt(
      sealKey(privateKey, sender, ephemeral, recipient), context, data.subarray(SPKI_LENGTH)
    );
  }

  // The private key is returned once and never kept by the server
  static generateKeys() {
    const pair = crypto.generateKeyPairSync('x25519');
    return {
      dataKey: crypto.randomBytes(32).toString('base64'),
      sealPublicKey: toDer(pair.publicKey).toString('base64'),
      sealPrivateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' })
    };
  }

}

module.exports = Vault;
