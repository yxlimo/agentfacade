# qiniu 插件（独立仓库边界）

本目录是 `qiniu` 插件的独立仓库根：`index.js`、`package.json`、`test/`、
`fixtures/`、`README.md` 都在目录内。宿主仓库只提供通用插件运行时与
`agentfacade-plugin-test` 运行器，不在宿主里写本插件的行为用例。

## 边界

- 插件代码只在 Go 宿主进程的 moejs 运行时里执行；Node 测试**不 import**
  `index.js`，也不手写 `host` 桩。
- 测试只依赖测试包 `agentfacade-plugin-test-sdk`：`test/harness.mjs` 按包名导入，
  `package.json` 声明为 devDependency；不在插件里写宿主源码相对路径。独立仓库安装
  该包并设置 `AGENTFACADE_PLUGIN_TEST_BIN=/path/to/agentfacade-plugin-test`。
- 测试不跨插件相对 import，不访问外网；假上游全部监听 `127.0.0.1`。

## 运行

```bash
# 在宿主仓库根先构建运行器（可选；SDK 也会 fallback 到 go run）
cd go
CGO_ENABLED=0 go build -o /tmp/agentfacade-plugin-test ./cmd/agentfacade-plugin-test
cd ..
AGENTFACADE_PLUGIN_TEST_BIN=/tmp/agentfacade-plugin-test npm --prefix plugins/qiniu test
```

`npm test` 即 `node --test test/*.e2e.mjs`，全部离线运行，用临时数据目录与内存
store/config/clock。

## host.config 覆盖键（生产默认值不变）

门户地址原本硬编码为生产地址；为了在插件自己的 e2e 里指向 `127.0.0.1` 假上游，
新增了 `host.config.get` 覆盖键（未设置或空串时落回生产默认值）：

| 配置键 | 生产默认值 |
| --- | --- |
| `QINIU_PORTAL_BASE` | `https://portal.qiniu.com` |

推理端点默认值 `defaultBaseUrl` / `manifest.quota.baseUrls` 仍是
`https://api.qnaigc.com/v1`，本插件没有登录链（不导出 `loginFlow`）。

## 覆盖

- `test/manifest.e2e.mjs`：manifest 面（`api_key` 推理、门户/推理 allowedHosts、
  quota 声明含 `account` secret 字段）与能力面（只有 `quota`；`loginFlow` 未导出）。
- `test/quota.e2e.mjs`：`quotaProbe` 资源包视图（余额/used/lots/note）、出站
  `Cookie` / `User-Agent` / 门户路径与查询串、`missing` / `unauthorized`（401/403）/
  `rate_limited`（429 + `retry-after` → `recoverAt`）/ `unknown`（500、坏 JSON、
  业务 code 非 200、空 records）、全见底 `no_quota`、fetch 抛错归 unknown 且日志
  不含 cookie。
- `fixtures/respack-ok.json`：门户资源包信封业务样本（编造样例）。
