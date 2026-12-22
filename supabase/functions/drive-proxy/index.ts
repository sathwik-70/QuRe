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
    "Access-Control-Expose-Headers": "X-QuRe-Encrypted, X-QuRe-Mime",
    "X-Content-Type-Options": "nosniff",
  };
}

const DRIVE_ID_PATTERN = /^[A-Za-z0-9_-]{10,120}$/;
const MAX_STREAM_BYTES = 26 * 1024 * 1024; // 26 MB safety cap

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

    const body = await req.json().catch(() => null);
    const reportId = typeof body?.reportId === "string" ? body.reportId.trim() : "";
    if (!reportId) {
      return new Response(JSON.stringify({ error: "reportId is required." }), {
        status: 400,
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

    const { data: report, error: reportError } = await userClient
      .from("reports")
      .select("id, drive_file_id, mime_type, storage_provider, is_encrypted")
      .eq("id", reportId)
      .maybeSingle();

    if (reportError || !report) {
      return new Response(JSON.stringify({ error: "Record not found or access denied." }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (report.storage_provider !== "GOOGLE_DRIVE") {
      return new Response(JSON.stringify({ error: "Record is not stored in Google Drive." }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (!DRIVE_ID_PATTERN.test(report.drive_file_id)) {
      return new Response(JSON.stringify({ error: "Invalid Drive file reference." }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const urls = [
      `https://drive.usercontent.google.com/download?id=${encodeURIComponent(report.drive_file_id)}&export=download&confirm=t`,
      `https://drive.google.com/uc?export=download&id=${encodeURIComponent(report.drive_file_id)}`,
    ];

    let fileBytes: ArrayBuffer | null = null;
    for (const url of urls) {
      let upstream: Response;
      try {
        upstream = await fetch(url, {
          redirect: "follow",
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        continue;
      }
      if (!upstream.ok) continue;
      const contentType = upstream.headers.get("content-type") || "";
      if (contentType.includes("text/html")) continue;
      const declaredLen = Number(upstream.headers.get("content-length") || "0");
      if (declaredLen > MAX_STREAM_BYTES) {
        return new Response(JSON.stringify({ error: "File exceeds maximum allowed size." }), {
          status: 413,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const buf = await upstream.arrayBuffer();
      if (buf.byteLength > MAX_STREAM_BYTES) {
        return new Response(JSON.stringify({ error: "File exceeds maximum allowed size." }), {
          status: 413,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      fileBytes = buf;
      break;
    }

    if (!fileBytes || fileBytes.byteLength === 0) {
      return new Response(
        JSON.stringify({
          error: "Could not retrieve the encrypted file from Google Drive. The patient may need to re-sync or reconnect Drive.",
        }),
        {
          status: 502,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    const safeMime = report.mime_type === "application/pdf" ? "application/pdf" : "application/octet-stream";

    return new Response(fileBytes, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/octet-stream",
        "X-QuRe-Encrypted": report.is_encrypted ? "1" : "0",
        "X-QuRe-Mime": safeMime,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("drive-proxy error:", err);
    return new Response(JSON.stringify({ error: "Failed to stream record from Google Drive." }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
