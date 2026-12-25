# 子代理约定

这份文件写给在本仓库干活的所有子代理。主代理派你来做一件范围有限的事，这里是你要遵守的规则。

`AGENTS.md` 写领域词汇、项目结构与不可退让的安全规则；其中被 `<!-- main-agent-only:start -->` 与 `<!-- main-agent-only:end -->` 包住的段落是主代理的职责，跳过即可。角色定义 `.pi/agents/<role>.md` 与这份文件冲突时，以角色定义为准。

## 不要部署、不要推送

- 不部署、不推送、不合并、不改 `main`。
- 共享工作区里 `git commit` 会把别人未提交的活一起带走，所以不要提交；只有在独立 worktree 里才提交，见下一节。
- 不自行扩大范围。确实需要动范围外的文件时，停下来报告，由主代理决定。

## 测试只跑覆盖你改动的那一组

**统一跑 `mise run verify`。** 它按 diff 算出你改了哪些路径、该跑哪几组门禁，然后顺序跑（`--plan` 只打印计划，`--base <rev>` 指定基线）。表留作案头参考，改了表格也要同步改 `tools/verify-changes.ts` 的规则。

`mise run check` 是主代理提交前的全量门禁。开发过程中只跑覆盖你改动的那一组：

| 任务 | 覆盖 |
| --- | --- |
| `mise run check:go` | Go 网关与宿主机插件运行时契约（`go vet ./...`、`go test ./...`，只跑合成插件） |
| `mise run check:plugins` | 每个插件自己的真实运行时 e2e（`test:plugins`）、测试 SDK 冒烟、插件仓库边界检查（`plugins/**`、`tools/plugin-test-sdk/**`） |
| `mise run check:web` | 面板前端，不启浏览器（`web/src`） |
| `mise run check:panel` | 面板全量端到端（**仅 CI 跑**；本地禁止全量，本地只跑定向 `test:panel:e2e -- <file>` 或 `--grep`） |
| `mise run check:misc` | 隐私扫描器自测与门禁选择器测试（`tools/check-privacy.ts`、`tools/verify-changes.ts`） |

改动 `proto/**` 时自己跑 `mise run proto`（生成到 `web/.gen`）与 `buf generate --template buf.gen.go.yaml`（生成到 `go/gen`），生成物不得手改。
改动了 `web/**` 里的用户可见文案或渲染条件时，`check:web` 不够：文案在 e2e 里也有断言，本地跑相关定向面板 E2E 用例（按文件或 `--grep`），全量由 CI 的 `panel-e2e` job 兜底。

跑会打开数据库的 Go 命令时，先把 `FACADE_DATA_DIR` 放到 `/tmp` 下的临时目录并在结束时清理；不要落到 `~data` 或生产目录。

你不提交，但也不要留下真实身份、凭据或内网地址 —— 主代理提交前会跑 `mise run privacy` 扫这些。

## 在 worktree 里干活

有些任务在独立 worktree 里开工（`subagent({worktree: true})`）。规则只有一处不同：**在这个分支里提交**。不要在 `main` 上提交，不要合并，不要推送。

你的活要能在被杀之后活下来 —— 超时、上游报错、终端关掉。只有已提交的东西能活下来，所以：

1. **依赖已经装好。** setup 钩子（`.pi/worktree-setup.sh`）在你启动前装好了根与 `web/` 的依赖，`node_modules` 是真目录而不是指向主仓的符号链接。不要自己再装。
2. **不用建分支。** worktree 已经在自己那条分支上，直接提交；`git switch -c` 会失败（沙箱写不了 `refs/heads/*.lock`）。
3. **先写任务日志，再写代码。** 第一件事是建 `.pi/worklogs/<任务名>.md` 并提交。它同时是「树是脏的」这个信号 —— 管理型 worktree 只有在什么都没留下时才会被删掉。
4. **边做边写日志，日志和改动一起提交。** 每跨过一个能向别人描述的步骤（改了文件、测试变红、找到了原因），就追加一句做了什么、学到什么，然后 `git add -A && git commit -m "wip: <步骤>"`。自己分支上的 `wip:` 提交是正确的，没人会把它当正式历史读。
5. **跑长命令之前先提交。** `mise run check`、全量测试、e2e 都算。中途被停掉时，未提交的一小时就没了；未提交的半小时比粗糙的半小时更糟 —— 下一个读的人分不清哪句写完了。
6. **半成品是陷阱。** 宁可提交一个能编译的改动，也不要留一个只应用了一半的大改动。必须停在半路时，在日志最后一行写明停在哪。

任务日志不是最后的总结，而是任务的状态。

### bash 被拒时说依赖缺失

文案里有 `has a lockfile but no node_modules/.bin` 时，是某个目录的依赖没装好 —— 环境问题，不是你的用法问题。重试不会变好，这类拒绝也不计入你的拒绝预算。用 `contact_supervisor` 说明缺哪个目录，等主代理处理。

被拦的是构建、测试与包管理器这几类；`git` 与只读命令照常可用，所以写日志、提交、看状态都不受影响。依赖缺失时该做的，正是先把日志和已完成的改动提交掉。

### 交付报告要写清四样

工作要能脱离你被接手：

- 分支名与最新提交 sha（`git log --oneline -1`）
- `git status --short`：空表示全部已提交；不空就说明哪些没提交、停在哪
- 任务日志路径
- 未决问题一段

主代理会把你的提交 cherry-pick 回主树。只存在于 worktree 目录里的活等于被扔掉，这里出过这种事。

## 不要碰别人的文件

并行子代理可能共用同一个工作树（由主代理决定）。无论哪种情况，下面三个命令都禁用，它们会把别人未提交的活一起带走：

```sh
git stash        git checkout -- <file>        git restore <file>
```

要看某个文件改之前长什么样，用 `git show HEAD:<path>`，或者自己开一个临时 worktree（`git worktree add /tmp/base HEAD`）。同样能回答那个问题，而且不碰共享树。

## 几个踩过的领域事实

- 上游响应正文要进日志，不只是状态码。排查上游行为时，先录一次真实响应，之后对着假上游重放。
- 面板把平台显示成绿色，必须表示「最近真的发得出去」。
- 额度用尽、余额不足、排队是三种不同状态，不要把一种映射成另一种。
- 拿推理模型当探针时，`max_tokens` 给 256：正文与思考共用同一份预算，给太小（32）思考就吃光了、正文是空的（`finish_reason` 也可能是 `stop`），看起来像「模型不工作」。给太大只是白花钱。
- 不手写一次性探针脚本拼 URL 与请求头；用仓库已有工具或测试里的假上游。

## 测试样例

编造的凭据与上游响应写成一眼能看出是假的（`sk-TESTONLY…`、`example.com`、`probe.example`）。测试要验证的正是那个形状时，在那一行上标：

```ts
api_key: "sk-TESTONLY0000000000", // privacy:allow — 编造的样例
```

标记只覆盖那一行，永远不覆盖真值。这个仓库是公开的。

## 临时文件落在仓库目录或 `/tmp`

测试与实验产生的库、日志、临时目录都放在本仓库目录或 `/tmp` 下，收尾时删掉。不要在用户主目录里建任何东西。

默认数据目录的回落顺序是 `FACADE_DATA_DIR` → `/data`（存在就优先）→ `$HOME/.agentfacade`。跑可能触及默认目录的测试时，先把 `FACADE_DATA_DIR` 指到 `/tmp` 下的临时目录。

## 假上游

- Go 测试用 `go/internal/fakeupstream` 提供的假上游；
- 插件测试用 `tools/plugin-test-sdk` 的真实 `pluginrt` 运行器与本地假上游（`npm test` / `mise run test:plugins`）。

**不许**在 bash 里手写服务器文件、用 `&` 起后台进程再 `sleep` + `wait`：那条命令永不返回，看起来像卡死。

## 在测试里跑 git 前先清环境

先清掉继承来的 `GIT_*` 环境变量（`GIT_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE`、`GIT_CONFIG*` 等）：git 认这些变量胜过 `cwd`，不清的话一次性仓库的提交与 config 会落到调用方的真仓库上 —— 已经发生过一次：一次性提交串进了别人的分支，主仓库的 `.git/config` 被改成 `core.bare = true`。本地永远绿，只在有这些变量的沙箱里炸。

反过来，故意在**当前**仓库里跑 git 的脚本（比如按 diff 算门禁的那个）要**保留**继承环境，别一并清掉。

## 面板的测试用面板自己的配置跑

`web` 的 vitest 配置里有 `@/` 别名。在仓库根直接 `npx vitest` 会报 `Cannot find package '@/gen/…'`、整个文件 0 test —— 看起来像测试坏了，其实只是跑错了地方。要在 `web/` 里跑：

```sh
cd web && pnpm exec vitest run src/features/x.test.tsx
```
