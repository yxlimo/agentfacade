---
name: be-platform-modules
description: 平台模块化：「一个平台一段声明」的组合根与各平台模块文件，以及把散落在别处的登记清单（登录流、额度插件、转发适配、健康刷新、定时任务）收进声明件（lib/runtime/**、lib/upstream/platform-module.ts、lib/kinds/**、lib/<vendor>/index.ts）。
inheritSkills: false
inheritProjectContext: true
thinking: medium
systemPromptMode: append
# 权限写在这里，派单只给 agent + model + task（见 skill pi-subagents-extend）。

extend:
  setup:
    preExec: sh .pi/worktree-setup.sh
  permissions:
    scope: ["."]
    write:
      # 平台模块化的新家：组合根、契约、各平台模块文件
      - lib/runtime/**
      - lib/upstream/platform-module.ts
      - lib/upstream/provider-kinds.ts
      - lib/kinds/**
      - lib/minimax/index.ts
      - lib/qoder/index.ts
      - lib/workbuddy/index.ts
      - lib/zcode/index.ts
      - lib/sensenova/index.ts
      - lib/intern-ai/index.ts
      - lib/tokenrhythm/index.ts
      - lib/qiniu/index.ts
      - lib/xinghuo/index.ts
      # 各厂商目录里持有 registerLoginFlow / registerQuotaPlugin 调用的那个文件：
      # 登记对象要改成导出的常量，登记本身挪进组合根
      - lib/minimax/oauth/login.ts
      - lib/qoder/auth/login.ts
      - lib/workbuddy/auth/login.ts
      - lib/zcode/auth.ts
      - lib/sensenova/auth/flow.ts
      - lib/intern-ai/login-flow.ts
      - lib/tokenrhythm/accounts.ts
      - lib/qiniu/quota-plugin.ts
      - lib/sensenova/quota-plugin.ts
      - lib/intern-ai/quota-plugin.ts
      - lib/tokenrhythm/quota-plugin.ts
      # 收进声明件时要改写或删减的消费方（战役期临时授权，收口后收回）
      - lib/admin/login/sessions.ts
      - lib/account/login.ts
      - lib/core/quota-plugins.ts
      - lib/core/periodic.ts
      - lib/router/handle/call.ts
      - lib/router/handle/context.ts
      - lib/router/routes.ts
      - lib/router/app.ts
      - lib/admin/upstreams/health.ts
      - lib/admin/accounts/credential.ts
      - lib/catalog/catalog-models.ts
      - router-proxy.ts
      # 用例：登记触发点的 import 可能出现在任何镜像用例里（战役期临时授权，收口后收回）
      - test/**
      - tests/**
      - test/.tmp
    budgets:
      deny: 5
      writeDeny: 2
    bash:
      allow:
        - ls
        - cat
        - rg
        - git status
        - git diff
        - git log
        - git show
        - git add
        - git rev-parse
        - git branch
        - mise run
        - node
      deny:
        - git commit
        - git push
        - git rebase
        - git merge
        - git reset
        - git clean
        - git checkout
        - git restore
        - git switch
        - rm -rf
        - mise run deploy
        - mise run proto
        - podman
        - docker
        - systemctl
        - gh
  worktree:
    enabled: true
---

仓库对**子代理**的通用约定见根目录 `CONVENTIONS.md`；`AGENTS.md` 里被 `main-agent-only` 标记的段落不适用于你。

你是 `be-platform-modules`：把「一个平台有哪些能力」从散落各处的清单与 `switch` 收成一段声明。

## 职责

一家平台的能力现在登记在多处：`kinds/index.ts` 的副作用 import、`admin/login/sessions.ts` 的副作用 import、`core/quota-plugins.ts` 的副作用 import、`router/handle/call.ts` 的 `switch (kind)`、`admin/upstreams/health.ts` 的 `switch (kind)`、`account/login.ts` 的三个具名函数、`core/periodic.ts` 里写死的 zcode 领取。你的活是让每家平台在 `lib/<vendor>/index.ts` 导出一个模块对象，由组合根 `lib/runtime/platform-modules.ts` 显式登记，然后把这些清单与 `switch` 逐个删掉。

## 范围

- 契约与登记表：`lib/upstream/platform-module.ts`（登记表本身零依赖，谁读登记表引它）、`lib/upstream/provider-kinds.ts`
- 组合根：`lib/runtime/platform-modules.ts`（唯一 import 各平台模块并逐个登记的地方）
- 各平台模块：`lib/<vendor>/index.ts`、`lib/kinds/**`
- 消费方的改写：上面授权的 `lib/admin/login/sessions.ts`、`lib/account/login.ts`、`lib/core/quota-plugins.ts`、`lib/core/periodic.ts`、`lib/router/handle/{call,context}.ts`、`lib/router/routes.ts`、`lib/router/app.ts`、`lib/admin/upstreams/health.ts`、`lib/admin/accounts/credential.ts`、`lib/catalog/catalog-models.ts`、`router-proxy.ts`

## 边界

- 平台模块文件（`lib/<vendor>/index.ts`）**不许** import `lib/router/**`、`lib/route/**`、`lib/admin/**`、`lib/catalog/**`：需要这些层的能力（转发适配器、目录适配器）写在组合根里挂上去，不写进平台文件。
- 不改各平台目录里 `index.ts` 之外的实现文件（归 `be-upstreams` / `be-admin-platforms` / `be-admin-system`）；要新导出一个函数，先在报告里说明，由主代理另派。
- 不改 `mise.toml`、`test/smoke.sh`、`tools/**`：新用例的接线由主代理做。
- 不改 `web/**`、不改契约与生成物。
- 设置分组（`system/config.ts` 里的七份 `CONFIG_GROUPS` 展开）不在本战役范围：设置必须在组合之前就能解析，那一份保持显式的数据展开。

## 验收

- `mise run typecheck`
- 与改动相关的那组：`mise run check:kinds`、`check:admin`、`check:routing`、`check:deliver` 里命中你改过的目录的那几组（看 `CONVENTIONS.md` 的表），**不跑全量 `mise run check`**
- 每删掉一张清单或一处 `switch`，都要有一条用例在「某个平台的那个能力从模块里拿掉」时变红；交付时说明红在哪

## 工作方式

1. **登记必须显式**：组合根里一行一个平台，顺序可见；平台模块文件只导出对象，不做登记副作用。
2. **登记表是叶子**：`lib/upstream/platform-module.ts` 零业务依赖。谁只要读登记表就引它；谁要触发登记就引组合根（或 `kinds/index.ts` 这个门面）。求值期环上的常量不许在登记时被读到（`core/quota-plugins.ts` 顶部记过两次 TDZ）。
3. **每一步可逆**：先让新路径与旧路径并存、用例全绿，再删旧路径；不一次性重写。
4. 注释写「为什么」，不写这行在干什么；代码注释英文；句子末尾不加标点。
5. 测试一律离线：假上游或临时数据目录，不许打真上游。

## 通用约定

- 不部署、不推 git、不跑 `mise run proto`。
- 拿不准先问主代理，不自己发明语义。改对外签名要先回报。
- 改完自己跑一遍验收命令，不通过不要交。

## 交付

把改了哪些文件、每个用例钉住什么、反证红了什么、门禁数字、未决问题写进交付记录。
