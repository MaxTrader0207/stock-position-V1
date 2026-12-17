/**
 * 股票庫存分析 Worker（Gemini 短評 + OpenAI 語音）
 *
 * 防護（2026-12 補上）：
 *   1. 來源限制：只接受 ALLOWED_ORIGINS 內的網頁來源，CORS 也只回給這些來源
 *   2. 存取密碼：必須帶 X-App-Key，且等於 Secret APP_KEY（至少 20 字元）；沒設定就一律拒絕
 *   3. 用量上限：每個 IP 每分鐘、全體每日各有上限（盡力而為，真正的保險是各 API 後台的花費上限）
 *   4. 輸入限制：只收 JSON、限制大小；錯誤訊息不再把上游回應原文吐給呼叫端
 *
 * 需要的設定
 *   Secret  GEMINI_API_KEY、OPENAI_API_KEY、APP_KEY
 *   變數    ALLOWED_ORIGINS（逗號分隔，預設 https://maxtrader0207.github.io）
 *           GEMINI_MODEL（預設 gemini-3.5-flash）、DAILY_MAX（預設 50）、PER_MIN_MAX（預設 5）
 */

const DEFAULT_ORIGINS = "https://maxtrader0207.github.io";
const KEY_MIN = 20;          // 密碼最短長度，太短視同未設定
const MAX_BODY_BYTES = 8000; // 請求本文上限
const MAX_LIST_CHARS = 4000; // 庫存資料字數上限

const perIp = new Map();     // 每個 IP 的近期請求時間（同一個執行個體內有效）

function allowedOrigins(env) {
  return (env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(",").map((s) => s.trim()).filter(Boolean);
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-App-Key",
    "Access-Control-Expose-Headers": "X-Analysis-Text",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };
}

function reply(obj, status, origin) {
  const headers = { "Content-Type": "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" };
  if (origin) Object.assign(headers, corsHeaders(origin));
  return new Response(JSON.stringify(obj), { status, headers });
}

// 兩邊先各自雜湊再比對，比對時間不會洩漏密碼內容或長度
async function sameKey(given, expected) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function checkKey(request, env) {
  const expected = env.APP_KEY;
  if (!expected || expected.length < KEY_MIN) return "unset";
  const given = request.headers.get("X-App-Key") || "";
  return (await sameKey(given, expected)) ? "ok" : "bad";
}

function overPerMinute(ip, max) {
  const now = Date.now();
  const recent = (perIp.get(ip) || []).filter((t) => now - t < 60000);
  if (recent.length >= max) { perIp.set(ip, recent); return true; }
  recent.push(now);
  perIp.set(ip, recent);
  if (perIp.size > 5000) perIp.clear();
  return false;
}

// 以 Cache API 記每日次數（每個機房各自計數，屬於盡力而為的上限）
async function overDaily(max) {
  const day = new Date().toISOString().slice(0, 10);
  const key = new Request(`https://counter.internal/stock-position/${day}`);
  const cache = caches.default;
  const hit = await cache.match(key);
  const n = hit ? parseInt(await hit.text(), 10) || 0 : 0;
  if (n >= max) return true;
  await cache.put(key, new Response(String(n + 1), { headers: { "Cache-Control": "max-age=86400" } }));
  return false;
}

export default {
  async fetch(request, env, ctx) {
    const origins = allowedOrigins(env);
    const reqOrigin = request.headers.get("Origin");
    const origin = reqOrigin && origins.includes(reqOrigin) ? reqOrigin : null;

    // 來源不在名單內：不回任何 CORS 標頭，瀏覽器會直接擋下
    if (!origin) return reply({ error: "來源網域不允許" }, 403, null);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
    if (request.method !== "POST") return reply({ error: "Method not allowed" }, 405, origin);

    const auth = await checkKey(request, env);
    if (auth === "unset") return reply({ error: "Worker 尚未設定存取密碼（APP_KEY，至少 20 字元）" }, 503, origin);
    if (auth !== "ok") return reply({ error: "存取密碼錯誤" }, 401, origin);

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (overPerMinute(ip, parseInt(env.PER_MIN_MAX, 10) || 5)) return reply({ error: "請求太頻繁，請稍後再試" }, 429, origin);
    if (await overDaily(parseInt(env.DAILY_MAX, 10) || 50)) return reply({ error: "今日使用次數已達上限" }, 429, origin);

    if (!(request.headers.get("Content-Type") || "").includes("application/json")) return reply({ error: "只接受 JSON" }, 415, origin);
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return reply({ error: "資料太長" }, 413, origin);

    let stockList;
    try { stockList = JSON.parse(raw).stockList; } catch (e) { return reply({ error: "JSON 格式錯誤" }, 400, origin); }
    const listText = typeof stockList === "string" ? stockList : JSON.stringify(stockList ?? "");
    if (!listText.trim() || listText.length > MAX_LIST_CHARS) return reply({ error: "庫存資料為空或太長" }, 400, origin);

    if (!env.GEMINI_API_KEY || !env.OPENAI_API_KEY) return reply({ error: "Worker 尚未設定 API 金鑰" }, 500, origin);

    try {
      // 1. Gemini 短評（金鑰放標頭，不放網址，避免出現在錯誤訊息或紀錄裡）
      const model = env.GEMINI_MODEL || "gemini-3.5-flash";
      const geminiRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ parts: [{ text: `請用精簡扼要的口吻分析以下股票庫存資料，提供專業短評與建議：\n${listText}` }] }],
          generationConfig: { maxOutputTokens: 800 },
        }),
      });
      if (!geminiRes.ok) {
        console.error(`Gemini ${geminiRes.status}: ${(await geminiRes.text()).slice(0, 500)}`);
        return reply({ error: `分析服務暫時無法使用（Gemini ${geminiRes.status}）` }, 502, origin);
      }
      const geminiData = await geminiRes.json();
      const analysisText = (geminiData.candidates?.[0]?.content?.parts?.[0]?.text || "無法取得分析結果").slice(0, 1500);

      // 2. OpenAI 語音
      const openaiRes = await fetch("https://api.openai.com/v1/audio/speech", {
        method: "POST",
        headers: { "Authorization": `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "tts-1", input: analysisText, voice: "alloy" }),
      });
      if (!openaiRes.ok) {
        console.error(`OpenAI TTS ${openaiRes.status}: ${(await openaiRes.text()).slice(0, 500)}`);
        return reply({ error: `語音服務暫時無法使用（OpenAI ${openaiRes.status}）` }, 502, origin);
      }

      // 3. 音檔放本文，分析文字放標頭（編碼避免中文亂碼）
      return new Response(await openaiRes.arrayBuffer(), {
        headers: { "Content-Type": "audio/mpeg", "X-Analysis-Text": encodeURIComponent(analysisText), ...corsHeaders(origin) },
      });
    } catch (err) {
      console.error(`worker exception: ${err && err.message}`);
      return reply({ error: "伺服器發生錯誤" }, 500, origin);
    }
  },
};
