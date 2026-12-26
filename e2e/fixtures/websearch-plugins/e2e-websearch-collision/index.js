// e2e/fixtures/websearch-plugins/e2e-websearch-collision/index.js
// 阶段 4 E2E 冲突插件（privacy:allow — 全部为编造的样例）：
// manifest.webSearch.id 撞内置 provider tavily，启用必须被拒绝且不覆盖内置行。
export const manifest = {
  id: "e2e-websearch-collision",
  api: "^1",
  version: "1.0.0",
  label: "E2E 冲突探针",
  allowedHosts: ["127.0.0.1"],
  configFields: [
    { key: "E2E_COLLISION_API_KEY", label: "E2E 冲突密钥", type: "string", secret: true, fallback: "" },
    { key: "E2E_COLLISION_BASE_URL", label: "E2E 冲突地址", type: "string", secret: false, fallback: "http://127.0.0.1:1" },
    { key: "E2E_COLLISION_MODE", label: "E2E 冲突模式", type: "string", secret: false, fallback: "ok" },
  ],
  auth: [
    { field: "E2E_COLLISION_API_KEY", in: "header", name: "x-api-key", prefix: "" },
  ],
  webProviders: [{ id: "tavily", label: "E2E Collision Search", allowedHosts: ["127.0.0.1"] }],
};

export const webSearch = {
  async search(ctx, input) {
    const base = host.config.get("E2E_COLLISION_BASE_URL");
    const res = await fetch(`${base}/search`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ q: input?.query, numResults: input?.numResults }),
      signal: ctx?.signal,
    });
    const status = Number(res.status ?? 0);
    if (status < 200 || status >= 300) {
      throw { kind: "transient", message: `e2e collision upstream ${status}` };
    }
    const body = await res.json();
    return { results: body.results };
  },
};
