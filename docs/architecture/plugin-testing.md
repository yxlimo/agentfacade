# 插件测试指南（插件作者视角）

本文说明如何为 `plugins/<id>/` 插件写端到端测试：用宿主提供的
`agentfacade-plugin-test` 运行器在**真实 `pluginrt` / moejs 运行时**里执行插件，
用插件自己的 Node 测试编排和断言，本地假上游接住真实 `host.http.fetch` /
转发链路请求。

插件契约（manifest、宿主原语、`loginFlow`/`quotaProbe` ctx 形状与额度视图）见
[plugin-development.md](./plugin-development.md)。

对应方案：`docs/references/designs/2026-12-17-1925-plugin-runtime-verification-plan.md`
§3.2 / §3.3 / §4 P1。

## 1. 仓库边界

每个 `plugins/<id>/` 就是插件的独立仓库根：

```text
plugins/<id>/
  index.js              # 插件入口
  package.json          # "test": "node --test test/*.e2e.mjs"
  README.md
  test/
    harness.mjs         # 薄封装：启动 agentfacade-plugin-test 会话 / 假上游
    *.e2e.mjs           # 插件自己的 e2e
    fixtures/           # 假上游响应样本、固定 JSON
```

规则：

- 插件测试只依赖测试 SDK 包 `agentfacade-plugin-test-sdk`：在插件 `package.json`
  声明为 devDependency，并按包名 import；不写宿主源码相对路径。宿主仓库根是
  pnpm workspace，只负责把 `tools/plugin-test-sdk` 本地链接进各插件；独立插件
  仓库安装发布包即可。
- **不要把插件源码 `import` 进 Node 测试**，也不要手写 host 桩对象。Node 里
  有 `setTimeout`、能随意 mock `host`，这会把宿主原语缺失（例如以前没有
  `host.sleep`）掩盖成“测试是绿的、真实宿主是红的”。
- 插件代码始终在 Go 宿主进程的 moejs 运行时里跑；Node 只负责启动会话、发
  请求、断言结果和提供本地假上游。
- 宿主仓库只保留通用运行时测试（`pluginrt` 原语、加载/能力识别、流式接口、
  错误契约、运行器协议）；宿主测试里的合成插件只写临时目录，不引用真实
  `plugins/<id>`。
- 测试不得跨插件相对 import（`../other-plugin/index.js` 之类）。

## 2. 运行器：`agentfacade-plugin-test`

`agentfacade-plugin-test` 是宿主仓库里的 Go CLI，加载插件用的是和生产相同的
`pluginrt.Host`：同一个 moejs 运行时、同一套 `host` 对象、同一套 hook 校验
（manifest、`loginFlow` 形状、`forwardStream`/`onStreamEnd` 等）和同一条流式
调用路径。

测试模式只额外打开两样东西：

1. **临时数据目录**：进程用 `os.MkdirTemp` 建目录，`shutdown` 或 stdin EOF 时
   清理；绝不读写默认数据目录（如 `~/.agentfacade`）。
2. **`AllowInternal`**：允许 `host.http.fetch` 访问回环/内网地址，让插件可以
   真实打到自己起的 `127.0.0.1` 假上游；非本地主机仍受 manifest
   `allowedHosts` 约束。

其余能力与生产一致：`host.now` / `host.sleep` / `host.http.fetch` /
`host.store` / `host.config` / `host.log` / `host.crypto` / `host.uuid` /
`host.stream.emit`，大小上限、调用时限、错误契约都不打折。

`loginFlow.*` 钩子的 ctx 另带本次登录的 `loginId` 与 `ticket`：前者隔离同一账号的并发登录，后者是 `begin` 返回的 `state` 映射；e2e 模拟并发登录时在 `callMulti` 的 ctx 参数里传入这两项。

### 2.1 构建与运行

在宿主仓库里：

```bash
cd go
# 本仓库统一 CGO_ENABLED=0（不需要 C 编译器）
CGO_ENABLED=0 go build -o bin/agentfacade-plugin-test ./cmd/agentfacade-plugin-test
# 或者不落盘直接跑：
CGO_ENABLED=0 go run ./cmd/agentfacade-plugin-test
```

SDK 查找运行器的顺序：

1. 环境变量 `AGENTFACADE_PLUGIN_TEST_BIN` 指向的二进制；
2. 宿主仓库根的 `go/bin/agentfacade-plugin-test`；
3. fallback `go run ./cmd/agentfacade-plugin-test`（cwd 为宿主 `go/` 目录）。

独立插件仓库里推荐安装/下载宿主发布的 `agentfacade-plugin-test` 二进制，然后：

```bash
AGENTFACADE_PLUGIN_TEST_BIN=/path/to/agentfacade-plugin-test npm test
```

SDK 在 `go run` fallback 且环境未设置 `CGO_ENABLED` 时会默认传
`CGO_ENABLED=0`，与宿主仓库的构建口径一致。

## 3. SDK 用法

```js
// test/harness.mjs（示例薄封装）
import { startPluginTest, startFakeUpstream } from "agentfacade-plugin-test-sdk";

export async function withPlugin(options, fn) {
  const session = await startPluginTest({
    dir: new URL("..", import.meta.url).pathname, // 插件目录
    ...options,
  });
  try {
    return await fn(session);
  } finally {
    await session.close();
  }
}

export { startFakeUpstream };
```

```js
// test/login.e2e.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin, startFakeUpstream } from "./harness.mjs";

test("loginFlow: begin -> 一次 poll pending（经过 host.sleep）-> 后续 approved", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.url === "/oauth/device/code") {
      return { status: 200, body: { device_code: "d-1", user_code: "U-1", interval: 0.02 } };
    }
    if (req.url === "/oauth/device/token") {
      return { status: 400, body: { error: "authorization_pending" } };
    }
    return { status: 404, body: { error: "not_found" } };
  });

  try {
    await withPlugin(
      {
        config: { baseUrl: upstream.url },
        store: { "acct-1": {} },
        nowMs: 1700000000000,
        callTimeoutMs: 5000,
      },
      async (session) => {
        assert.equal(session.plugin.state, "active");
        assert.ok(session.plugin.capabilities.includes("login"));

        const begin = await session.call("loginFlow.begin", {}, { accountId: "acct-1" });
        assert.equal(begin.state, "pending");

        const ticket = { ...begin.ticket, pollIntervalMs: 20 };
        const first = await session.callMulti(
          "loginFlow.poll",
          [null, { accountId: "acct-1" }, ticket],
          { accountId: "acct-1" },
        );
        assert.equal(first.state, "pending");

        // 假上游真的收到了插件通过 host.http.fetch 发出的请求
        assert.equal(upstream.requests.at(-1).url, "/oauth/device/token");
      },
    );
  } finally {
    await upstream.close();
  }
});
```

### 3.1 `startPluginTest(options)` 与 session

`options`：`dir`（必填）、`config`、`store`、`callTimeoutMs`、`nowMs`（见下表）。

session 成员：

| 成员 | 说明 |
| --- | --- |
| `plugin` | `{ id, state, err, path, manifest, capabilities }`；加载失败会 reject 并带明确原因。 |
| `call(hook, args?, opts?)` | 单参数 hook；`opts.accountId` 走 `CallForAccount`。 |
| `callMulti(hook, argsArray, opts?)` | 位置展开参数；数组里的 `null` 保留为 JS `null`。 |
| `callStream(req, body, opts?)` | 走生产 `Host.CallStream`，返回 `ir.Event[]`。 |
| `storeAccountGet/Set/List/Delete(key?, value?, prefix?, accountId?)` / `storePluginGet/Set/List/Delete` / `storeSecretsGet/Set/Delete` | 内存 store 三命名空间读写，与插件内 `host.store.account/plugin/secrets` 同形。 |
| `configGet(key)` / `configSet(key, value)` | 注入配置读写。 |
| `clockSet(ms)` / `clockAdvance(ms)` | 控制注入时钟。 |
| `logs()` | 宿主捕获日志条目（`level`、`msg`、`attrs`）。 |
| `close()` | `shutdown` 并等待进程退出。 |

任何 CLI 层错误都会 reject `Error`，`message` 是明确原因，`code` 是协议错误码
（`hook_error`、`stream_error`、`load_error`、`invalid_params` 等）。

### 3.2 假上游 `startFakeUpstream(handler)`

```js
const upstream = await startFakeUpstream(async (req) => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: { ok: true, echo: req.body },
}));
```

- 监听 `127.0.0.1:0`（随机端口），`url` 形如 `http://127.0.0.1:<port>`。
- `requests` 记录每个到达的请求 `{ method, url, headers, body }`，可断言 URL、
  方法、头和上传 body。
- handler 可 async，返回 `{ status, headers, body }`：
  - `body` 为 string 或 Buffer 时原样发送；
  - `body` 为普通对象/数组时自动 JSON 序列化，未设置 `content-type` 时补
    `application/json`；
  - handler 抛异常时返回 500 JSON。
- `await upstream.close()` 会关闭 server 和 keep-alive 连接，测试结束务必调用。

插件通过 `host.http.fetch` 或转发链路真实请求 `upstream.url`；由于测试模式
打开了 `AllowInternal`，即使 manifest 的 `allowedHosts` 没有列出这个随机端口
也能访问本地目标。不要用公网地址；所有假上游都用 `127.0.0.1`。

## 4. 测试模式注入语义

### 4.1 配置（config）

- `startPluginTest({ config: { key: value } })` 注入扁平配置表；
- `host.config.get(key)` 与 session 的 `configSet(key, value)` 读同一张表；
- 值为任意 JSON，GET 返回同形 JS 值，缺失返回 `null`；
- 插件加载后修改配置，下一次 `host.config.get` 立即生效。

### 4.2 存储（store）
- 内存实现（不落盘），与生产侧同构的三命名空间；
- `startPluginTest({ store: { account: { [accountId]: { [key]: value } }, plugin: { [key]: value }, secrets: { [key]: value } } })` 预置；
- 插件里的 `host.store.account.*` 按当前 hook 绑定的 `accountId` 取作用域（`call` / `callMulti` 的 `opts.accountId` 决定绑定，不传为 `""`），`host.store.plugin.*` 按插件作用域，`host.store.secrets.*` 按 `key` 读凭据行，三者互不串扰；`account`/`plugin` 的 `set` 支持同步 updater 读-改-写；
- session 的 `storeAccountGet/Set/List/Delete`、`storePluginGet/Set/List/Delete`、`storeSecretsGet/Set/Delete` 直接读写同一内存 store，缺失返回 `null`，JSON 值透明往返。

### 4.3 时钟（clock）

- `HostOptions.Now` 可注入；运行器注入可控时钟，`host.now()` 走它；
- `startPluginTest({ nowMs })` 设初值，`clockSet(ms)` 定死当前时间，
  `clockAdvance(ms)` 前进；
- 未设置固定时钟时跟随真实墙上时钟；
- **`host.sleep(ms)` 仍然是真实计时**，不会被注入时钟加速：它受当前 hook 调用
  时限与 context 取消约束，超限/取消会 reject，运行时不复用；
- 运行器不安装全局 `setTimeout`/`setInterval`，插件唯一等待入口是
  `host.sleep`。

## 5. CLI 协议（NDJSON）

插件作者一般只用 SDK；排查或自己写其他语言测试时可以直接驱动 CLI：
stdin/stdout 每行一个 JSON，stderr 给人看。

```text
请求  {"id": <any>, "method": "<name>", "params": {...}}
成功  {"id": <any>, "ok": true, "result": <any>}
失败  {"id": <any>, "ok": false, "error": {"code": "...", "message": "..."}}
```

| 方法 | params | result / 说明 |
| --- | --- | --- |
| `load` | `{dir, config?, store?, callTimeoutMs?, nowMs?}` | `{plugin:{id,state,err,path,manifest,capabilities}}`。`store` 形状 `{account?: {[accountId]: {key: value}}, plugin?: {key: value}, secrets?: {key: value}}`，与 `host.store.account/plugin/secrets` 三命名空间同形。目录缺失返回 `ok:false`（`load_error`）；编译/加载失败如实返回 `state:"failed"` 与 `err`。 |
| `call` | `{hook, accountId?, args?, multiArgs?, pluginId?}` | 原样 JSON。有 `multiArgs`（数组）走 `CallMulti` 并保留 `null`；否则有 `accountId` 走 `CallForAccount`；否则 `Call`。`args` 省略=不传参，显式 `null`=传 JS `null`。 |
| `callStream` | `{req, body, accountId?, pluginId?}` | `{events:[...]}`（`ir.Event` 的 JSON）。`req` 是 JSON 值；若为 JSON 字符串则按 JSON 解析。`body` 是字符串，宿主按 SSE/逐行规则分帧，EOF 调 `onStreamEnd`。 |
| `store.account.get` / `store.account.set` / `store.account.list` / `store.account.delete` | get/set/delete: `{accountId, key[, value]}`；list: `{accountId, prefix}` | get 直接是 JSON 值，缺失 `null`；set 返回写入值；list 返回排序后的 keys；delete 返回 bool。 |
| `store.plugin.get` / `store.plugin.set` / `store.plugin.list` / `store.plugin.delete` | get/set/delete: `{key[, value]}`；list: `{prefix}` | 同上（插件级作用域）。 |
| `store.secrets.get` / `store.secrets.set` / `store.secrets.delete` | get/delete: `{key}`；set: `{key, value, kind?}` | 同上（按 key 全局寻址，set 写入 null 即删除该行）。 |
| `config.get` | `{key}` | 直接是 JSON 值，缺失 `null`。 |
| `config.set` | `{key, value}` | 返回写入值。 |
| `clock.set` | `{nowMs}` | `{nowMs}`。 |
| `clock.advance` | `{ms}` | `{nowMs}`。 |
| `logs` | `{}` | `{entries:[{timeMs, level, msg, attrs}]}`。 |
| `shutdown` | `{}` | 清理临时目录并退出；stdin EOF 同样清理退出。 |

同一进程可以多次 `load` 不同插件目录：默认操作最近一次 `load` 的插件，也可用可选的
`pluginId` 指定已加载的插件；config/store/clock 是会话级注入状态（多次 `load` 的
config/store 合并，clock 保持当前值，除非该次 `load` 传了 `nowMs`）。

错误码：`bad_request`（不是合法 JSON 请求）、`invalid_params`、
`method_not_found`、`load_error`、`hook_error`、`stream_error`、
`store_error`、`not_loaded`、`internal_error`。

流式路径说明：`forwardStream(req, frame, emit)` 每个上游帧调用一次；SSE
`data:` 前缀由宿主剥掉，空行/其他 SSE 字段跳过，其余行原样作为帧；body 到
EOF 后宿主调用插件可选的 `onStreamEnd(req, emit)` 让有状态插件冲出持有的尾巴；
`emit` 的事件必须是 `ir.Event` JSON 形状（例如 `{"Kind":1,"Text":"..."}`）。

## 6. 生产行为与限制

- **等待**：只有 `host.sleep(ms)`；参数必须是非负有限数字，超过当前调用剩余
  时限直接拒绝（错误信息含 `超出调用时限`）；等待期间 context 取消/超时 reject，
  该运行时被丢弃，后续调用编译新运行时。没有 `globalThis.setTimeout` /
  `setInterval`，不要探测或兜底这些全局。
- **调用时限**：默认 30s，可用 `callTimeoutMs` 调整；超时会中断 moejs 运行时。
  登录轮询应按方案 §2.3 一次 `poll` 只等一个 `pollIntervalMs` 并返回一轮状态。
- **IO 能力**：插件只能通过 `host` 原语（`http.fetch`、`store`、`config`、
  `log`、`crypto`、`now`、`sleep`、`uuid`、`stream.emit`）；没有
  `process`/`fs`/`require`/Node 标准库。`http.fetch` 有 8 MiB 请求/响应体上限、
  手写重定向校验与 SSRF 限制；生产默认只有 https 且受 `allowedHosts` 约束，
  测试模式只额外放开本地回环/私网。
- **错误契约**：hook JS 抛错、promise reject、未决 promise、超时都会变成
  `ok:false` + 明确 message（`ErrHookPending` 等）；流式事件形状错误不会静默丢
  弃。`callStream` 中如果 `emit` 收到非法 `ir.Event` 会立即失败。
- **配置/存储注入范围**：只在测试运行器里可注入；生产里 store 落库、
  config 来自平台配置，clock 是真实时间。
- **数据隔离**：运行器只创建并删除自己的临时目录，不读写默认数据目录，不会
  触达生产账号/会话；每个测试进程的 store/config/clock 都是独立内存状态。
- **没有假的 `setTimeout`**：不要用 `setTimeout`/`sleep` 以外的方式造异步，也
  不要在插件里依赖 Node 事件循环定时器。

## 7. 在宿主仓库里运行

```bash
# 1) 构建运行器（仓库统一 CGO_ENABLED=0）
cd go
CGO_ENABLED=0 go build -o bin/agentfacade-plugin-test ./cmd/agentfacade-plugin-test

# 2) 运行器 / 运行时 Go 契约测试（临时合成插件，不碰真实 plugins/<id>）
FACADE_DATA_DIR=$(mktemp -d) CGO_ENABLED=0 go test -count=1 ./cmd/agentfacade-plugin-test ./internal/pluginrt

# 3) SDK 端到端冒烟（会 spawn 运行器 + 本地假上游）
cd ..
node --test tools/plugin-test-sdk/test/sdk.test.mjs
```

插件仓库里：

```bash
# 指向宿主发布的运行器二进制（或放在 PATH / 用 go/bin fallback）
AGENTFACADE_PLUGIN_TEST_BIN=/path/to/agentfacade-plugin-test npm test
# 即 package.json 的 "test": "node --test test/*.e2e.mjs"
```

## 8. 门禁与 CI 分工

- 插件仓库：每个 `plugins/<id>/` 自己的 `npm test`（`node --test test/*.e2e.mjs`）
  跑真实运行时 e2e。本地可用 `mise run test:plugins` 一次跑全部，或进入插件目录
  直接 `AGENTFACADE_PLUGIN_TEST_BIN=... npm test`。
- 宿主仓库：
  - `mise run check:go` → `go vet ./...` + `go test ./...`（宿主运行时/契约测试；
    合成插件只写临时目录，不引用真实 `plugins/<id>`，不保留厂商行为断言）。
  - `mise run check:plugins` → `test:plugins`（所有插件自己的 e2e）+
    `test:plugin:sdk`（SDK 冒烟）+ `test:plugins:wiring`（每个插件目录都有
    README/package.json/test/*.e2e.mjs、无旧桩测试、无跨插件相对 import、宿主 Go
    测试不引用真实 `plugins/`）。
  - `mise run check` 已包含这两组；`mise run verify` 按 diff 选组：
    `plugins/**` / `tools/plugin-test-sdk/**` → `check:plugins`，`go/**` → `check:go`。
- 后续 CI 按插件目录触发对应插件测试。
