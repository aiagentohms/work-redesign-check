// 업무 재설계 진단기 - AI 조언 프록시 (Cloudflare Worker)
// API 키는 코드에 넣지 않고 Cloudflare의 비밀값(OPENAI_API_KEY)으로만 보관합니다.
//
// 필요한 설정 (Worker > Settings > Variables and Secrets / Bindings)
//   OPENAI_API_KEY  (Secret, 필수)  OpenAI API 키
//   MODEL           (Text, 필수)    사용할 모델 이름
//   LIMITS          (KV 바인딩, 필수) 사용량 카운터 저장소
//   ALLOWED_ORIGIN  (Text, 선택)    기본값 https://aiagentohms.github.io
//   DAILY_LIMIT     (Text, 선택)    전체 하루 한도, 기본값 20
//   PER_IP_LIMIT    (Text, 선택)    같은 사용자 하루 한도, 기본값 3
//   BASE_URL        (Text, 선택)    기본값 https://api.openai.com/v1

const MAX_TASKS = 20;
const MAX_NAME = 60;
const CLASSES = ["자동화", "AI 보조", "사람 고유"];

export default {
  async fetch(request, env) {
    try { return await handle(request, env); }
    catch (e) {
      const origin = env.ALLOWED_ORIGIN || "https://aiagentohms.github.io";
      const msg = !env.LIMITS ? "설정 오류: KV 바인딩(LIMITS)이 없습니다." : !env.OPENAI_API_KEY ? "설정 오류: OPENAI_API_KEY가 없습니다." : "서버 오류가 발생했습니다.";
      return new Response(JSON.stringify({ error: msg }), { status: 500, headers: { "Access-Control-Allow-Origin": origin, "Content-Type": "application/json; charset=utf-8" } });
    }
  },
};

async function handle(request, env) {
  {
    const origin = env.ALLOWED_ORIGIN || "https://aiagentohms.github.io";
    const cors = {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    const json = (body, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.headers.get("Origin") !== origin) return json({ error: "허용되지 않은 사이트입니다." }, 403);

    const daily = parseInt(env.DAILY_LIMIT || "20", 10);
    const perIp = parseInt(env.PER_IP_LIMIT || "3", 10);
    const day = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); // 한국 시간 기준 날짜
    const gKey = `g:${day}`;
    const used = parseInt((await env.LIMITS.get(gKey)) || "0", 10);
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/status") {
      return json({ remaining: Math.max(0, daily - used), limit: daily });
    }
    if (request.method !== "POST" || url.pathname !== "/advice") return json({ error: "잘못된 요청입니다." }, 404);

    // 같은 사용자 반복 제한: IP는 원문 대신 해시로만 저장
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const ipHash = await sha256(ip + day);
    const iKey = `i:${day}:${ipHash}`;
    const ipUsed = parseInt((await env.LIMITS.get(iKey)) || "0", 10);
    if (used >= daily) return json({ error: "오늘 전체 사용량이 끝났습니다. 내일 다시 시도하거나, 업무별 프롬프트를 복사해서 써 주세요.", remaining: 0 }, 429);
    if (ipUsed >= perIp) return json({ error: `한 사람당 하루 ${perIp}회까지 쓸 수 있습니다. 업무별 프롬프트를 복사해서 써 주세요.`, remaining: daily - used }, 429);

    let body;
    try { body = await request.json(); } catch { return json({ error: "요청 형식이 올바르지 않습니다." }, 400); }
    const job = String(body.job || "직접 입력").slice(0, 20);
    const tasks = Array.isArray(body.tasks) ? body.tasks.slice(0, MAX_TASKS) : [];
    const rows = tasks
      .map(t => ({
        name: String(t.name || "").replace(/[\r\n|]/g, " ").trim().slice(0, MAX_NAME),
        hours: Math.max(0, Math.min(300, Number(t.hours) || 0)),
        cls: CLASSES.includes(t.cls) ? t.cls : "AI 보조",
        review: !!t.review,
      }))
      .filter(t => t.name);
    if (!rows.length) return json({ error: "업무를 하나 이상 입력해 주세요." }, 400);

    // 카운트를 먼저 올려 동시 요청에도 한도를 넘기기 어렵게 함
    await env.LIMITS.put(gKey, String(used + 1), { expirationTtl: 172800 });
    await env.LIMITS.put(iKey, String(ipUsed + 1), { expirationTtl: 172800 });

    const list = rows.map(r => `- ${r.name} | 월 ${r.hours.toFixed(1)}시간 | ${r.cls} | 사람 최종 검토 ${r.review ? "필요" : "불필요"}`).join("\n");
    const messages = [
      { role: "system", content: "너는 기업 HR의 AX(AI 전환) 코치다. 구성원이 진단한 업무 목록을 보고, 사내에서 바로 시도할 수 있는 실무 조언을 한국어로 쓴다. 과장하지 않고, 모르는 사내 시스템이나 수치를 지어내지 않는다. 개인정보나 기밀 입력을 요구하지 않는다. 사람의 판단이 필요한 일은 사람이 결정한다는 원칙을 지킨다." },
      { role: "user", content: `직무: ${job}\n업무 목록 (업무 | 한 달 시간 | 분류 | 사람 최종 검토):\n${list}\n\n아래 형식으로 답해줘. 전체 900자 이내, 마크다운 기호 없이 일반 텍스트로.\n1. 한 줄 진단\n2. 업무별 조언: 절감 효과가 큰 업무 최대 4개. 업무마다 '무엇을 / 어떤 도구로 / 첫 단계'를 한 줄씩\n3. 4주 실행 계획: 1주차~4주차 한 줄씩\n4. 주의할 점: 두 줄 (개인정보, 사람의 최종 판단)` },
    ];

    try {
      const res = await fetch(`${env.BASE_URL || "https://api.openai.com/v1"}/chat/completions`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: env.MODEL, messages, max_completion_tokens: 2000 }),
      });
      if (!res.ok) {
        await env.LIMITS.put(gKey, String(used), { expirationTtl: 172800 }); // 실패한 요청은 한도에서 되돌림
        await env.LIMITS.put(iKey, String(ipUsed), { expirationTtl: 172800 });
        let detail = "";
        try { detail = (await res.json()).error?.message || ""; } catch {}
        const hint = res.status === 401 ? "API 키를 확인해 주세요." : res.status === 404 || /model/i.test(detail) ? "MODEL 값(모델 이름)을 확인해 주세요." : res.status === 429 ? "API 사용 한도에 걸렸습니다." : "잠시 후 다시 시도해 주세요.";
        return json({ error: `AI 응답을 받지 못했습니다. ${hint}`, detail: detail.slice(0, 200) }, 502);
      }
      const data = await res.json();
      const advice = data.choices?.[0]?.message?.content?.trim() || "";
      return json({ advice, remaining: Math.max(0, daily - used - 1) });
    } catch {
      return json({ error: "AI 서버에 연결하지 못했습니다." }, 502);
    }
  }
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
