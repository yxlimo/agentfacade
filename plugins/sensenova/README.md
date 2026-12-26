# sensenova 插件（独立仓库边界）

本目录是 `sensenova` 插件的独立仓库根：`index.js`、`package.json`、`test/`、
`test/fixtures/`、`README.md` 都在目录内。宿主仓库只提供通用插件运行时与
`agentfacade-plugin-test` 运行器，不在宿主里写本插件的行为用例。

SenseNova 插件（TS 平移源：`旧 TS 版/lib/sensenova/`）：账号密码登录
（`login=password`）、推理凭据为 `api_key`（`inferWith=api_key`）、
`quota` 声明 `sensenova-pools`（资源池视图）。导出 `manifest` / `loginFlow` /
`quotaProbe`，能力面为 `quota` / `login`。

## 边界

- 插件代码只在 Go 宿主进程的 moejs 运行时里执行；Node 测试**不 import**
  `index.js`，也不手写 `host` 桩。
- 测试只依赖测试包 `agentfacade-plugin-test-sdk`：`test/harness.mjs` 按包名导入，
  `package.json` 声明为 devDependency；不在插件里写宿主源码相对路径。独立仓库安装
  该包并设置 `AGENTFACADE_PLUGIN_TEST_BIN=/path/to/agentfacade-plugin-test`。
- 测试不跨插件相对 import，不访问外网；假上游全部监听 `127.0.0.1`。
- 文件布局：`index.js`（插件入口）、`package.json`（`npm test` 脚本与 SDK
  devDependency）、`test/harness.mjs`（SDK 薄封装）、`test/*.e2e.mjs`（真实运行时
  e2e 用例）、`test/fixtures/`（编造的上游响应样本）。

## 运行

```bash
# 在宿主仓库根先构建运行器（可选；SDK 也会 fallback 到 go run）
cd go
CGO_ENABLED=0 go build -o /tmp/agentfacade-plugin-test ./cmd/agentfacade-plugin-test
cd ..
AGENTFACADE_PLUGIN_TEST_BIN=/tmp/agentfacade-plugin-test npm --prefix plugins/sensenova test
```

`npm test` 即 `node --test test/*.e2e.mjs`，全部离线运行，用临时数据目录与内存
store/config/clock；插件在真实 Go `pluginrt` / moejs 运行时里执行，Node 只做编排
与断言。

## host.config 覆盖键（生产默认值不变）

为了在插件自己的 e2e 里把上游指向 `127.0.0.1` 假上游，插件在调用时经
`host.config.get` 读取以下 base URL 覆盖键（未设置/空串回落生产默认值，尾部斜杠
会被裁掉）：

| 配置键 | 生产默认值 |
| --- | --- |
| `SENSENOVA_PLATFORM_BASE` | `https://platform.sensenova.cn` |
| `SENSENOVA_IAM_BASE` | `https://iam.sensecoreapi.cn` |

推理端点默认值 `defaultBaseUrl` / `manifest.quota.baseUrls` 仍是
`https://token.sensenova.cn/v1`。

## 覆盖

- `test/manifest.e2e.mjs`：manifest 面（`login=password`、`inferWith=api_key`、
  allowedHosts、`quota` 声明、`configGroups`）与能力面（`quota` + `login`）。
- `test/login.e2e.mjs`：账号密码登录 `begin → submit → commit` 全链路（OAuth2 入口
  → IAM 登录挑战 → consent 重定向链带 cookie → 授权码 → 换 token）；存盘凭据兜底、
  `hasKey` 上报；缺凭据 / IAM 拒绝 / 缺重定向或授权码的错误映射；会话只在 commit
  落库。
- `test/quota.e2e.mjs`：`quotaProbe` 的 ok 资源池视图（余额/批次/窗口）、
  `no_quota` + `recoverAt`、无会话 `missing`（不发请求）、401 清会话、403、
  429 `Retry-After` → `recoverAt`、业务码与 5xx → `unknown`。
- `fixtures/`：`pool_usage_ok.json`、`pool_usage_exhausted.json`（编造样本）。
