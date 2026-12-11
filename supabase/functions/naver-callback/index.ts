// 네이버웍스 콜백 Edge Function
// 배포 시 "Verify JWT" 는 반드시 OFF
//
// 필요한 환경변수(Secrets):
//   NAVER_WORKS_CLIENT_ID
//   NAVER_WORKS_CLIENT_SECRET       <- 비밀! 여기(Supabase Secrets)에만 넣기
//   NAVER_WORKS_REDIRECT_URI        = https://lbbmwuivlspspsqrhhyz.supabase.co/functions/v1/naver-callback
//   NAVER_WORKS_ALLOWED_DOMAINS     = woori777.by-works.com   (쉼표로 여러 개 가능)
//   APP_REDIRECT_URL                = https://wooriwoosin.github.io/money/
// (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY 자동 제공)

const SUPABASE_URL  = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY   = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CLIENT_ID     = Deno.env.get("NAVER_WORKS_CLIENT_ID")!;
const CLIENT_SECRET = Deno.env.get("NAVER_WORKS_CLIENT_SECRET")!;
const REDIRECT_URI  = Deno.env.get("NAVER_WORKS_REDIRECT_URI")!;
const APP_URL       = Deno.env.get("APP_REDIRECT_URL")!;
const ALLOWED = (Deno.env.get("NAVER_WORKS_ALLOWED_DOMAINS") || "")
  .toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);

async function rpc(fn: string, args: Record<string, unknown>) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
    },
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error(`rpc ${fn} failed: ${r.status}`);
  return await r.json().catch(() => null);
}

function redirectApp(hash: string) {
  const u = new URL(APP_URL);
  u.hash = hash;
  return new Response(null, {
    status: 302,
    headers: { location: u.toString(), "cache-control": "no-store" },
  });
}
const fail = (reason: string) => redirectApp("nw_error=" + encodeURIComponent(reason));

Deno.serve(async (req) => {
  try {
    const url   = new URL(req.url);
    const code  = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state) return fail("missing_params");

    // 1) state 검증 + 1회 소비
    const st = await rpc("naver_state_consume", { p_state: state });
    if (!st?.ok) return fail("bad_state");

    // 2) code → token (서버에서만, form 인코딩)
    const tokRes = await fetch("https://auth.worksmobile.com/oauth2/v2.0/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        grant_type: "authorization_code",
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT_URI,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!tokRes.ok) return fail("token_exchange");
    const tok = await tokRes.json();
    const accessToken = tok.access_token;
    if (!accessToken) return fail("no_access_token");

    // 3) UserInfo 조회 (서버에서만)
    const uiRes = await fetch("https://auth.worksmobile.com/oauth2/v2.0/userinfo", {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!uiRes.ok) return fail("userinfo");
    const ui = await uiRes.json();

    // 4) 이메일 검증: email_verified 필수 + 허용 도메인
    const email = String(ui.email || "").toLowerCase().trim();
    const verified = ui.email_verified === true || ui.email_verified === "true";
    if (!email || !verified) return fail("email_unverified");
    if (ALLOWED.length && !ALLOWED.includes(email.split("@")[1] || "")) {
      return fail("domain_not_allowed");
    }

    // 5) 등록된 활성 직원인지 확인 후 세션 발급 (provider 토큰은 버림)
    const sess = await rpc("naver_session_from_email", { p_email: email });
    if (!sess?.ok) return fail("not_registered");

    // 6) 세션 토큰은 URL 에 안 싣고, 1회용 핸드오프 코드만 전달
    return redirectApp("nw=" + encodeURIComponent(sess.handoff));
  } catch (_e) {
    return fail("server_error");
  }
});
