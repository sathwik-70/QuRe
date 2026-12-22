# QuRe V4.0 — Sovereign Health Identity

**Live Preview:** [https://qure.netlify.app](https://qure.netlify.app)

QuRe is a patient-owned medical vault built with React, Supabase, Google Drive, Web Crypto (`AES-256-GCM`), and Google Gemini (server-side via Netlify Functions). Patients keep encrypted medical records in their personal Google Drive and grant verified hospitals time-limited, revocable access through a **single-use 60-second QR handshake**.

---

## What Changed in V4.0

- **End-to-End Encryption (`AES-256-GCM`):** Records are converted to standardized PDFs and encrypted client-side before leaving the browser (`services/cryptoService.ts`, `QURE1` binary envelope). The 256-bit Vault Key stays in the patient's browser and travels only through the physical QR scan (held strictly in hospital RAM).
- **Single-Use Expiring QR Tokens:** Static replayable QR codes are replaced by `public.qr_tokens` (SHA-256 hash stored server-side, 60-second TTL, atomically consumed once via `resolve_patient_qr`).
- **Hardened Zero-Trust Postgres Schema (`schema.sql`):**
  - Non-exposed `private` schema helpers (`is_admin()`, `is_verified_hospital()`, `has_active_patient_session()`).
  - Column-level trigger blocking self-privilege escalation on `profiles`.
  - Unverified hospitals cannot bypass the UI to call clinical RPCs or read/write reports.
  - Server-enforced audit logs (`access_logs` has no client `INSERT` policy) with immediate revocation (`revoke_clinical_session`).
  - Path-scoped `hospital_uploads` storage policies (`{patient_id}/...`).
- **Server-Side AI & Drive Proxies:**
  - `netlify/functions/ai-concierge.mts`: Verifies the caller's Supabase JWT, reads their own `reports` metadata under RLS, and proxies Google Gemini (`gemini-3.5-flash-lite` with fallback) using server-side `GEMINI_API_KEY` — zero API keys in the browser bundle.
  - `supabase/functions/drive-proxy`: Enforces Supabase RLS before streaming encrypted ciphertext bytes from Google Drive to authorized browsers for in-memory decryption (avoids CORS issues without exposing plaintext).
  - `supabase/functions/ai-concierge`: Optional fallback proxy if you configure `OPENROUTER_API_KEY` on Supabase Edge Functions for local development.
- **Light Frosted-Glass Botanical Theme:** Soft mint/alabaster frosted glass surfaces with emerald and forest-green gradients across Patient, Clinical Node, and Admin Governance portals.
- **Upgrades & Fixes:**
  - In-app decrypted PDF preview modal (`RecordCard`), Escape-to-close accessible dialogs (`role="dialog"` / `aria-modal="true"`), search & category filters, Patient **Access & Consent Log** tab with instant session revocation, Vault recovery key backup/restore modal, accurate admin dashboard stats (`get_admin_stats`), safe transit-sync deletion ordering, camera cleanup on cancel/unmount, strict PDF/image/text upload validation, lazy-loaded `jspdf`, PWA manifest, and Open Graph metadata.
  - Zero-dependency unit tests (`npm test` via `node --test`) verifying `AES-256-GCM` encryption, integrity protection, key storage, and MIME safety invariants.
  - Removed unused `sharp` dependency and unreferenced `public/demo.webp` (3.5 MB), upgraded `jspdf` and `@supabase/supabase-js`.

---

## Architecture

```mermaid
graph TD
    Patient["Patient Browser (React + Web Crypto)"] -->|OAuth + AES-256-GCM Ciphertext| GDrive["Patient Google Drive"]
    Patient -->|JWT + Metadata / QR Token| Supabase["Supabase (Postgres RLS + Realtime)"]
    Patient -->|Physical 60s QR (token + RAM key)| Hospital["Verified Clinical Node"]
    Hospital -->|One-Time Token| Supabase
    Hospital -->|Fetch Ciphertext via JWT| DriveProxy["Edge Function: drive-proxy"]
    DriveProxy -->|Stream Encrypted Bytes| GDrive
    Patient -->|Authenticated JWT| NetlifyAI["Netlify Function: ai-concierge"]
    NetlifyAI -->|Server Secret GEMINI_API_KEY| Gemini["Google Gemini API"]
    Hospital -.->|Encrypted Transit Upload| Bucket["Private Storage: hospital_uploads"]
    Bucket -.->|Verified Sync| GDrive
```

---

## Local Development Setup

### Prerequisites
- Node.js 18+
- Supabase project (apply [schema.sql](schema.sql) and deploy Edge Functions in `supabase/functions/`)
- Google OAuth configured in Supabase Auth with Drive scope (`https://www.googleapis.com/auth/drive.file`)
- Google Gemini API key stored as a **Netlify Functions Secret** (`GEMINI_API_KEY`, never in client `.env`)
- Optional: OpenRouter API key in **Supabase Edge Function Secrets** only if using local `vite dev` fallback

### Install & Run
```bash
npm install
cp .env.example .env
# Fill in VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY (or VITE_SUPABASE_PUBLISHABLE_KEY)
npm run dev
```
The dev server runs on `http://localhost:3000`.

### AI Concierge Secret
Set `GEMINI_API_KEY` in **Netlify Site Settings → Environment variables** (used server-side by `netlify/functions/ai-concierge.mts`, never bundled into browser JS). Optional: `GEMINI_MODEL` (defaults to `gemini-3.5-flash-lite`). For local `vite dev` fallback, you can alternatively set `OPENROUTER_API_KEY` in Supabase Edge Function Secrets.

### Scripts
- `npm run dev` — Start Vite dev server on port 3000
- `npm run lint` — TypeScript check (`tsc --noEmit`)
- `npm test` — Run unit tests via Node's built-in test runner (`node --test tests/*.test.ts`)
- `npm run build` — Production build to `dist/`
- `npm run preview` — Preview production build

---

## Encryption Tradeoff Note

To let authorized hospitals retrieve encrypted files from a patient's Google Drive without requiring a separate Google OAuth share per clinic, QuRe uploads **AES-256-GCM ciphertext** (`.pdf.enc`) with reader-link access and streams it strictly through the RLS-protected `drive-proxy` Edge Function. Even if a Drive file ID leaks, the file contents remain opaque ciphertext without the patient's 256-bit Vault Key.

---

## Medical Disclaimer

QuRe is a technology demonstration. The AI Concierge provides informational guidance only and only sees record metadata (plus any excerpt you explicitly paste). It does not constitute medical advice, diagnosis, or treatment. Always consult a licensed clinician.
