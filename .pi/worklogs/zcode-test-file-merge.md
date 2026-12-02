# test/zcode 的用例按模块归并（2026-11-30）

## 改了什么

- `test/zcode/auth.ts` = 旧的 `auth.ts`（到期时间换算，5 条）+ 旧的 `auth-session.ts`（会话有效性，14 条）→ 19 条
- `test/zcode/transport.ts` = 旧的 `transport.ts`（请求头与 body，42 条）+ 旧的 `transport-upstream-log.ts`（上游拒了之后的日志，47 条）→ 89 条
- 删掉 `test/zcode/auth-session.ts`、`test/zcode/transport-upstream-log.ts`
- `test/zcode/zcode-retry.ts` 不并入，文件头补了归属说明：它验的是跨模块链路（`lib/zcode/transport.ts` 留状态 → `lib/router/provider-selection.ts` 分类 → `lib/router/upstreams/policy.ts` 决定重试），主体不在 transport.ts 里

## 数据目录

合并后每个文件只 `mkdtemp` 一次：`auth.ts` 用 `zcode-auth-`，`transport.ts` 用 `zcode-transport-`。
`transport.ts` 的 lib 导入全走动态 import —— 静态 import 先于模块体跑，那时数据目录与假上游地址都还没定下来。

## 结果

- `FACADE_DATA_DIR=/tmp/zc2 node --experimental-strip-types test/zcode/auth.ts` → pass=19 fail=0
- `FACADE_DATA_DIR=/tmp/zc2 node --experimental-strip-types test/zcode/transport.ts` → pass=109 fail=0
  （109 = 头那半 62 条 + 日志那半 47 条：头的 OFFICIAL 名单是一个 23 项的循环，旧文件也是这么算的）
- `mise run test:zcode:retry` → pass=27 fail=0（未并入，仅补文件头）
- `mise run typecheck` → 通过

## 反证

- 把 `logged.length === 500` 改成 501 → transport.ts 报 `FAIL the body is cut at 500 characters`（pass=108 fail=1）
- 把 `expiresAtMs(aSecond) === aSecond * 1000` 改成 `=== aSecond`、把 `status.expiresAt === ""` 改成 `!== ""` → auth.ts 报 2 条 FAIL（pass=17 fail=2）
- 断言名的多重集与旧两文件合并前完全一致（脚本比对：missing 空、extra 空）

## 待主代理处理：mise 改名清单

mise.toml 里 zcode 的任务指向的还是上一轮的旧文件名，需要改成：

| 任务 | 现在指向 | 应改为 |
| --- | --- | --- |
| `test:zcode` | `test/zcode/zcode.ts` | `test/zcode/auth.ts` |
| `test:zcode:headers` | `test/zcode/zcode-headers.ts` | `test/zcode/transport.ts` |
| `test:zcode:upstream-log` | `test/zcode/zcode-upstream-log.ts` | 删掉（内容已并入 transport.ts） |
| `test:zcode:session` | `test/zcode/zcode-session.ts` | 删掉（内容已并入 auth.ts） |
| `test:zcode:rewrite` | `test/zcode/zcode-rewrite.ts` | 已是 `test/zcode/rewrite.ts`，无需动 |
| `test:zcode:retry` | `test/zcode/zcode-retry.ts` | 无需动 |

`[tasks.test]` 与 `[tasks."check:kinds"]` 的 depends 里要一并去掉 `test:zcode:upstream-log` 与 `test:zcode:session`。

## 顺带发现（未改，超出本单范围）

- `test/core/zcode-system.ts` 与 `test/e2e/zcode-rewrite.ts` 的注释里还写着 `test/zcode/zcode-headers.ts`，路径已不存在
- `test/zcode/auto-claim.ts` 与 `test/zcode/claim-manual.ts` 都 import 了 `lib/zcode/claim.ts`（前者只用了一个常量），主模块不同，但严格说仍有重叠
