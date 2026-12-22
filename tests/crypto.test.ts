import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  isWebCryptoAvailable,
  generateVaultKey,
  isValidVaultKey,
  getStoredVaultKey,
  saveVaultKey,
  clearVaultKey,
  getOrCreateVaultKey,
  isQuReEncrypted,
  encryptBytes,
  decryptBytes,
  encryptFileForVault,
  decryptBlobIfNeeded,
} from '../services/cryptoService.ts';

// Minimal in-memory localStorage shim for Node unit tests
function installMemoryStorage() {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => {
        store.clear();
      },
    },
  });
  return store;
}

describe('cryptoService — Vault Keys', () => {
  beforeEach(() => {
    installMemoryStorage();
  });

  it('detects Web Crypto availability', () => {
    assert.equal(isWebCryptoAvailable(), true);
  });

  it('generates valid unique 256-bit base64url vault keys', async () => {
    const k1 = await generateVaultKey();
    const k2 = await generateVaultKey();
    assert.equal(isValidVaultKey(k1), true);
    assert.equal(isValidVaultKey(k2), true);
    assert.notEqual(k1, k2);
    assert.match(k1, /^[A-Za-z0-9_-]{43}$/);
  });

  it('rejects invalid or wrong-length vault keys', () => {
    assert.equal(isValidVaultKey(''), false);
    assert.equal(isValidVaultKey('not-a-key!'), false);
    assert.equal(isValidVaultKey('AAAA'), false);
    // 31 zero bytes in base64url
    assert.equal(isValidVaultKey('A'.repeat(42)), false);
  });

  it('stores, reads, reuses, and clears vault keys per user', async () => {
    const userA = 'user-a';
    const userB = 'user-b';

    assert.equal(getStoredVaultKey(userA), null);
    const createdA = await getOrCreateVaultKey(userA);
    assert.equal(getStoredVaultKey(userA), createdA);
    assert.equal(await getOrCreateVaultKey(userA), createdA);
    assert.equal(getStoredVaultKey(userB), null);

    assert.throws(() => saveVaultKey(userA, 'invalid-key'), /Invalid recovery key/);
    clearVaultKey(userA);
    assert.equal(getStoredVaultKey(userA), null);
  });
});

describe('cryptoService — AES-256-GCM Encryption', () => {
  it('round-trips plaintext bytes and prefixes QURE1 magic header', async () => {
    const key = await generateVaultKey();
    const plaintext = new TextEncoder().encode('%PDF-1.4\nQuRe encrypted clinical record test\n%%EOF');

    const enc1 = await encryptBytes(plaintext, key);
    const enc2 = await encryptBytes(plaintext, key);

    assert.equal(isQuReEncrypted(enc1), true);
    assert.equal(isQuReEncrypted(plaintext), false);
    // "QURE1" magic bytes
    assert.deepEqual(Array.from(enc1.subarray(0, 5)), [0x51, 0x55, 0x52, 0x45, 0x31]);
    // Fresh random 12-byte IV per call produces distinct ciphertexts
    assert.notDeepEqual(enc1, enc2);
    assert.deepEqual(await decryptBytes(enc1, key), plaintext);
    assert.deepEqual(await decryptBytes(enc2, key), plaintext);
  });

  it('handles empty and large (512 KB) payloads', async () => {
    const key = await generateVaultKey();

    const empty = new Uint8Array(0);
    const encEmpty = await encryptBytes(empty, key);
    assert.equal(isQuReEncrypted(encEmpty), true);
    assert.deepEqual(await decryptBytes(encEmpty, key), empty);

    const large = new Uint8Array(512 * 1024);
    for (let i = 0; i < large.length; i++) large[i] = i % 251;
    const encLarge = await encryptBytes(large, key);
    assert.deepEqual(await decryptBytes(encLarge, key), large);
  });

  it('rejects wrong key, tampered ciphertext, and truncated payloads', async () => {
    const key = await generateVaultKey();
    const wrongKey = await generateVaultKey();
    const plaintext = new TextEncoder().encode('confidential lab report');
    const encrypted = await encryptBytes(plaintext, key);

    await assert.rejects(() => decryptBytes(encrypted, wrongKey), /Decryption failed/);

    const tampered = encrypted.slice();
    tampered[tampered.length - 1] ^= 0x01;
    await assert.rejects(() => decryptBytes(tampered, key), /Decryption failed/);

    const truncated = encrypted.subarray(0, 10);
    assert.equal(isQuReEncrypted(truncated), false);
    await assert.rejects(() => decryptBytes(truncated, key), /not in QuRe encrypted format/);
  });

  it('encrypts File objects and enforces safe MIME & key presence on decrypt', async () => {
    const key = await generateVaultKey();
    const original = new File(['%PDF-1.4\nlab'], 'cbc.pdf', { type: 'application/pdf' });

    const encryptedFile = await encryptFileForVault(original, key);
    assert.equal(encryptedFile.name, 'cbc.pdf.enc');
    assert.equal(encryptedFile.type, 'application/octet-stream');

    await assert.rejects(
      () => decryptBlobIfNeeded(encryptedFile, null, 'application/pdf'),
      /end-to-end encrypted/
    );

    const result = await decryptBlobIfNeeded(encryptedFile, key, 'application/pdf');
    assert.equal(result.wasEncrypted, true);
    assert.equal(result.blob.type, 'application/pdf');
    assert.equal(await result.blob.text(), '%PDF-1.4\nlab');

    // Plaintext passthrough preserves requested safe MIME
    const plainBlob = new Blob(['%PDF-1.4\ndemo'], { type: 'text/html' });
    const pass = await decryptBlobIfNeeded(plainBlob, null, 'application/octet-stream');
    assert.equal(pass.wasEncrypted, false);
    assert.equal(pass.blob.type, 'application/octet-stream');
  });
});
