// e2e/fixtures/websearch-plugins/e2e-websearch-probe/index.js
// 阶段 4 E2E 合成插件（privacy:allow — 全部为编造的样例）。
// 由 panel-e2e-app.sh 拷进每轮 $DATA_DIR/plugins 播种，默认登记态 off；
// 用例通过 SetPluginState 启用后验证 PLUGIN_CAPABILITY_WEB_SEARCH、
// configFields 投影、host.config.get 的 secret 隔离与宿主 auth 注入。
export const manifest = {
  id: "e2e-websearch-probe",
  api: "^1",
  version: "1.0.0",
  label: "E2E 搜索探针",
  allowedHosts: ["127.0.0.1"],
  configFields: [
    { key: "E2E_WEBSEARCH_API_KEY", label: "E2E 搜索密钥", type: "string", secret: true, fallback: "" },
    { key: "E2E_WEBSEARCH_BASE_URL", label: "E2E 搜索地址", type: "string", secret: false, fallback: "http://127.0.0.1:1" },
    { key: "E2E_WEBSEARCH_MODE", label: "E2E 搜索模式", type: "string", secret: false, fallback: "ok" },
  ],
  auth: [
    { field: "E2E_WEBSEARCH_API_KEY", in: "header", name: "x-api-key", prefix: "" },
  ],
  webProviders: [{ id: "e2eprobe", label: "E2E Probe Search", allowedHosts: ["127.0.0.1"] }],
};

export const webSearch = {
  async search(ctx, input) {
    const base = host.config.get("E2E_WEBSEARCH_BASE_URL");
    const mode = host.config.get("E2E_WEBSEARCH_MODE");
    const secretRead = host.config.get("E2E_WEBSEARCH_API_KEY");
    if (mode === "fail") {
      throw { kind: "transient", message: "e2e probe forced failure" };
    }
    const res = await fetch(`${base}/search`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ q: input?.query, numResults: input?.numResults }),
      signal: ctx?.signal,
    });
    const status = Number(res.status ?? 0);
    if (status < 200 || status >= 300) {
      throw { kind: status === 401 ? "auth" : "transient", message: `e2e probe upstream ${status}` };
    }
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    if (!body || !Array.isArray(body.results)) {
      throw { kind: "invalid_response", message: "e2e probe bad upstream body" };
    }
    return {
      answer: `secretRead=${JSON.stringify(secretRead)} baseRead=${base}`,
      results: body.results,
    };
  },
};
