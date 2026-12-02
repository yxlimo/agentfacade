# 流程用例归位（be-core-deliver）

时间：本次会话。范围：test/e2e/**、test/account/**、test/upstream/**、test/admin/**。未改 lib/**、mise.toml、test/shared/**。

## 映射表

| 旧 | 新 | 依据 |
| --- | --- | --- |
| test/route/session.ts | 并入 test/account/session.ts（尾部追加两节） | lib/account/session.ts 是一个模块，writeSession/readSession/markSessionDead 与 refreshSessionFlow 同属一文件 |
| test/route/session-map.ts | test/upstream/upstream-session.ts | 主体 lib/upstream/upstream-session.ts，路径镜像 |
| test/route/upstream-cooldown.ts | test/e2e/upstream-cooldown.ts | 断言钉「setCooldown/health-cache 快照 → 面板读到什么 → 模型目标机器词」的因果，跨 lib/route/cooldown.ts、lib/core/health-cache.ts、lib/admin/service.ts、lib/admin/models.ts 四个模块，属整流程 |
| test/admin/admin-regression.ts | test/e2e/proxy-endpoints.ts | 起网关 + 假上游，走公开代理端点的整流程 |
| test/admin/config-restart.ts | test/e2e/config-restart.ts | 起网关改配置 + 重启的整流程 |
| test/admin/catalog-parity.ts | test/e2e/catalog-parity.ts | 起网关比面板与根路由两边的数 |

## 未搬（无权限，报告给拥有者）

- test/catalog/aggregate-error.ts → 目标 test/e2e/aggregate-error.ts（20 条断言）
- test/catalog/aggregate-usage.ts → 目标 test/e2e/aggregate-usage.ts（21 条断言）

两者都在 test/catalog/**，本角色无写权限，未建副本以免出现两份重复。

## mise 任务改名清单（mise.toml 本角色不可改）

| 任务 | 旧 run | 新 run |
| --- | --- | --- |
| test:session | test/route/session.ts | test/account/session.ts（与 test:account:session 同文件，建议合并任务或改名 test:account:session:write） |
| test:session-map | test/route/session-map.ts | test/upstream/upstream-session.ts（建议改名 test:upstream:session） |
| test:upstream:cooldown | test/route/upstream-cooldown.ts | test/e2e/upstream-cooldown.ts |
| test:admin:regression | test/admin/admin-regression.ts | test/e2e/proxy-endpoints.ts（建议改名 test:e2e:proxy-endpoints） |
| test:config | test/admin/config-restart.ts | test/e2e/config-restart.ts（建议改名 test:e2e:config-restart） |
| test:catalog-parity | test/admin/catalog-parity.ts | test/e2e/catalog-parity.ts（建议改名 test:e2e:catalog-parity） |
| test:aggregate:error | test/catalog/aggregate-error.ts | test/e2e/aggregate-error.ts（由 catalog 拥有者搬后改） |
| test:aggregate:usage | test/catalog/aggregate-usage.ts | test/e2e/aggregate-usage.ts（由 catalog 拥有者搬后改） |

## 对账与直跑

断言标签多重集：每个旧文件 vs 新文件 missing 0 / extra 0（含合并的 session.ts）。直跑（FACADE_DATA_DIR=/tmp/e2e2 node --experimental-strip-types）：
- test/account/session.ts pass=41 fail=0（35+6）
- test/upstream/upstream-session.ts pass=9 fail=0
- test/e2e/upstream-cooldown.ts pass=48 fail=0
- test/e2e/proxy-endpoints.ts pass=50 fail=0
- test/e2e/config-restart.ts pass=76 fail=0
- test/e2e/catalog-parity.ts pass=22 fail=0
- mise run typecheck 通过
