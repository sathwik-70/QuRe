// Native Web Crypto AES-256-GCM end-to-end encryption for QuRe records.
// Format: [5-byte magic "QURE1"] [12-byte random IV] [ciphertext + 16-byte GCM tag]
// The patient's Vault Key lives strictly in browser storage and inside physical
// QR handshakes — it is never transmitted to or stored in Supabase.

const MAGIC = new Uint8Array([0x51, 0x55, 0x52, 0x45, 0x31]); // "QURE1"
const IV_LENGTH = 12;
const HEADER_LENGTH = MAGIC.length + IV_LENGTH;
const KEY_STORAGE_PREFIX = 'qure_vault_key_v1_';

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(b64: string): Uint8Array {
  const clean = b64.trim().replace(/-/g, '+').replace(/_/g, '/');
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function isWebCryptoAvailable(): boolean {
  return typeof crypto !== 'undefined' && Boolean(crypto.subtle);
}

export async function generateVaultKey(): Promise<string> {
  const raw = new Uint8Array(32); // 256 bits
  crypto.getRandomValues(raw);
  return toBase64Url(raw);
}

export function isValidVaultKey(b64: string): boolean {
  try {
    return fromBase64Url(b64).length === 32;
  } catch {
    return false;
  }
}

async function importAesKey(keyB64: string, usages: KeyUsage[]): Promise<CryptoKey> {
  const raw = fromBase64Url(keyB64);
  if (raw.length !== 32) {
    throw new Error('Invalid vault key length. Expected a 256-bit key.');
  }
  const buffer = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  return crypto.subtle.importKey('raw', buffer, { name: 'AES-GCM' }, false, usages);
}

export function getStoredVaultKey(userId: string): string | null {
  try {
    const val = localStorage.getItem(`${KEY_STORAGE_PREFIX}${userId}`);
    if (val && isValidVaultKey(val)) return val;
    return null;
  } catch {
    return null;
  }
}

export function saveVaultKey(userId: string, keyB64: string): void {
  if (!isValidVaultKey(keyB64)) {
    throw new Error('Invalid recovery key. Please paste a valid 256-bit QuRe Vault Key.');
  }
  localStorage.setItem(`${KEY_STORAGE_PREFIX}${userId}`, keyB64.trim());
}

export function clearVaultKey(userId: string): void {
  localStorage.removeItem(`${KEY_STORAGE_PREFIX}${userId}`);
}

export async function getOrCreateVaultKey(userId: string): Promise<string> {
  const existing = getStoredVaultKey(userId);
  if (existing) return existing;
  const fresh = await generateVaultKey();
  saveVaultKey(userId, fresh);
  return fresh;
}

export function isQuReEncrypted(bytes: Uint8Array): boolean {
  if (bytes.length < HEADER_LENGTH + 16) return false;
  for (let i = 0; i < MAGIC.length; i++) {
    if (bytes[i] !== MAGIC[i]) return false;
  }
  return true;
}

export async function encryptBytes(plaintext: Uint8Array, keyB64: string): Promise<Uint8Array> {
  const key = await importAesKey(keyB64, ['encrypt']);
  const iv = new Uint8Array(IV_LENGTH);
  crypto.getRandomValues(iv);
  const plainBuf = plaintext.buffer.slice(plaintext.byteOffset, plaintext.byteOffset + plaintext.byteLength) as ArrayBuffer;
  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBuf);
  const cipherBytes = new Uint8Array(cipherBuf);

  const output = new Uint8Array(HEADER_LENGTH + cipherBytes.length);
  output.set(MAGIC, 0);
  output.set(iv, MAGIC.length);
  output.set(cipherBytes, HEADER_LENGTH);
  return output;
}

export async function decryptBytes(payload: Uint8Array, keyB64: string): Promise<Uint8Array> {
  if (!isQuReEncrypted(payload)) {
    throw new Error('File is not in QuRe encrypted format.');
  }
  const key = await importAesKey(keyB64, ['decrypt']);
  const iv = payload.subarray(MAGIC.length, HEADER_LENGTH);
  const ivCopy = iv.slice();
  const cipher = payload.subarray(HEADER_LENGTH);
  const cipherBuf = cipher.buffer.slice(cipher.byteOffset, cipher.byteOffset + cipher.byteLength) as ArrayBuffer;
  try {
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ivCopy }, key, cipherBuf);
    return new Uint8Array(plainBuf);
  } catch {
    throw new Error('Decryption failed. The Vault Key does not match this encrypted record.');
  }
}

export async function encryptFileForVault(pdfFile: File, keyB64: string): Promise<File> {
  const raw = new Uint8Array(await pdfFile.arrayBuffer());
  const encrypted = await encryptBytes(raw, keyB64);
  const encName = pdfFile.name.endsWith('.enc') ? pdfFile.name : `${pdfFile.name}.enc`;
  const encBuf = encrypted.buffer.slice(encrypted.byteOffset, encrypted.byteOffset + encrypted.byteLength) as ArrayBuffer;
  return new File([encBuf], encName, { type: 'application/octet-stream' });
}

export async function decryptBlobIfNeeded(
  blob: Blob,
  keyB64: string | null | undefined,
  outputMimeType = 'application/pdf'
): Promise<{ blob: Blob; wasEncrypted: boolean }> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (!isQuReEncrypted(bytes)) {
    return {
      blob: new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
        type: outputMimeType,
      }),
      wasEncrypted: false,
    };
  }
  if (!keyB64) {
    throw new Error('This record is end-to-end encrypted. Scan the patient QR code (or restore your Vault Key) to decrypt it.');
  }
  const plain = await decryptBytes(bytes, keyB64);
  const plainBuf = plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength) as ArrayBuffer;
  return {
    blob: new Blob([plainBuf], { type: outputMimeType }),
    wasEncrypted: true,
  };
}
