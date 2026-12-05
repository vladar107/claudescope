/**
 * Sync encryption envelope: authentication must fail on every kind of
 * tampering the storage provider could attempt.
 */

import { createCipheriv, randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  EnvelopeAuthError,
  InvalidKdfParamsError,
  WeakKdfParamsError,
  deriveKeys,
  open,
  seal,
  type EnvelopeAad,
  type KdfParams,
  type SyncKeys,
} from '../src/sync/envelope.js';

/** The legal floor, to keep the suite fast. */
const FAST_KDF: KdfParams = { kdf: 'scrypt', N: 2 ** 15, r: 8, p: 1, salt: randomBytes(16).toString('base64') };
const AAD: EnvelopeAad = {
  objectKey: 'v1/machines/00000000-0000-4000-8000-000000000000/seg/aa',
  machineId: '00000000-0000-4000-8000-000000000000',
  segmentIndex: 0,
};
/** `seal('golden')` under key 0x01…, nonce 0x02…, AAD of `v1/machines/m/manifest` (see the golden test). */
const GOLDEN_HEX = '4353594e0102020202020202020202020260b9a52d2f3991fda09106f77dc5cd58a8d08254498e';
const PLAINTEXT = Buffer.from('{"type":"user","message":"hello"}\n');

let keys: SyncKeys;
beforeAll(async () => {
  keys = await deriveKeys('correct horse battery staple', FAST_KDF);
});

describe('envelope', () => {
  it('round-trips, and derives distinct encryption and key-check keys', () => {
    expect(open(keys.encKey, seal(keys.encKey, PLAINTEXT, AAD), AAD)).toEqual(PLAINTEXT);
    expect(keys.encKey.equals(keys.checkKey)).toBe(false);
  });

  it('two seals of the same plaintext differ', () => {
    expect(seal(keys.encKey, PLAINTEXT, AAD).equals(seal(keys.encKey, PLAINTEXT, AAD))).toBe(false);
  });

  it('flipping any single byte (header, nonce, ciphertext, tag) fails authentication', () => {
    const sealed = seal(keys.encKey, PLAINTEXT, AAD);
    for (const i of [0, 4, 5, 10, 17, 20, sealed.length - 1]) {
      const tampered = Buffer.from(sealed);
      tampered[i]! ^= 0x01;
      expect(() => open(keys.encKey, tampered, AAD), `byte ${i}`).toThrow(EnvelopeAuthError);
    }
    expect(() => open(keys.encKey, sealed.subarray(0, 20), AAD)).toThrow(EnvelopeAuthError);
  });

  it('an object moved to another segment index, key or machine fails', () => {
    const sealed = seal(keys.encKey, PLAINTEXT, AAD);
    const swaps: EnvelopeAad[] = [
      { ...AAD, segmentIndex: 1 },
      { ...AAD, segmentIndex: -1 },
      { ...AAD, objectKey: `${AAD.objectKey}b` },
      { ...AAD, machineId: '11111111-1111-4111-8111-111111111111' },
    ];
    for (const aad of swaps) expect(() => open(keys.encKey, sealed, aad)).toThrow(EnvelopeAuthError);
  });

  it('the AAD is canonical: field order in the caller object does not matter', () => {
    const reordered = { segmentIndex: 0, machineId: AAD.machineId, objectKey: AAD.objectKey };
    expect(open(keys.encKey, seal(keys.encKey, PLAINTEXT, AAD), reordered)).toEqual(PLAINTEXT);
  });

  it('a wrong passphrase (or the key-check key) does not open the data', async () => {
    const sealed = seal(keys.encKey, PLAINTEXT, AAD);
    const other = await deriveKeys('correct horse battery stapler', FAST_KDF);
    expect(() => open(other.encKey, sealed, AAD)).toThrow(EnvelopeAuthError);
    expect(() => open(keys.checkKey, sealed, AAD)).toThrow(EnvelopeAuthError);
  });

  it('the passphrase is NFC-normalised: composed and decomposed forms derive the same keys', async () => {
    const composed = await deriveKeys('pässwörd', FAST_KDF);
    const decomposed = await deriveKeys('pa\u0308sswo\u0308rd', FAST_KDF);
    expect(decomposed.encKey.equals(composed.encKey)).toBe(true);
  });

  it('refuses weak or unusable scrypt parameters before deriving', async () => {
    for (const weak of [{ N: 2 ** 14 }, { r: 7 }]) {
      await expect(deriveKeys('pw', { ...FAST_KDF, ...weak })).rejects.toBeInstanceOf(WeakKdfParamsError);
    }
    // N=2^19 with r=8 needs 512 MiB, past the 256 MiB ceiling; p=5 is past the p ceiling.
    const badParams = [{ p: 0 }, { p: 5 }, { N: 2 ** 15 + 1 }, { N: 2 ** 19 }, { salt: 'c2hvcnQ=' }, { kdf: 'argon2' }];
    for (const bad of badParams) {
      await expect(deriveKeys('pw', { ...FAST_KDF, ...bad } as KdfParams)).rejects.toBeInstanceOf(
        InvalidKdfParamsError,
      );
    }
  });

  it('matches the golden envelope layout and AAD encoding byte for byte', () => {
    // The format spelled out independently of the module: magic "CSYN", version 1, 12-byte nonce,
    // AES-256-GCM ciphertext, 16-byte tag; AAD = header || JSON ["claudescope-sync", 1, key, machine, index].
    const key = Buffer.alloc(32, 0x01);
    const nonce = Buffer.alloc(12, 0x02);
    const aad: EnvelopeAad = { objectKey: 'v1/machines/m/manifest', machineId: 'm', segmentIndex: -1 };
    const header = Buffer.concat([Buffer.from('CSYN'), Buffer.from([1]), nonce]);
    const aadJson = JSON.stringify(['claudescope-sync', 1, aad.objectKey, aad.machineId, aad.segmentIndex]);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.concat([header, Buffer.from(aadJson)]));
    const golden = Buffer.concat([header, cipher.update('golden'), cipher.final(), cipher.getAuthTag()]);
    expect(golden.toString('hex')).toBe(GOLDEN_HEX);

    expect(open(key, golden, aad).toString()).toBe('golden');
    const sealed = seal(key, Buffer.from('golden'), aad);
    const sealedHeader = sealed.subarray(0, 17);
    const again = createCipheriv('aes-256-gcm', key, sealedHeader.subarray(5));
    again.setAAD(Buffer.concat([sealedHeader, Buffer.from(aadJson)]));
    const expected = Buffer.concat([sealedHeader, again.update('golden'), again.final(), again.getAuthTag()]);
    expect(sealed.equals(expected)).toBe(true);
  });
});
