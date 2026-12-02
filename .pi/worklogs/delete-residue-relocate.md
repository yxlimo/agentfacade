# test/platform/platform-delete-residue.ts 的归位结果

源文件已删（原文件名不对应任何 lib 模块：`lib/platform/platform-delete-residue.ts` 不存在）。
21 条断言的去处：

## 原地已有的（9 条，不动）

| 断言 | 已有落点 |
| --- | --- |
| 平台建得起来 / 另一个平台建得起来 | test/platform/open-platforms.ts（「开放平台加得进去」） |
| 账号加得起来 | test/platform/open-platform-admin.ts（第 4 节「删平台」） |
| 凭据写进去了 / 凭据有一行 | test/platform/open-platform-admin.ts |
| 平台删得掉 | test/platform/open-platform-admin.ts |
| 凭据没了 | test/platform/open-platform-admin.ts |
| 删不存在的平台会说不存在（不是崩） | test/platform/open-platform-admin.ts（PLATFORM_NOT_FOUND + 状态码 NotFound） |

## 补上的（12 条，各归各的主体）

| 断言 | 落点 | 文件 |
| --- | --- | --- |
| 人工条目写得进去 | lib/catalog/model-overrides.ts | test/catalog/model-overrides.ts |
| 库里有一行 | 同上 | 同上 |
| 读得回来 | 同上 | 同上 |
| 另一个平台的人工条目写得进去 | 同上 | 同上 |
| 清一个没有行的平台不报错 | 同上 | 同上 |
| 人工元数据没了 | lib/admin/service/platforms.ts | test/admin/service/platforms.ts（新建） |
| 面板读回来是空的 | 同上 | 同上 |
| 重建之后人工条目是空的 | 同上 | 同上 |
| 别的平台的人工条目还在 | 同上 | 同上 |
| 别人的条目没被动 | 同上 | 同上 |
| 会话映射没了 | 同上（删平台时的级联） | 同上 |
| 会话映射写进去了 | lib/upstream/upstream-session.ts | test/upstream/upstream-session.ts |

## 门禁

- `mise.toml` 里原来的 `test:platform:delete` 任务由主代理摘掉（源文件已不存在）。
- 新文件 `test/admin/service/platforms.ts` **还没有 mise 任务**：需要主代理加一条
  （例如 `test:admin:service:platforms` → `node --experimental-strip-types test/admin/service/platforms.ts`），
  并挂进 `check:admin` 的 depends，否则这 6 条不在门禁里。
- `test/catalog/model-overrides.ts` 走 `test:catalog:model-overrides`，
  `test/upstream/upstream-session.ts` 走 `test:session-map`，两者都在门禁里。
