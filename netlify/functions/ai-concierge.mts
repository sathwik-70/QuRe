const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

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
    return Response.json({ error: 'Method not allowed.' }, { status: 405 });
  }

  try {
    const authHeader = req.headers.get('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return Response.json({ error: 'Authentication required.' }, { status: 401 });
    }

    const supabaseUrl = Netlify.env.get('VITE_SUPABASE_URL') || '';
    const supabaseKey =
      Netlify.env.get('VITE_SUPABASE_PUBLISHABLE_KEY') ||
      Netlify.env.get('VITE_SUPABASE_ANON_KEY') ||
      '';
    const geminiKey = Netlify.env.get('GEMINI_API_KEY') || '';

    if (!supabaseUrl || !supabaseKey) {
      return Response.json({ error: 'Server Supabase configuration is missing.' }, { status: 500 });
    }

    if (!geminiKey) {
      return Response.json(
        { error: 'GEMINI_API_KEY is not configured in Netlify Function secrets.' },
        { status: 503 }
      );
    }

    // Verify caller's Supabase session JWT before invoking Gemini
    const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        apikey: supabaseKey,
        Authorization: authHeader,
      },
    });
    if (!userRes.ok) {
      return Response.json({ error: 'Invalid or expired session.' }, { status: 401 });
    }
    const user = (await userRes.json()) as { id?: string };
    if (!user?.id) {
      return Response.json({ error: 'Invalid session identity.' }, { status: 401 });
    }

    const payload = await req.json().catch(() => null);
    const message =
      typeof payload?.message === 'string' ? payload.message.trim().slice(0, 2000) : '';
    if (!message) {
      return Response.json({ error: 'Message is required.' }, { status: 400 });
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
      const attempt = await fetch(
        `${GEMINI_API_BASE}/${encodeURIComponent(candidate)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': geminiKey,
          },
          body: reqBody,
        }
      );
      gemRes = attempt;
      if (attempt.ok || (attempt.status !== 404 && attempt.status !== 503 && attempt.status !== 429)) {
        break;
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
      return Response.json({ error: errMsg }, { status: 502 });
    }

    const gemData = await gemRes.json();
    const parts = gemData?.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts)
      ? parts.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('').trim()
      : '';

    return Response.json({
      text: text || 'I processed your request but received an empty response.',
      model: usedModel,
      sources: [],
    });
  } catch (err) {
    console.error('ai-concierge error:', err);
    return Response.json({ error: 'Unexpected concierge error.' }, { status: 500 });
  }
};
