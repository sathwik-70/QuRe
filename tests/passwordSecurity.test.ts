import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sha1Hex, findSuffixCount, checkLeakedPassword } from '../services/passwordSecurity.ts';

describe('passwordSecurity — SHA-1 k-anonymity breach check', () => {
  it('computes uppercase SHA-1 matching standard test vector', async () => {
    const hash = await sha1Hex('password');
    assert.equal(hash, '5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8');
  });

  it('matches HIBP suffixes across CRLF lines and ignores :0 padding rows', () => {
    const range = [
      '0018A45C4D1DEF81644B54AB7F969B88D65:0',
      '1E4C9B93F3F0682250B6CF8331B7EE68FD8:9876543',
      'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF:12',
    ].join('\r\n');

    assert.equal(findSuffixCount(range, '1e4c9b93f3f0682250b6cf8331b7ee68fd8'), 9876543);
    // Padded fake entry with count 0 must not trigger a false positive
    assert.equal(findSuffixCount(range, '0018A45C4D1DEF81644B54AB7F969B88D65'), 0);
    assert.equal(findSuffixCount(range, 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), 0);
  });

  it('transmits only the 5-char hash prefix with Add-Padding and detects breached passwords', async () => {
    let seenUrl = '';
    let seenHeaders: HeadersInit | undefined;

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(input);
      seenHeaders = init?.headers;
      return new Response('1E4C9B93F3F0682250B6CF8331B7EE68FD8:12345\r\n', { status: 200 });
    }) as typeof fetch;

    const res = await checkLeakedPassword('password', mockFetch);
    assert.equal(seenUrl, 'https://api.pwnedpasswords.com/range/5BAA6');
    assert.equal(seenUrl.includes('1E4C9'), false);
    assert.equal(new URL(seenUrl).pathname.includes('password'), false);
    assert.deepEqual(seenHeaders, { 'Add-Padding': 'true' });
    assert.equal(res.breached, true);
    assert.equal(res.count, 12345);
    assert.equal(res.skipped, undefined);
  });

  it('fails open with skipped=true when HIBP returns HTTP error or rejects', async () => {
    const failStatus = (async () => new Response('down', { status: 503 })) as typeof fetch;
    const r1 = await checkLeakedPassword('StrongUnique!9921', failStatus);
    assert.deepEqual(r1, { breached: false, count: 0, skipped: true });

    const failNet = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    const r2 = await checkLeakedPassword('StrongUnique!9921', failNet);
    assert.deepEqual(r2, { breached: false, count: 0, skipped: true });
  });
});
