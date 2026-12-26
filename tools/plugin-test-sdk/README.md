# agentfacade-plugin-test-sdk

AgentFacade 插件测试 SDK（方案：插件运行时验证 P1）。它驱动宿主仓库提供的
`agentfacade-plugin-test` 运行器，让插件在自己的仓库里用**生产插件运行时**跑
e2e：插件代码始终在 Go 宿主进程的 moejs 运行时里执行，Node 只负责测试编排
和断言。

- 只依赖 Node 内置模块（`node:child_process`、`node:http`、`node:fs`、
  `node:path`、`node:url`），不 import 宿主源码，也没有第三方依赖。
- 插件测试不使用手写 host 桩，也不把插件源码 import 进 Node。

## 快速开始

```js
// test/e2e.mjs（插件仓库里）
import assert from "node:assert/strict";
import { test } from "node:test";
import { startPluginTest, startFakeUpstream } from "agentfacade-plugin-test-sdk";

test("loginFlow.poll 一轮返回 pending，第二轮 approved", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.url === "/device/token") {
      return { status: 200, body: { access_token: "fake-access", token_type: "Bearer" } };
    }
    return { status: 404, body: { error: "not_found" } };
  });

  const session = await startPluginTest({
    dir: process.cwd(), // 插件仓库根，index.js 所在目录
    config: { baseUrl: upstream.url },
    nowMs: 1700000000000,
  });

  try {
    const plugin = session.plugin; // { id, state, err, path, manifest, capabilities }
    assert.equal(plugin.state, "active");

    const begin = await session.call("loginFlow.begin", {});
    assert.equal(begin.state, "pending");

    const polled = await session.callMulti("loginFlow.poll", [null, { accountId: "acct-1" }, begin.ticket], {
      accountId: "acct-1",
    });
    assert.equal(polled.state, "pending");

    const upstreamReq = upstream.requests[0];
    assert.equal(upstreamReq.method, "POST");
    assert.equal(upstreamReq.url, "/device/token");
  } finally {
    await session.close();
    await upstream.close();
  }
});
```

插件仓库的 `package.json`：

```json
{
  "name": "agentfacade-plugin-example",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test test/*.e2e.mjs"
  },
  "devDependencies": {
    "agentfacade-plugin-test-sdk": "^0.1.0"
  }
}
```

在宿主仓库根运行时由 pnpm workspace 把 `agentfacade-plugin-test-sdk` 本地链接给
每个插件；独立插件仓库安装发布包。再把环境变量 `AGENTFACADE_PLUGIN_TEST_BIN`
指向宿主发布的 `agentfacade-plugin-test` 二进制：

```bash
AGENTFACADE_PLUGIN_TEST_BIN=/path/to/agentfacade-plugin-test npm test
```

## CLI 解析顺序

`startPluginTest` 按以下顺序找运行器：

1. 环境变量 `AGENTFACADE_PLUGIN_TEST_BIN` 指向的可执行文件（文件不存在会立刻报清晰错误）；
2. SDK 相对仓库根的 `go/bin/agentfacade-plugin-test`；
3. fallback：`go run ./cmd/agentfacade-plugin-test`（cwd 为仓库的 `go/` 目录）。

在这里仓库里可以提前构建产物避免每次 `go run`：

```bash
cd go
CGO_ENABLED=0 go build -o bin/agentfacade-plugin-test ./cmd/agentfacade-plugin-test
```

> 本仓库的 Go 门禁统一使用 `CGO_ENABLED=0`（不需要 C 编译器）；SDK 的
> `go run` fallback 在未设置 `CGO_ENABLED` 时也会默认置为 `0`。

## API

### `startPluginTest(options)`

启动运行器进程并完成 `load`，返回 session。

`options`：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `dir` | string（必填） | 插件目录。相对路径按当前进程 cwd 解析成绝对路径后传给运行器。 |
| `config` | object | 注入 `host.config.get` 的配置，扁平 `{ key: value }`。 |
| `store` | object | 预置内存 store（与 `host.store.account/plugin/secrets` 同形）：`{ account?: { [accountId]: { [key]: value } }, plugin?: { [key]: value }, secrets?: { [key]: value } }`。 |
| `callTimeoutMs` | number | 单次 hook 调用/加载的超时（毫秒），默认宿主 30s。 |
| `nowMs` | number | 注入时钟初始值（epoch ms）。 |

返回的 session：

| 成员 | 说明 |
| --- | --- |
| `plugin` | `{ id, state, err, path, manifest, capabilities }`。加载失败（state failed / 非 active）时 `startPluginTest` 直接 reject。 |
| `pid` | 运行器子进程 pid（便于确认退出）。 |
| `call(hook, args?, opts?)` | 调用单参数 hook；`args` 省略时不传参数，`null` 会作为 JS `null` 传入。`opts.accountId` 走 `CallForAccount`；`opts.pluginId` 可选。 |
| `callMulti(hook, argsArray, opts?)` | 按位置展开参数（`argsArray` 必须为数组，`null` 保留为 JS `null`），走 `Host.CallMulti`；`hook === "handle"` 时按 `handle(ctx, call)` 契约走 `callHandle`，返回 `{status, headers, body}`。 |
| `storeAccountGet(key, accountId?)` / `storeAccountSet(key, value, accountId?)` / `storeAccountList(prefix?, accountId?)` / `storeAccountDelete(key, accountId?)` | 账号级内存 store 读写：get 缺失返回 `null`，set 返回写入值，list 返回排序 keys，delete 返回 bool。 |
| `storePluginGet(key)` / `storePluginSet(key, value)` / `storePluginList(prefix?)` / `storePluginDelete(key)` | 插件级内存 store 读写，同上。 |
| `storeSecretsGet(key)` / `storeSecretsSet(key, value, kind?)` / `storeSecretsDelete(key)` | 按 key 全局寻址的 secrets 内存 store 读写，同上（set 写入 `null` 删除该行）。 |
| `configGet(key)` / `configSet(key, value)` | 读/写注入配置。 |
| `clockSet(ms)` / `clockAdvance(ms)` | 控制注入时钟；返回 `{ nowMs }`。`host.sleep` 仍是真实计时。 |
| `logs()` | 宿主捕获日志数组，每条至少含 `level`、`msg`，并尽量保留 `attrs`。 |
| `close()` | 发 `shutdown`，等待运行器进程退出；可重复调用。 |

任何 CLI 错误（`ok:false`）都会 reject 一个 `Error`：`message` 是运行器的
明确错误信息，`code` 保留协议错误码（如 `hook_error`、`stream_error`、
`load_error`）。

### `startFakeUpstream(handler)`

用 `node:http` 在 `127.0.0.1:0` 起一个本地假上游，返回：

```js
{ url, port, requests, close() }
```

- `requests`：按到达顺序记录 `{ method, url, headers, body }`；`url` 是请求路径
  + query（如 `/device/token`），`body` 是 utf8 字符串。
- `handler(entry)` 可 async，`entry` 与 `requests` 里的记录同形；返回
  `{ status?, headers?, body? }`：
  - `body` 是 string：按 utf8 发送；
  - `body` 是 Buffer：原样发送；
  - `body` 是其他对象/数组：JSON 序列化，若未显式给 `content-type` 则默认
    `application/json`；
  - handler 抛错时返回 500 JSON。
- `close()` 关闭 server 与所有连接（含 keep-alive）。

## 运行 SDK 自身的测试

```bash
node --test tools/plugin-test-sdk/test/sdk.test.mjs
```

测试用临时目录里的合成插件走完 spawn → load → call/callMulti →
store/config → clock → logs → handle/fake upstream → close，并确认没有
残留子进程。

更完整的插件作者文档见 `docs/architecture/plugin-testing.md`。
