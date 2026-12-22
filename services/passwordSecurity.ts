// Client-side k-anonymity leaked password check using HIBP Pwned Passwords Range API.
// Uses native Web Crypto SHA-1 strictly for range lookup:
//   - The plaintext password and full 40-char hash NEVER leave the browser.
//   - Only the first 5 uppercase hex chars are sent (with Add-Padding: true).
// Note: Password *storage* hashing (bcrypt) is handled server-side by Supabase Auth.

const HIBP_RANGE_API = 'https://api.pwnedpasswords.com/range/';

export interface BreachCheckResult {
  breached: boolean;
  count: number;
  skipped?: boolean;
}

export async function sha1Hex(input: string): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('Web Crypto API is unavailable.');
  }
  const bytes = new TextEncoder().encode(input);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes));
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i].toString(16).padStart(2, '0');
  }
  return hex.toUpperCase();
}

export function findSuffixCount(rangeText: string, suffix: string): number {
  const target = suffix.trim().toUpperCase();
  if (!target) return 0;
  const lines = rangeText.split(/\r?\n/);
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const candidate = line.slice(0, idx).trim().toUpperCase();
    if (candidate !== target) continue;
    const count = Number.parseInt(line.slice(idx + 1).trim(), 10);
    // HIBP Add-Padding injects fake suffixes with count 0 — ignore them.
    return Number.isFinite(count) && count > 0 ? count : 0;
  }
  return 0;
}

export async function checkLeakedPassword(
  password: string,
  fetchImpl: typeof fetch = fetch
): Promise<BreachCheckResult> {
  if (!password) return { breached: false, count: 0 };

  try {
    const fullHash = await sha1Hex(password);
    const prefix = fullHash.slice(0, 5);
    const suffix = fullHash.slice(5);

    const res = await fetchImpl(`${HIBP_RANGE_API}${prefix}`, {
      method: 'GET',
      headers: {
        'Add-Padding': 'true',
      },
      signal: AbortSignal.timeout(4_000),
    });

    if (!res.ok) {
      return { breached: false, count: 0, skipped: true };
    }

    const body = await res.text();
    const count = findSuffixCount(body, suffix);
    return { breached: count > 0, count };
  } catch {
    // Fail open on network/timeout errors so legitimate signups are never blocked by outages.
    return { breached: false, count: 0, skipped: true };
  }
}
