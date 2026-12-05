/**
 * Sync encryption envelope.
 *
 * A passphrase derives a 32-byte master key with `scrypt`; HKDF-SHA256 splits
 * it into an encryption key (every synced object) and a key-check key (only
 * the bucket's `keycheck` object, so a known plaintext is never sealed under
 * the data key). Each object is AES-256-GCM with a fresh random 96-bit nonce
 * behind a versioned header. The associated data binds the envelope version,
 * object key, machine id, and segment index, so the storage provider can't
 * swap, move, or reorder objects without failing authentication. The bucket's
 * format version is deliberately not bound: a reader must still be able to
 * open a newer machine's manifest to learn that it needs a newer reader.
 */

import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  scrypt,
} from 'node:crypto';

/** `scrypt` parameters as stored in `bucket.json`. `salt` is base64. */
export interface KdfParams {
  kdf: 'scrypt';
  N: number;
  r: number;
  p: number;
  salt: string;
}

export interface SyncKeys {
  encKey: Buffer;
  checkKey: Buffer;
}

/**
 * Associated data bound into every sealed object (together with the envelope
 * header). `segmentIndex` is -1 for non-segment objects.
 */
export interface EnvelopeAad {
  objectKey: string;
  machineId: string;
  segmentIndex: number;
}

/** Floors a client enforces on any `bucket.json`, so a provider can't weaken the KDF. */
const MIN_KDF = { N: 2 ** 15, r: 8, p: 1 } as const;
/** Ceilings, so a hostile `bucket.json` can't make derivation exhaust memory or time. */
const MAX_KDF = { memoryBytes: 256 * 1024 * 1024, p: 4 } as const;
/** Parameters for a new bucket (OWASP's scrypt recommendation: 128 MiB, ~0.3 s). */
const DEFAULT_KDF = { N: 2 ** 17, r: 8, p: 1 } as const;

const MIN_SALT_BYTES = 16;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAGIC = Buffer.from('CSYN', 'ascii');
const ENVELOPE_VERSION = 1;
const HEADER_BYTES = MAGIC.length + 1 + NONCE_BYTES;
/** Bytes {@link seal} adds to a plaintext: header plus tag. */
export const ENVELOPE_OVERHEAD = HEADER_BYTES + TAG_BYTES;
const ENC_INFO = 'claudescope-sync v1 encryption key';
const CHECK_INFO = 'claudescope-sync v1 key-check key';

/** KDF parameters below {@link MIN_KDF}: refused, whoever wrote them. */
export class WeakKdfParamsError extends Error {
  constructor(detail: string) {
    super(`Refusing weak scrypt parameters: ${detail}`);
    this.name = 'WeakKdfParamsError';
  }
}

/** Malformed or out-of-range KDF parameters. */
export class InvalidKdfParamsError extends Error {
  constructor(detail: string) {
    super(`Invalid KDF parameters: ${detail}`);
    this.name = 'InvalidKdfParamsError';
  }
}

/** A sealed object failed to open: wrong key, tampered bytes, wrong associated data, or an unknown header. */
export class EnvelopeAuthError extends Error {
  constructor() {
    super('Encrypted object failed authentication (wrong key, tampered or misplaced object)');
    this.name = 'EnvelopeAuthError';
  }
}

/** Fresh parameters for a new bucket, with a random 128-bit salt. */
export function newKdfParams(): KdfParams {
  return { kdf: 'scrypt', ...DEFAULT_KDF, salt: randomBytes(MIN_SALT_BYTES).toString('base64') };
}

/**
 * Validate KDF parameters from an untrusted source and return them typed.
 * Below-floor values throw {@link WeakKdfParamsError}; anything else unusable
 * throws {@link InvalidKdfParamsError}.
 */
export function checkKdfParams(value: unknown): KdfParams {
  if (typeof value !== 'object' || value === null) throw new InvalidKdfParamsError('not an object');
  const { kdf, N, r, p, salt } = value as Record<string, unknown>;
  if (kdf !== 'scrypt') throw new InvalidKdfParamsError('unsupported kdf');
  for (const [name, v] of [['N', N], ['r', r], ['p', p]] as const) {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) {
      throw new InvalidKdfParamsError(`${name} must be a positive integer`);
    }
  }
  const n = N as number;
  const rr = r as number;
  const pp = p as number;
  if ((n & (n - 1)) !== 0) throw new InvalidKdfParamsError('N must be a power of two');
  if (n < MIN_KDF.N) throw new WeakKdfParamsError(`N=${n} is below ${MIN_KDF.N}`);
  if (rr < MIN_KDF.r) throw new WeakKdfParamsError(`r=${rr} is below ${MIN_KDF.r}`);
  if (pp < MIN_KDF.p) throw new WeakKdfParamsError(`p=${pp} is below ${MIN_KDF.p}`);
  if (scryptMemory(n, rr) > MAX_KDF.memoryBytes || pp > MAX_KDF.p) {
    throw new InvalidKdfParamsError(`128·N·r must not exceed ${MAX_KDF.memoryBytes} bytes, nor p ${MAX_KDF.p}`);
  }
  if (typeof salt !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(salt)) {
    throw new InvalidKdfParamsError('salt must be base64');
  }
  if (Buffer.from(salt, 'base64').length < MIN_SALT_BYTES) {
    throw new InvalidKdfParamsError(`salt must be at least ${MIN_SALT_BYTES} bytes`);
  }
  return { kdf: 'scrypt', N: n, r: rr, p: pp, salt };
}

function scryptMemory(N: number, r: number): number {
  return 128 * N * r;
}

/** Derive the sync keys from a passphrase. Throws on weak or invalid params before running scrypt. */
export async function deriveKeys(passphrase: string, params: KdfParams): Promise<SyncKeys> {
  const { N, r, p, salt } = checkKdfParams(params);
  const master = await new Promise<Buffer>((resolve, reject) => {
    // Node refuses when roughly 128·N·r exceeds maxmem (default 32 MiB); leave headroom.
    const maxmem = 2 * scryptMemory(N, r);
    const saltBytes = Buffer.from(salt, 'base64');
    // The same passphrase typed on macOS and Linux can arrive in different Unicode forms.
    scrypt(passphrase.normalize('NFC'), saltBytes, KEY_BYTES, { N, r, p, maxmem }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
  const expand = (info: string) => Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), info, KEY_BYTES));
  const keys = { encKey: expand(ENC_INFO), checkKey: expand(CHECK_INFO) };
  master.fill(0);
  return keys;
}

/** Canonical AAD bytes: a fixed-order JSON array, so field order in the caller's object is irrelevant. */
function aadBytes(aad: EnvelopeAad): Buffer {
  if (!Number.isSafeInteger(aad.segmentIndex) || aad.segmentIndex < -1) {
    throw new Error(`Invalid segment index ${aad.segmentIndex}`);
  }
  return Buffer.from(
    JSON.stringify(['claudescope-sync', ENVELOPE_VERSION, aad.objectKey, aad.machineId, aad.segmentIndex]),
    'utf8',
  );
}

function assertKeyLength(key: Uint8Array): void {
  if (key.length !== KEY_BYTES) throw new Error(`Encryption key must be ${KEY_BYTES} bytes`);
}

/** Encrypt `plaintext` as `magic | version | nonce | ciphertext | tag`, bound to `aad`. */
export function seal(key: Uint8Array, plaintext: Uint8Array, aad: EnvelopeAad): Buffer {
  assertKeyLength(key);
  const nonce = randomBytes(NONCE_BYTES);
  const header = Buffer.concat([MAGIC, Buffer.from([ENVELOPE_VERSION]), nonce]);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.concat([header, aadBytes(aad)]));
  return Buffer.concat([header, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

/** Decrypt an object sealed by {@link seal}. Any mismatch throws {@link EnvelopeAuthError}. */
export function open(key: Uint8Array, sealed: Uint8Array, aad: EnvelopeAad): Buffer {
  assertKeyLength(key);
  const buf = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  if (buf.length < HEADER_BYTES + TAG_BYTES) throw new EnvelopeAuthError();
  if (!buf.subarray(0, MAGIC.length).equals(MAGIC) || buf[MAGIC.length] !== ENVELOPE_VERSION) {
    throw new EnvelopeAuthError();
  }
  const header = buf.subarray(0, HEADER_BYTES);
  const nonce = buf.subarray(MAGIC.length + 1, HEADER_BYTES);
  const tag = buf.subarray(buf.length - TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.concat([header, aadBytes(aad)]));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(buf.subarray(HEADER_BYTES, buf.length - TAG_BYTES)), decipher.final()]);
  } catch {
    throw new EnvelopeAuthError();
  }
}
