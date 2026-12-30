import { describe, expect, it } from 'vitest';
import type { SyncApiError, SyncStorage } from '@claudescope/shared';
import { ApiError } from '../src/api/client.js';
import { describeFailure, storageLabel } from '../src/pages/settings/sync/text.js';

const failure = (body: SyncApiError | string, status = 409) =>
  describeFailure(new ApiError(status, 'Error', typeof body === 'string' ? body : JSON.stringify(body)));

describe('describeFailure', () => {
  it('keeps the message of each field', () => {
    const fields = { bucket: 'must be shorter', caFile: 'is not readable' };
    expect(failure({ error: 'invalid-storage', fields }, 400)).toMatchObject({ code: 'invalid-storage', fields });
  });

  it('names what a storage still needs', () => {
    const { text } = failure({ error: 'not-configured', missing: ['caFile', 'passphrase'] });
    expect(text).toContain('certificate file');
    expect(text).toContain('passphrase');
  });

  it('tells a refused certificate from an answer of the provider', () => {
    const at = '2026-12-05T10:00:00.000Z';
    const certificate = failure({ error: 's3', syncError: { code: 'certificate', message: 'm', at } }, 502);
    expect(certificate.text).toMatch(/certificate/i);
    const denied = failure({ error: 's3', syncError: { code: 's3', message: 'm', at, s3Code: 'AccessDenied', httpStatus: 403 } }, 502);
    expect(denied.text).toContain('AccessDenied, HTTP 403');
  });

  it('falls back to the HTTP status for an answer that it does not know', () => {
    for (const body of ['<html>', 'null', '{"error":"toString"}', '{}']) {
      expect(failure(body, 500)).toEqual({ text: expect.stringContaining('500') });
    }
  });
});

describe('storageLabel', () => {
  const storage = (id: string, name: string) =>
    ({ id, name, bucket: `bucket-${id}`, endpoint: `https://${id}.example.com` }) as SyncStorage;

  it('adds the bucket and the endpoint only when two storages share a name', () => {
    const all = [storage('a', 'NAS'), storage('b', 'NAS'), storage('c', 'R2')];
    expect(all.map((s) => storageLabel(s, all))).toEqual([
      'NAS (bucket-a, https://a.example.com)',
      'NAS (bucket-b, https://b.example.com)',
      'R2',
    ]);
  });
});
