// 네이버웍스 로그인 시작 Edge Function
// 배포 시 "Verify JWT" 는 반드시 OFF (브라우저 리다이렉트라 Authorization 헤더 없음)
//
// 필요한 환경변수(Secrets):
//   NAVER_WORKS_CLIENT_ID
//   NAVER_WORKS_REDIRECT_URI   = https://lbbmwuivlspspsqrhhyz.supabase.co/functions/v1/naver-callback
// (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY 는 Supabase 가 자동 제공)

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CLIENT_ID    = Deno.env.get("NAVER_WORKS_CLIENT_ID")!;
const REDIRECT_URI = Deno.env.get("NAVER_WORKS_REDIRECT_URI")!;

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

Deno.serve(async () => {
  try {
    // 예측 불가능한 1회용 state 생성 (IP 바인딩 하지 않음 — 모바일/프록시 전환 대비)
    const state = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
    await rpc("naver_state_begin", { p_state: state, p_return: "" });

    // 백엔드에서 인가 URL 생성 (openid email profile)
    const authorize = new URL("https://auth.worksmobile.com/oauth2/v2.0/authorize");
    authorize.search = new URLSearchParams({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      scope: "openid email profile",
      response_type: "code",
      state,
    }).toString();

    // 전화번호 우선 로그인: 일반 로그인 페이지로 감싸기
    const normal = new URL("https://auth.worksmobile.com/login/login");
    normal.searchParams.set("accessUrl", authorize.toString());

    return new Response(null, {
      status: 302,
      headers: { location: normal.toString(), "cache-control": "no-store" },
    });
  } catch (_e) {
    return new Response("login start error", { status: 500 });
  }
});
