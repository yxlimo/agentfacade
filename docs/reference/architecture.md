# 分层与平台模块

写给两种人：要往下加一家平台的，和要判断「这段逻辑该住哪一层」的。

一句话：**一个平台有哪些能力，是这家平台自己在 `lib/<vendor>/index.ts` 里声明的；谁把这些能力接到各个运行时，是组合根 `lib/runtime/platform-modules.ts` 逐行登记的。**除此之外不该有第二张清单。

读这份文档不需要先读实现。要动手时去的模板文件都在第 3 节逐条列出。

---

## 0. 三条硬规矩，和跑什么会红

| # | 规矩 | 判据在 | 会让你红的命令 |
| --- | --- | --- | --- |
| 1 | 通用层不点厂商名，能力只从登记表读 | `test/runtime/platform-modules.ts` 的「能力位：从登记表里读，不另起清单」 | `mise run test:runtime:platform-modules` |
| 2 | 响应层与更低的楼层不引 `lib/admin` | `test/runtime/platform-modules.ts` 的「响应层与更低的楼层都不引 admin」 | `mise run test:runtime:platform-modules` |
| 3 | 插件契约只许 `import type` | `test/upstream/platform-plugin.ts` 的「登记表是叶子：求值期不引任何东西」 | `mise run test:upstream:platform-plugin` |
三条都实测过：按「反例」改一处，命令立刻红，还原后回到全绿（见第 2 节每条的「反证」）。改 `lib/kinds/**` 与 `lib/<vendor>/**` 时，这两个任务都被 `mise run check:kinds` 收着。

---

## 1. 分层图

### 1.1 读法

下面每个目录一行。「值引」是从代码里量出来的**今天真实存在的值依赖**（`import {…} from "../x/…"`，`rg` 逐目录统计）；「类型引」是只走 `import type` 的边，求值期不存在，不算耦合。

「禁引」不是凭印象写的：凡是被用例扫到的，写命令会红；没被扫到的，单独标出来（第 5 节）。

### 1.2 目录表

| 目录 | 一句话职责 | 值引（今天） | 禁引（判据） |
| --- | --- | --- | --- |
| `lib/core` | 谁都要用的纯函数与共用判定：错误信封与机器码、日志脱敏、额度插件契约、公共 HTTP、凭据 id 算法 | `account` `dialect` `platform` `upstream` | `admin`（扫）、`router`（扫）、`store`（扫）、`system`（扫）；**主题边界**：凡是「某个业务主语的状态/顺序/契约」都不进这里 —— 见 §4 的判据 |
| `lib/dialect` | 两种对外方言：请求/响应/流的转换与 JSON 值 | `account` `core` | `admin`（扫） |
| `lib/store` | SQLite：表结构、迁移、用量与清洗 | `core` `dialect` | `admin`（扫） |
| `lib/system` | 设置解析、头模板、头注入、头透传、会话 id、客户端 key、API key 前门 | `core` `store` `upstream` | `admin`（扫）、`route`（扫） |
| `lib/platform` | 平台行与平台状态：多租户、区域、启用、恢复时间、模板、额度三分、计划窗口、健康快照形状、钉住的账号 | `account` `catalog` `core` `dialect` `route` `store` `system` `upstream` | `admin`（扫）；读 `account` 只许读「账号事实」（凭据/会话状态），不写 |
| `lib/account` | 账号与凭据：读取、轮换、会话、登录流登记、死会话表、auth.log、token 掩码 | `core` `dialect` `platform` `store` `system` `upstream` | `admin`（扫） |
| `lib/upstream` | 上游这一层：种类登记表（含 `kindOf`/`registerKind`）、插件契约与扩展点登记表、开放平台目录、插件凭据 | `catalog` `core` `dialect` `platform` `store` | `account`/`router` 只能类型引；`admin`（扫） |
| `lib/route` | 一次请求的纯净部分：识别 agent、冷却计时 | `store` `system` | `admin`（扫） |
| `lib/router` | 响应层：选号、降级、转发、投递、HTTP 装配 | 除 `admin` 外几乎全部（含 `runtime` `workbuddy` `zcode`） | `admin`（扫） |
| `lib/catalog` | 模型目录：聚合、覆盖、可见性、计费口径 | `dialect` `store` | `admin`（扫）、`upstream`（扫） |
| `lib/runtime` | 组合根与跨平台跑腿：平台登记、健康轮询、周期定时、额度行、权益、控制台 | 全部（含 `admin`） | 无（这一层允许引 admin） |
| `lib/kinds` | 两种没有厂商目录的开放平台（`openai`、`anthropic`）与跨平台共享的判定 | `account` `core` `platform` `store` `upstream` | `admin`（扫）；不许值引任何厂商目录（四家的 kind 已各归各家） |
| `lib/admin` | 管理 API 的门面与面板视图装配 | `core` `gen` `platform` `router` `runtime` `store` `system` `upstream` `zcode` + `kinds` | 无；但定义（错误码、头模板、凭据读取）应放低层，别在这里新增可被下层复用的定义 |
| `lib/gen` | 生成物（`mise run proto` 产出） | — | 手改一律不算 |
| `lib/minimax` `lib/qoder` `lib/workbuddy` `lib/zcode` | 模拟客户端：kind、凭据、健康、启动登录、定时活、请求重建、模型 | `account` `core` `platform` `store` `system` `upstream` + `kinds` | 模块文件与能力实现件：`router` `route` `admin` `catalog`（扫） |
| `lib/sensenova` `lib/intern-ai` `lib/tokenrhythm` | 开放平台：登录链、额度插件、模型、设置 | `account` `catalog` `core` `dialect` `platform` `store` `system` `upstream` | 同上（这三个目录的 `index.ts` 也扫） |
| `lib/qiniu` `lib/xinghuo` | 只有额度插件 / 什么都没有，靠平台行 | `core` `platform` `upstream` / `core` `store` | 同上（扫） |

`lib/<vendor>/` 里的 **transport 类文件**（`qoder/transport.ts`、`workbuddy/transport.ts`、`sensenova/transport.ts`、`intern-ai/transport.ts`）今天值引 `lib/router`：它们在重建客户端请求。这一条不在用例里（见第 5 节）。

### 1.3 形状

```
             lib/admin  ── 门面（可引所有人，别人不许引它）
                 │
             lib/runtime ── 组合根 + 跨平台跑腿（唯一一处知道"有哪些平台"）
              ╱   │   ╲
      lib/router  lib/catalog   lib/platform   lib/account
        │  ╲        │             │              │
   lib/route  lib/dialect ───────┴──── lib/store │
        ╲       │                 ╱              │
          lib/core  ←──── lib/system  ←──────────┘
              │
        lib/upstream ── 登记表（只类型引上层，求值期是叶子）
              │
   lib/kinds ── lib/<vendor>/ ── 声明 + 能力实现件
```

三层纪律，从上往下：

- **`lib/runtime` 是唯一知道「有哪些平台」的地方。** 它把每家平台的插件按序 apply；除了它的 `register(...)` 那十几行，全仓库不该有第二张平台清单。
- **`lib/upstream/platform-plugin.ts` 是插件契约，也是叶子。** 想读「有哪些平台」就引它；想「让登记发生」就引组合根（或 `lib/kinds/index.ts` 这个门面）。它自己在求值期不引任何值。
- **`lib/<vendor>/` 是声明加登记，不是接线。** 插件对象导出数据与 `apply(ctx)`；行为在 `apply` 里往扩展点表登记。需要上层的能力（转发要路由的请求上下文、登录后要刷目录）由组合根补两处，见 §2.5。
---

## 2. 三条硬规矩

### 规矩一：通用层不点厂商名
**要求**：谁想问「哪几家会转发 / 谁能登录 / 谁有额度插件」，只能问登记表，不能自己写表或 `switch (kind)`。原先散在四处的清单与两处 `switch` 已经删掉：平台名单的入口是插件的几个查询（`platformPluginOf`、`platformPluginOfKind`、`platformPlugins`，都在 `lib/upstream/platform-plugin.ts`），能力的入口是扩展点表的读法（`forwardOf`、`healthOf`、`credentialOf`、`startupEntries`、`periodicJobs`、`catalogRefreshOf`，都在 `lib/upstream/plugin-registries.ts`）。

**判据**：`test/runtime/platform-modules.ts` 的「能力位：从登记表里读，不另起清单」一节，逐能力位钉住今天的名单：

- 会转发的是六家（四家模拟客户端 + 两家开放平台）
- 会写健康快照的四家、面板上试凭据的四家、启动自己登录的三家、定时器上有活的只有 ZCode
- 四家模拟客户端的 `deliver` 必须**是**厂商目录里那件实现（比引用，不是比有没有）：适配器住在 `lib/<vendor>/deliver.ts`，由每家自己的 `apply` 经 `ctx.forward` 登记
- 两家开放平台的 `deliver` 比形状：都挂上、不是同一个函数挂两次、都是单对象签名
- 健康/凭据/会话三格必须**是**厂商目录里那件实现（比引用）

**反证**：把 `lib/zcode/index.ts` 里 `apply` 的 `ctx.forward(toZcode)` 那行删掉，`mise run test:runtime:platform-modules` 红两条——「会转发的是六家」的名单少了 zcode，「四家模拟客户端的转发适配器都在转发表里」报 `["zcode"]`。还原后 60 项全绿。换句话说：**少登记一家 → 请求掉进「这个 kind 没有登记转发」，而用例在名单上先红。**

**为什么按这一层钉**：比名单更弱的断言（"deliver 至少存在"）会在"两家挂同一个适配器"时放行；比名单更严的断言（比闭包相等）在两开放平台那里比不了——它们是工厂现造的闭包，所以只比形状。
### 规矩二：响应层与更低的楼层不引 `lib/admin`

**要求**：管理 API 是被调用方，不是被依赖方。错误信封与机器码词表在 `lib/core/result.ts`，头模板在 `lib/system/header-templates.ts`，凭据读取件在 `lib/account/credentials.ts`，平台状态判定在 `lib/platform/`——这些是**定义**，它们曾经住在 `lib/admin/` 里，于是路由"为了选号"要认管理接口长什么样。

**判据**：`test/runtime/platform-modules.ts` 的「响应层与更低的楼层都不引 admin」一节：

- 扫 **11 个目录**：`lib/router` `lib/core` `lib/route` `lib/kinds` `lib/upstream` `lib/platform` `lib/catalog` `lib/account` `lib/system` `lib/store` `lib/dialect`（按目录扫，不按文件列——搬家后文件会挪，列文件只护住当时那几个）
- 按**语句**拼边，不按行看：多行 `import` 的 specifier 在 `} from "…"` 那一行，按行判会漏整条边
- 判据是「跨目录」+「specifier 里含 `/admin/`」，不是"路径里有 `/admin/`"，否则 `lib/core/x.ts → ../admin/y.ts` 这条最该拦的边反而不算
- 生成物不算边：`lib/gen/agentfacade/admin/v1/` 里的 `admin` 是协议命名空间
- 扫描面先自检（文件数 > 50），目录改名导致"零命中"时不许假装绿
- 账本 `KNOWN_ADMIN_EDGES` 已清空，且只许存在这一份（别处再写同名常量等于给闸门开后门）

**反证**：往 `lib/router/handle/call.ts` 加一条值引 `../../admin/token.ts`，`mise run test:runtime:platform-modules` 红一条，报出「文件 + specifier + 值/类型」。还原后全绿。

**边界**：`lib/runtime` 不在 11 个目录里，它引 `lib/admin` 是允许的——它是接线层。反过来 `lib/admin/http.ts` 转出 `lib/runtime/console.ts`，两者互相引是设计（`admin` 是门面）。

### 规矩三：平台模块登记表只许 `import type`
**要求**：`lib/upstream/platform-plugin.ts` 是插件契约，扩展点登记表 `lib/upstream/plugin-registries.ts` 从它取类型。契约里能力位的**类型**来自调用它们的那几层（转发要路由的请求上下文、健康槽要账号行、登录要结论类型）。类型在求值期被擦掉，所以契约在求值期是叶子：谁引它都不会把应用图拖起来。这就是"读登记表"与"触发登记"能分开的前提。

**判据**：两个用例各扫一遍同一个文件——

- `test/upstream/platform-plugin.ts`「登记表是叶子」：有 import（否则判据空转）、**每一条都以 `import type ` 开头**、出处只来自能力位那几个类型（外加 `koa`）、不引组合根；再加一条实证：只引契约时 `platformPlugins()` 是空的（任何副作用 import 混进来立刻红）
- `test/runtime/platform-modules.ts`「契约只引类型，一个值 import 都没有」
**反证**：把契约里一条 `import type X from "…"` 改成 `import { type X } from "…"`（出处不变），`mise run test:upstream:platform-plugin` 红「登记表的每一条 import 都是 import type」；`mise run test:runtime:platform-modules` 同时红「契约只引类型」。还原后两边全绿。

**连带的守则**（都有用例，只是不单列为规矩）：

- 平台插件文件不做登记副作用：不许自己 `registerKind` / `registerLoginFlow` / `registerQuotaPlugin` / `registerPlatformPlugin`，也不许引组合根（用例「九个插件文件都不做登记（只是声明）」）
- 登记推迟到第一次查询：模块图里有环，求值期登记会读到半成品。用例用**独立子进程**钉住五种"先求值某个声明文件、再引组合根"的顺序（`test/runtime/platform-modules.ts` 的「先 import 声明文件、再 import 组合根」一节）；顺序只在独立进程里复现，所以每条都开子进程


### 2.5 插件这一层：规格与行为

一个平台的「是什么」和「做什么」分开：

- **规格**（`PlatformPlugin`，`lib/upstream/platform-plugin.ts`）：数据，只有 `id` / `kind?` / `configGroups?`。星火那样什么都不带的平台，也要有这份声明——没有它，面板上那一行就不存在。
- **行为**（`apply(ctx)`）：往 `lib/upstream/plugin-registries.ts` 的**扩展点表**登记。十个扩展点里，`kind` 与 `configGroups` 是插件身上的数据，其余八张是表：forward / login / quota / health / credential / startup(会话登录) / job / catalogRefresh。

**为什么行为不放进规格对象**：apply 抛错时，填进表里的每一项都能被撤回（账本逆向回放），插件身上那份字段撤不掉。状态必须跟着表走，`kind` 那一格就特意查 `kindOf()` 才算「登记过」。

**账本**：一次 `apply` 登记的每一项都记进这一家的账本；apply 中途抛错，`disposePlugin` 按逆序撤回、记下 `why`、**别家照常登记**——一家坏了不拖垮启动。

**缺件不是错误**：没给 `forward` 的平台照样列在面板上，只是接不了请求；没给 health 的平台只是没人写它的快照。所以状态单独挂在 `Upstream.plugin`（`PluginStatus`：`registered[]` / `missing[]` / `state` / `why`），与 `UpstreamState`（账号层的可用性）分开；`registered`/`missing` 每次从表里现算，撤回一条立刻反映，没有第二份名单。

**面板只对两件事出声**（`web/src/features/upstreams/plugin-badge.tsx`）：`state: "failed"`（红，显示 `why` 原话）与缺 `forward`（黄）——其余缺项不显示。因为登记表里没有任何插件十项全齐，按缺项点数会让每行常年挂黄标，真警告跟着被稀释；额度插件有没有由 `quota_plugin_id` 那一格单独说。

**判据**：`mise run test:upstream:plugin-registries`（表与账本：登记进表、同钥匙抛错、apply 抛错整家撤回、disposePlugin 撤干净）、`mise run test:admin:upstreams:views`（平台行的 plugin 与 `pluginStatus(id)` 逐字段一致、缺件名字都是真扩展点）。

**反证**：把 `test/upstream/plugin-registries.ts`「apply 抛错：撤回这一家」那家的 `throw new Error("boom")` 摘掉，`mise run test:upstream:plugin-registries` 红四条（state 不是 failed、转发表没撤、kind 没撤、onDispose 没跑）。还原后 26 项全绿。

## 3. 新增一个平台要做什么

以 SenseNova 为例（走 `kind: "openai"` 的平台行，有登录链 + 额度插件）。它是最省事的形状；要全套能力时看括号里的模板。

### 第 0 步：先定形状

平台分两类，决定你要写多少：

- **自带 kind 的模拟客户端**（Minimax、Qoder、WorkBuddy、ZCode）：kind 归你写，请求按客户端指纹重建，健康与凭据探测都是你的活 → 模板 `lib/minimax/index.ts`（能力位最全的一家）
- **开放平台**（SenseNova、InternAI、TokenRhythm、七牛、星火）：kind 是 `openai`；地址、密钥、目录都是用户在面板建的行 → 模板 `lib/sensenova/index.ts`；什么都不带就照 `lib/xinghuo/index.ts`（只有一个 `id`）

### 第 1 步：能力实现件，住在自己目录

| 能力位 | 实现什么 | 模板文件 |
| --- | --- | --- |
| `refreshHealth` | 快照里你那一桶写成什么样、结论怎么来 | `lib/minimax/health.ts`（另 `lib/zcode/health.ts` 有 `settle`：一轮问不出、拿到时就记下的东西） |
| `credential` | 面板上"试一下 / 刷新一下"问的是什么 | `lib/minimax/credential.ts` |
| `ensureSession` | 启动时没有会话就自己登录、日志里怎么描述 | `lib/minimax/session.ts` |
| `periodicJobs` | 定时器上属于你的那几步 | `lib/zcode/jobs.ts` |
| `quotaPlugin` | 额度怎么探测（只回状态、视图、恢复时间、消息） | `lib/sensenova/quota-plugin.ts` + `lib/sensenova/quota-plugin-id.ts` |
| `loginFlow` | 登录链本身 | `lib/sensenova/auth/flow.ts`、`lib/intern-ai/login-flow.ts` |

这些文件都不许引 `router` / `route` / `admin` / `catalog`（用例扫 12 个已知文件；新加的照同样规矩写）。

### 第 2 步：声明件 `lib/<vendor>/index.ts`
导出插件对象：规格（`id` / `kind?` / `configGroups?`，用 getter——模块之间成环，求值期读邻居导出会撞成 `ReferenceError`，`lib/upstream/platform-plugin.ts` 顶部记了两次 TDZ 的事故）加一个 `apply(ctx)`，行为在 `apply` 里登记：

- 模拟客户端四家的转发适配器必须住在**自己目录**的 `lib/<vendor>/deliver.ts`（qoder 是 `lib/qoder/deliver/`），在 `apply` 里 `ctx.forward(toXxx)` 自己登记——不许放回 `lib/router/upstreams/`，那边已经有「没有厂商 deliver 文件」的闸门
- 其余按需：`ctx.login` / `ctx.health` / `ctx.credential` / `ctx.startup` / `ctx.job` / `ctx.quota`（额度插件单独一份 id，见第 1 步的 quotaPlugin）

模板：`lib/sensenova/index.ts`（登录链 + 额度）、`lib/zcode/index.ts`（kind + 登录 + 健康 + 凭据 + 转发 + 定时，能力最全的一家）、`lib/xinghuo/index.ts`（只有 `id` 的空壳）。

### 第 3 步：kind（只有自带 kind 的平台做）

写 `lib/kinds/<vendor>.ts`（模板 `lib/kinds/zcode.ts`：模型清单、地址、请求怎么重建），在模块里 `get kind()` 给出去。模块文件可以引 `kinds`，反过来 `kinds` 引厂商目录的模型工具函数——这是环，靠 getter 破。

开放平台不用写：`lib/kinds/openai.ts`、`lib/kinds/anthropic.ts` 已经覆盖，靠平台行区分。

### 第 4 步：模型目录

厂商自己的模型清单放 `lib/<vendor>/models.ts`（模板 `lib/sensenova/models.ts`），再在 `lib/catalog/catalog-models.ts` 里接一行——那是"一个平台名 → 它的模型"的唯一读口（战役步 4 收的口）。

### 第 5 步：设置项

`lib/<vendor>/config-group.ts`（前缀 → 面板分组）+ `lib/<vendor>/config.ts`，然后在 `lib/system/config.ts` 的 `configGroups` 里展开一行（模板 `lib/sensenova/config-group.ts`）。**这是唯一一处"必须动别人文件"的登记**，而且是有意保留的：设置要在组合之前就能解析，所以那份展开保持显式数据。

### 第 6 步：登记到组合根（必须）

`lib/runtime/platform-modules.ts` 加一行 `register(() => xxxPlugin)`，一行一个平台、顺序可读。组合根只补两样上层能力（都走同一个 ctx 与同一本账本，撤回与状态一视同仁）：

- `dialectForward`（只有两家开放平台）：openai / anthropic 是核心的两个方言，没有厂商目录，转发实现住在方言那层（`lib/router/upstreams/open-platform.ts`），由组合根挂上——这是终态，不是欠账
- `afterLogin`：会话之后要跑的事（权益、WorkBuddy 的目录刷新）读 router 的缓存，厂商文件不许引 router，所以由组合根代跑

**厂商插件不许用 `dialectForward`**：自己的适配器必须在自己目录、经 `ctx.forward` 登记——留在响应层的适配器正是这次收口清掉的东西。除此之外平台文件不引 router，router 也不回引平台文件，交点只在组合根这一行。
### 第 7 步：面板顺序


要固定位置就加进 `lib/upstream/platform-plugin.ts` 的 `PLATFORM_ORDER`；不加就排在已列出的六家之后，按登记先后（排序是稳定的）。这份顺序是数据不是副作用：登记顺序不再决定展示顺序。

### 第 8 步：用例（不做这一步，能力位等于没接线）

| 加在哪 | 钉什么 | 模板 / 现状 |
| --- | --- | --- |
| `test/runtime/platform-modules.ts` | 模块名单数组、各能力位的名单数组、`kind`/`loginFlow`/`quotaPlugin` 都真的落进了对应登记表 | 文件里每一节都是现成的一行 |
| `test/upstream/platform-plugin.ts` | 若你的能力位引入了新的类型出处，加进 `ALLOWED` | 同上 |
| `test/<vendor>/*.ts` | 这家自己的行为（探测解析、登录、额度） | `test/sensenova/quota-plugin.ts`、`test/kinds/qoder.ts`（探针形状） |
| `mise.toml` | 新用例写成 `test:<vendor>:<x>` 任务，并挂进 `check:kinds` | 不挂就是孤儿：`mise run test:tools:wiring` 会红 |
| `tools/verify-changes.ts` | 新增目录时，路径→门禁的映射 | 用 `mise run verify --plan` 自己看一眼 |

不用改：`web/**`（面板按 kind 走登录流与凭据表单）、`lib/admin/**`（凭据与健康按模块取，不认厂商名）。

---

## 4. 这段逻辑该住哪一层

从问题倒推，按顺序问：

1. **只有这一家平台知道的事**（它的地址、它的指纹、它的额度怎么解析、它的登录怎么走）→ `lib/<vendor>/`，并在 `lib/<vendor>/index.ts` 声明成一个能力位
2. **跨平台跑的同一件事**（健康轮询、定时器、登录后动作、额度行快照）→ `lib/runtime/`
3. **平台行/账号行的状态与选择**（启用、权重、冷却、恢复时间、多租户）→ `lib/platform/`（账号凭据在 `lib/account/`）
4. **一次请求的编排**（选号、降级、转发、投递、帧与背压）→ `lib/router/`；请求里纯净的部分（识别 agent、会话 id、冷却计时）→ `lib/route/`
5. **纯数据与纯函数，谁都可能要**（错误信封、机器码词表、JSON 值、日志脱敏、凭据 id）→ `lib/core/`。注意：`core` 今天**不是**最底层（它值引 `account`/`dialect`/`platform`/`upstream` 四个目录），所以"下沉到 core"不等于"放在依赖最底部"，它只保证"不欠 admin、不欠 router、不欠 store、不欠 system"
6. **面板与管理 API 的形状**（视图装配、协议编解码、鉴权）→ `lib/admin/`，只做门面；能被下层复用的**定义**不许新增在这里
7. **设置项** → `lib/<vendor>/config-group.ts` + `lib/system/config.ts` 展开一行（战役例外，见第 3 节第 5 步）

### 4.1 判据：这个概念的主语是谁

「两边都要用」**不是**落点判据 —— 它只说引用者多，没说这件事属于谁。先问主语：

| 主语 | 家 | 在这一轮被搬错过的东西 |
| --- | --- | --- |
| 一次请求/一次响应 | `lib/router`、`lib/route` | 「客户端走了」（搬到过 `core`） |
| 一个平台行的状态 | `lib/platform` | 健康快照、钉住的账号、面板顺序（`PLATFORM_ORDER` 是 admin 的） |
| 一个账号的凭据 | `lib/account` | 死会话表、`auth.log`、token 掩码 |
| 上游种类的契约 | `lib/upstream` | 种类登记表 |
| 面板不摆什么/怎么摆 | `lib/admin` | `selectableKinds` |

搬错之后依赖图会更好看（边更少），知识却仍在原处 —— 那是把错误藏进图里。**允许留双向依赖**：留的时候在被引那一侧的文件头写清「谁在读我、为什么读」。今天的双向对里，`admin ⇄ runtime` 与 `router ⇄ runtime` 是装配关系，`account ⇄ platform` 是「判定账号能不能用要读账号事实」，`platform ⇄ upstream` 是「平台行 ↔ 种类契约互相查」——三者都是设计使然。

已经搬过、别搬回去的几个：

| 形状 | 现在的家 |
| --- | --- |
| 错误信封与机器码词表 | `lib/core/result.ts` |
| 凭据不可用（`AuthError`） | `lib/core/auth-error.ts` |
| 客户端走了（`ClientGoneError`） | `lib/router/deliver/context.ts`（主语是一次响应；厂商 transport 反向引它，见 §4.1） |
| 头模板 | `lib/system/header-templates.ts` |
| 凭据读取件 | `lib/account/credentials.ts` |
| 平台状态判定（含"额度算不算用尽"） | `lib/platform/platform-state.ts` + `lib/platform/quota-state.ts` |
| 健康快照的形状与读法 | `lib/platform/health-snapshot.ts` |
| 健康快照的刷新与额度行 | `lib/runtime/health.ts`、`lib/runtime/quota-rows.ts`；每家的行形状在 `lib/<vendor>/health.ts` |
| 权益跑腿 | `lib/runtime/benefits.ts` |
| 定时活 | `lib/runtime/periodic.ts`（谁有什么活由 `periodicJobs` 能力位说） |
| 凭据 id 算法 | `lib/core/credential-ids.ts`（纯字符串；store 拼 id 也要用它） |
| 客户端的 API key 前门 | `lib/system/api-keys.ts` |
| 额度插件字段的读写 | `lib/upstream/plugin-credentials.ts` |
| 头的透传（deny-list） | `lib/system/forward-headers.ts` |
| 会话 id 的读取与映射 | `lib/system/session-id.ts` |
| 额度三分与探测结论的处理 | `lib/platform/quota-state.ts` |
| 四家模拟客户端的 kind | `lib/<vendor>/kind.ts`（kind 读的全是这家的东西，所以对象体属于厂商目录，`lib/kinds/` 只留没有厂商目录的两种开放平台与跨平台共享件） |
| 设置分组声明 | `lib/<vendor>/config-group.ts`，由 `PlatformPlugin.configGroups` 带上；`lib/system/config.ts` 只在查询时收集 |
| 请求 id / 账号 id 的头名 | `lib/upstream/request-id.ts` |
| 六家的目录翻译（代码表 → 目录形状） | `lib/<vendor>/models.ts`；`lib/catalog/` 只留目录的形状与纯读法 |
| 种类登记表（`kindOf` / `registerKind` / `ALL`） | `lib/upstream/kind-registry.ts` + 契约在 `lib/upstream/provider-kinds.ts` |
| 死会话表、`auth.log`、token 掩码 | `lib/account/dead-sessions.ts`、`lib/account/auth-log.ts`、`lib/account/token-fingerprint.ts` |
| 被钉住的账号与余额排序 | `lib/platform/pins.ts`、`lib/platform/balance-order.ts` |
| 面板上能选哪几种、按什么顺序 | `lib/admin/service/platform-kinds.ts`（`PLATFORM_ORDER` 仍住在 `lib/upstream/platform-plugin.ts`，因为它是插件登记表的顺序） |

---
