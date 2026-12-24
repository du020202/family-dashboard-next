// 피클(auto_sync.py) 전용 입구. JWT 확인을 끄고(verify_jwt=false) INGEST_TOKEN 으로만 인증한다.
//   {action:"write", table, rows, mode?:"upsert"|"replace"}
//   {action:"read", table, offset?}
//   {action:"upload_url", path}   -> kakao-media 에 파일 하나를 올릴 임시 주소
// 쓰고 읽을 수 있는 테이블은 DB 의 ingest_tables 가 정한다.
const URL_ = Deno.env.get("SUPABASE_URL")!;
const TOKEN = Deno.env.get("INGEST_TOKEN") ?? "";
const BUCKET = "kakao-media";
const PAGE = 1000;

function adminHeaders(): Record<string, string> {
  let key = "";
  try { key = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default ?? ""; } catch { /* 옛 키를 쓴다 */ }
  if (key) return { apikey: key, "content-type": "application/json" };
  key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  return { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json" };
}
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

// 해시끼리 비교해 길이와 내용이 응답 시간으로 새지 않게 한다
async function sameToken(given: string): Promise<boolean> {
  if (TOKEN.length < 32) return false; // 토큰을 설정하지 않았으면 모두 거절
  const h = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([h(given), h(TOKEN)]);
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
async function pass(r: Response) {
  const body = await r.json().catch(() => ({}));
  return r.ok ? { ok: true, body } : { ok: false, body: { error: body.message ?? body.error ?? `HTTP ${r.status}` } };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return reply(405, { error: "POST 만 받습니다" });
  if (!(await sameToken(req.headers.get("x-ingest-token") ?? ""))) return reply(401, { error: "토큰이 맞지 않습니다" });
  // deno-lint-ignore no-explicit-any
  let q: any;
  try { q = await req.json(); } catch { return reply(400, { error: "JSON 형식이 아닙니다" }); }
  const headers = adminHeaders();
  try {
    if (q?.action === "write") {
      const r = await pass(await fetch(`${URL_}/rest/v1/rpc/ingest_rows`, {
        method: "POST", headers,
        body: JSON.stringify({ p_table: q.table, p_rows: q.rows, p_mode: q.mode ?? "upsert" }),
      }));
      return reply(r.ok ? 200 : 400, r.body);
    }
    if (q?.action === "read") {
      const t = String(q.table ?? "");
      if (!/^[a-z][a-z0-9_]*$/.test(t)) return reply(400, { error: "테이블 이름이 맞지 않습니다" });
      const reg = await pass(await fetch(`${URL_}/rest/v1/ingest_tables?select=read_order&read_order=not.is.null&table_name=eq.${t}`, { headers }));
      if (!reg.ok) return reply(502, reg.body);
      const order = (reg.body as { read_order: string }[])[0]?.read_order;
      if (!order) return reply(403, { error: `읽기가 허용되지 않은 테이블: ${t}` });
      const offset = Math.max(0, Number(q.offset) || 0);
      const r = await pass(await fetch(`${URL_}/rest/v1/${t}?select=*&order=${encodeURIComponent(order)}&limit=${PAGE}&offset=${offset}`, { headers }));
      if (!r.ok) return reply(400, r.body);
      const rows = r.body as unknown[];
      return reply(200, { rows, next: rows.length === PAGE ? offset + PAGE : null });
    }
    if (q?.action === "upload_url") {
      const p = String(q.path ?? "");
      if (!/^[ftvu]\/[A-Za-z0-9_-]+(\.[A-Za-z0-9]+)*$/.test(p)) return reply(400, { error: "파일 경로가 맞지 않습니다" });
      const r = await pass(await fetch(`${URL_}/storage/v1/object/upload/sign/${BUCKET}/${p}`, {
        method: "POST", headers: { ...headers, "x-upsert": "true" }, body: "{}",
      }));
      if (!r.ok) return reply(400, r.body);
      return reply(200, { url: `${URL_}/storage/v1${(r.body as { url: string }).url}` });
    }
    return reply(400, { error: "알 수 없는 action" });
  } catch (e) {
    console.error(e);
    return reply(502, { error: "서버 연결 실패" });
  }
});
