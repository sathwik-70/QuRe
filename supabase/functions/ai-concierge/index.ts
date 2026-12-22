import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const ALLOWED_ORIGINS = new Set([
  "https://qure.netlify.app",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
]);

function buildCorsHeaders(origin: string | null): Record<string, string> {
  const allowedOrigin = origin && ALLOWED_ORIGINS.has(origin) ? origin : "https://qure.netlify.app";
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Vary": "Origin",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "X-Content-Type-Options": "nosniff",
  };
}

interface HistoryMessage {
  role: "user" | "assistant";
  content: string;
}

const MAX_BODY_BYTES = 64 * 1024;

Deno.serve(async (req: Request) => {
  const corsHeaders = buildCorsHeaders(req.headers.get("Origin"));

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Authentication required." }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";

    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const { data: { user }, error: userError } = await userClient.auth.getUser();
    if (userError || !user) {
      return new Response(JSON.stringify({ error: "Invalid or expired session." }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const openRouterKey = Deno.env.get("OPENROUTER_API_KEY");
    if (!openRouterKey) {
      return new Response(
        JSON.stringify({
          error: "OPENROUTER_API_KEY is not configured in Supabase Edge Function Secrets yet.",
        }),
        {
          status: 503,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    const contentLength = Number(req.headers.get("content-length") || "0");
    if (contentLength > MAX_BODY_BYTES) {
      return new Response(JSON.stringify({ error: "Request payload too large." }), {
        status: 413,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const rawBody = await req.text();
    if (rawBody.length > MAX_BODY_BYTES) {
      return new Response(JSON.stringify({ error: "Request payload too large." }), {
        status: 413,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    let payload: any = null;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return new Response(JSON.stringify({ error: "Invalid JSON payload." }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const message = typeof payload?.message === "string" ? payload.message.trim().slice(0, 2000) : "";
    if (!message) {
      return new Response(JSON.stringify({ error: "Message is required." }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const rawHistory = Array.isArray(payload?.history) ? payload.history : [];
    const safeHistory: HistoryMessage[] = rawHistory
      .slice(-16)
      .filter(
        (m: any) =>
          m &&
          (m.role === "user" || m.role === "assistant") &&
          typeof m.content === "string" &&
          m.content.trim().length > 0
      )
      .map((m: any) => ({
        role: m.role,
        content: m.content.trim().slice(0, 2000),
      }));

    const noteContext =
      typeof payload?.noteContext === "string" && payload.noteContext.trim().length > 0
        ? `\nUSER-PROVIDED RECORD EXCERPT:\n${payload.noteContext.trim().slice(0, 3000)}`
        : "";

    const { data: records } = await userClient
      .from("reports")
      .select("title, category, created_at, is_encrypted")
      .eq("patient_id", user.id)
      .order("created_at", { ascending: false })
      .limit(50);

    const recordSummary =
      records && records.length > 0
        ? records
            .map(
              (r) =>
                `- ${r.title} (${r.category}, ${new Date(r.created_at).toISOString().slice(0, 10)})`
            )
            .join("\n")
        : "No records uploaded yet.";

    const systemPrompt = `You are the QuRe Health Concierge for a patient-owned encrypted medical vault.
PATIENT VAULT METADATA (record files themselves are end-to-end encrypted and not visible to you unless pasted by the patient):
${recordSummary}${noteContext}

GUIDELINES:
1. Be empathetic, clear, structured, and clinically responsible.
2. Answer based on the record metadata, any excerpt the patient explicitly pasted, or general medical education.
3. Never claim to have inspected an encrypted file or scan image you were not given.
4. Never provide a definitive diagnosis or prescribe medication. Always advise consulting a licensed clinician.
5. Never ask the patient to share sensitive identifiers (SSN, passport, address, passwords).`;

    const model = Deno.env.get("OPENROUTER_MODEL") || "google/gemini-2.5-pro";
    const referer = ALLOWED_ORIGINS.has(req.headers.get("origin") || "")
      ? req.headers.get("origin")!
      : "https://qure.netlify.app";

    const orRes = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${openRouterKey}`,
        "HTTP-Referer": referer,
        "X-Title": "QuRe Sovereign Health",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt },
          ...safeHistory,
          { role: "user", content: message },
        ],
      }),
    });

    if (!orRes.ok) {
      const errStatus = orRes.status;
      const errMsg =
        errStatus === 401 || errStatus === 403
          ? "OpenRouter rejected the configured API key. Please rotate or check its permissions."
          : errStatus === 429
            ? "The AI service is experiencing high traffic. Please try again shortly."
            : `Upstream AI provider error (HTTP ${errStatus}).`;
      return new Response(JSON.stringify({ error: errMsg }), {
        status: 502,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const data = await orRes.json();
    const text =
      data?.choices?.[0]?.message?.content ||
      "I processed your request but received an empty response.";

    return new Response(JSON.stringify({ text, model, sources: [] }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (err) {
    console.error("ai-concierge error:", err);
    return new Response(JSON.stringify({ error: "Unexpected concierge error." }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
