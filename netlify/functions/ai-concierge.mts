const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const MAX_BODY_BYTES = 64 * 1024;

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

function jsonRes(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: SEC_HEADERS });
}

interface HistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface ReportMeta {
  title: string;
  category: string;
  created_at: string;
}

export default async (req: Request) => {
  if (req.method !== 'POST') {
    return jsonRes({ error: 'Method not allowed.' }, 405);
  }

  try {
    const contentLength = Number(req.headers.get('content-length') || '0');
    if (contentLength > MAX_BODY_BYTES) {
      return jsonRes({ error: 'Request payload too large.' }, 413);
    }

    const authHeader = req.headers.get('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return jsonRes({ error: 'Authentication required.' }, 401);
    }

    const supabaseUrl = Netlify.env.get('VITE_SUPABASE_URL') || '';
    const supabaseKey =
      Netlify.env.get('VITE_SUPABASE_PUBLISHABLE_KEY') ||
      Netlify.env.get('VITE_SUPABASE_ANON_KEY') ||
      '';
    const geminiKey = Netlify.env.get('GEMINI_API_KEY') || '';

    if (!supabaseUrl || !supabaseKey) {
      return jsonRes({ error: 'Server Supabase configuration is missing.' }, 500);
    }

    if (!geminiKey) {
      return jsonRes(
        { error: 'GEMINI_API_KEY is not configured in Netlify Function secrets.' },
        503
      );
    }

    // Verify caller's Supabase session JWT before invoking Gemini
    const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        apikey: supabaseKey,
        Authorization: authHeader,
      },
      signal: AbortSignal.timeout(8_000),
    });
    if (!userRes.ok) {
      return jsonRes({ error: 'Invalid or expired session.' }, 401);
    }
    const user = (await userRes.json()) as { id?: string };
    if (!user?.id) {
      return jsonRes({ error: 'Invalid session identity.' }, 401);
    }

    const rawBody = await req.text();
    if (rawBody.length > MAX_BODY_BYTES) {
      return jsonRes({ error: 'Request payload too large.' }, 413);
    }

    let payload: any = null;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return jsonRes({ error: 'Invalid JSON payload.' }, 400);
    }

    const message =
      typeof payload?.message === 'string' ? payload.message.trim().slice(0, 2000) : '';
    if (!message) {
      return jsonRes({ error: 'Message is required.' }, 400);
    }

    const rawHistory = Array.isArray(payload?.history) ? payload.history : [];
    const safeHistory: HistoryMessage[] = rawHistory
      .slice(-16)
      .filter(
        (m: any) =>
          m &&
          (m.role === 'user' || m.role === 'assistant') &&
          typeof m.content === 'string' &&
          m.content.trim().length > 0
      )
      .map((m: any) => ({
        role: m.role,
        content: m.content.trim().slice(0, 2000),
      }));

    const noteContext =
      typeof payload?.noteContext === 'string' && payload.noteContext.trim().length > 0
        ? `\nUSER-PROVIDED RECORD EXCERPT:\n${payload.noteContext.trim().slice(0, 3000)}`
        : '';

    // Load authenticated user's own record metadata under RLS
    let records: ReportMeta[] = [];
    const recRes = await fetch(
      `${supabaseUrl}/rest/v1/reports?patient_id=eq.${encodeURIComponent(user.id)}&select=title,category,created_at&order=created_at.desc&limit=50`,
      {
        headers: {
          apikey: supabaseKey,
          Authorization: authHeader,
        },
        signal: AbortSignal.timeout(8_000),
      }
    );
    if (recRes.ok) {
      const data = await recRes.json().catch(() => []);
      if (Array.isArray(data)) records = data as ReportMeta[];
    }

    const recordSummary =
      records.length > 0
        ? records
            .map(
              (r) =>
                `- ${r.title} (${r.category}, ${new Date(r.created_at).toISOString().slice(0, 10)})`
            )
            .join('\n')
        : 'No records uploaded yet.';

    const systemPrompt = `You are the QuRe Health Concierge for a patient-owned encrypted medical vault.
PATIENT VAULT METADATA (encrypted Drive files are NOT visible to you unless pasted by the patient):
${recordSummary}${noteContext}

GUIDELINES:
1. Be empathetic, clear, concise, and clinically responsible.
2. Answer based on record metadata, any excerpt explicitly pasted by the patient, or general medical education.
3. Never claim to have inspected an encrypted file or scan image you were not given.
4. Never provide a definitive diagnosis or prescribe medication. Always recommend consulting a licensed clinician.
5. Never ask the patient to share sensitive identifiers (SSN, passport, address, passwords).`;

    const primaryModel = Netlify.env.get('GEMINI_MODEL') || 'gemini-3.5-flash-lite';
    const candidateModels = [...new Set([primaryModel, 'gemini-flash-lite-latest'])];
    const contents = [
      ...safeHistory.map((m) => ({
        role: m.role === 'user' ? 'user' : 'model',
        parts: [{ text: m.content }],
      })),
      { role: 'user', parts: [{ text: message }] },
    ];

    const reqBody = JSON.stringify({
      systemInstruction: {
        parts: [{ text: systemPrompt }],
      },
      contents,
      generationConfig: {
        temperature: 0.4,
        maxOutputTokens: 1024,
      },
    });

    let gemRes: Response | null = null;
    let usedModel = primaryModel;
    for (const candidate of candidateModels) {
      usedModel = candidate;
      try {
        const attempt = await fetch(
          `${GEMINI_API_BASE}/${encodeURIComponent(candidate)}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': geminiKey,
            },
            body: reqBody,
            signal: AbortSignal.timeout(12_000),
          }
        );
        gemRes = attempt;
        if (attempt.ok || (attempt.status !== 404 && attempt.status !== 503 && attempt.status !== 429)) {
          break;
        }
      } catch (fetchErr: any) {
        if (fetchErr?.name === 'TimeoutError' || fetchErr?.name === 'AbortError') {
          gemRes = null;
          continue;
        }
        throw fetchErr;
      }
    }

    if (!gemRes || !gemRes.ok) {
      const errStatus = gemRes?.status ?? 502;
      const errMsg =
        errStatus === 401 || errStatus === 403
          ? 'Gemini API rejected the configured key. Please rotate or check API permissions.'
          : errStatus === 429
            ? 'The AI service is experiencing high traffic. Please try again in a moment.'
            : `Upstream Gemini error (HTTP ${errStatus}).`;
      return jsonRes({ error: errMsg }, 502);
    }

    const gemData = await gemRes.json();
    const parts = gemData?.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts)
      ? parts.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('').trim()
      : '';

    return jsonRes({
      text: text || 'I processed your request but received an empty response.',
      model: usedModel,
      sources: [],
    });
  } catch (err) {
    console.error('ai-concierge error:', err);
    return jsonRes({ error: 'Unexpected concierge error.' }, 500);
  }
};
