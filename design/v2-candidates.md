# 2.0 候选（收集箱）

- 状态：**收集箱 v1（2026-11-17）**，不代表承诺、不排期、未实现
- 用途：P4 是发布工程、引擎语义冻结，所以"看到了但不该现在动"的条目收在这里；等 2.0 真正立提案时，从这里挑
- 与 `design/p4-candidates.md` 的关系：那本是 P4 开工前收的；其中 #2/#3/#4/#5 至今没做，按"仍然有效"并入本表，原文件不再单独排期
- 收条目的口径：**只要改动会碰判定结果、verdict 形状或审计字段，就不进 1.x**。1.x 只加协议、不回改语义
- 证据来源：`design/compare-cc-safety-net.md` v2（2026-11-17）与当日实测；编号 `C-` 开头，方便在提案和测试里引用

| # | 条目 | 来源 / 证据 | 级别 | 为什么不在 1.x 做 |
|---|---|---|---|---|
| C-1 | R1 读 `apply_patch` 的补丁文本（修前补丁写 `~/.dsh` 直接放行） | 2026-11-17 23:41 实测：补丁写 `dsh-guardrails\rules.js` → `review R1 ask self` exit 2；写 `.dsh\guardrails\policy.json` → `allow no rule matched` exit 0。**1.5.1 已落地**：`kit.js` 的 `patchTargets()` 由 R1 与自保护共用，含 `*** Move to:`；契约表新增 4 条、翻牌 1 条 | **已落地（1.5.1）** | 当时判"改的是 R1 band 的判定输入"；后来按"补丁目标=写路径"的最小改法做掉了，没有改 `facts` 形状 |
| C-2 | 残余风险登记表 `docs/residual-risk-registry.json`（id、边界、受影响档位、对应 fixture、裁决来源） | compare §6.1；现状 7 个 `knownGap` 用例只断言"当前放行"，没有 RR id 可反查 | 中 | 文档本身不改判定，但"每个 `knownGap` 必须反查一条 RR、反向也成立"要进 CI 才防退化，属 2.0 的验收体系 |
| C-3 | 每条规则带 `intent`（`hard_stop` / `use_alternative` / `scope_down` / `manual_only` / `stop_and_explain`） | compare §6.2 | 中 | 改变 verdict 的对外形状（卡片末行、`check --json`）；模型换写法重试的问题要靠它，但归属在引擎 |
| C-4 | 运行时 `degraded` 标志 + 审计 `configFallback` 字段 | compare §6.3；现状 `index.js:232-271` 已做"拒载 + `config-invalid` 审计"，`index.js:189` 的 `degraded` 只表示宿主接口缺失 | 中 | 审计字段是协议；先得定义"哪种降级算降级"（非法字段回落后仍生效？只读回落？），否则字段会变成噪音 |
| C-5 | `check --json` 输出 trace（含"看了但没命中"的规则） | compare §6.5；现状只有 `winner` / `reasons` / `facts` | 低 | 纯增量输出，但 trace 形状一旦上线就是事实协议，得一次定对 |
| C-6 | 命令的目标位置语义（`rm -rf .` / `~` / `/` 分档） | compare §5.3；`design/p4-candidates.md` #5 | 未排期（换血级） | R2 从"模式匹配"改成"命令分析"，等于重写 R2 |
| C-7 | 逐 profile 的 fail-open 表（`web`/`desktop`/`acp`/`headless`/`sdk`） | `design/p4-candidates.md` #4 | 低 | 纯文档，但需要先有一次真实的 profile 级加载验证，否则只能转抄宿主代码 |
| C-8 | 项目级策略（可放宽，但每条放宽逐行上报，另配"只准收紧"开关） | `design/p4-candidates.md` #2；compare §6.4 | 未排期 | 现在只有用户域一份策略，没有第二个作用域，做了没人用 |
| C-9 | 规则变更必须先跑 fixture 才落盘 | `design/p4-candidates.md` #3；compare §6.6 | 未排期 | 属工具链；契约表本身还可能变，闸门先跟着漂 |
| C-10 | 会话级静默开关（按 `session.id`，不是按工作区） | [v1.5.3-policy-scope.md](v1.5.3-policy-scope.md) §4-S2（2026-12-01）；宿主已提供 `exec.agent.session.id`（`index.js:367`），dry-run 状态已按会话记（`index.js:508`） | 中（新增能力） | 要新增插件工具、内存状态、强制审批卡与安全评审；1.x 的位置留给"按工作区"的 W2 |
| C-11 | 插件 GUI 设置页：编辑常用策略项、浏览 entries、一键迁移旧键 | 用户 2026-12-01 提出；`docs/DSH-API.md:65` 只说"插件可开自己的面板、不能替换审批卡"，**宿主是否允许插件贡献设置页未验证** | 中 | 先要摸清宿主 UI 接口；任何写入都必须复用 `validate()`、原子写、先备份，且 UI 不得成为绕过 R1 的旁路 |
| C-12 | **可信路径**：白名单根内 DSH 不必逐次审批，但根必须通过系统目录与自保护审查 | 用户 2026-12-01 提出；现状 `quiet` 只允许单文件、单语句、非递归、无通配，见 [v1.5.3-policy-scope.md](v1.5.3-policy-scope.md) §2 | 高（新原语，风险最大） | 要做 realpath / reparse point 解析与系统目录清单；"任意发挥"必须限定为"R2 不再询问"，`critical`/`secrets`/`selfProtect` 仍生效；依赖 Q-1 先落地（多目标取证） |

### C-12 的立项前提（2026-12-01 评估）

方向是对的：目录名白名单（`quiet.paths`）只能表达"这个子目录里的临时文件"，表达不了"这棵树归 DSH 管"。但"任意发挥"这句话必须收窄成五条，否则它会变成绕过整个闸门的新入口：

1. **只降 R2，不降别的**。可信根内 R2 普通 `ask` 不再询问；`critical`（`format`、`rm -rf /`）、`secrets`（命令行里的密钥）、`selfProtect`（插件源码）、R1（`~/.dsh`、`~/.agents`）照旧，且顺序上先判后者。
2. **根本身要过审查**。配置的可信根在加载时做一次 `realpath`：必须是真实目录、不能是 junction/symlink、不能落在 `%SystemRoot%`、`Program Files*`、`ProgramData`、盘符根、UNC 共享根、用户 profile 下的 `.dsh`/`.agents`、插件自身目录之内；也不允许互相嵌套（嵌套时取最内层，或直接拒绝，二选一写进校验）。
3. **每次调用要解析子路径**。只对文本做前缀匹配挡不住"可信根里的 junction 指向 `C:\Windows` 再递归删除"。判定需要 realpath 每个目标（不存在时解析最近的已存在祖先），并确认解析结果仍在可信根内；跨 reparse point 的一律弹卡。
4. **取证要完整**。目标集必须取全（多目标、通配、递归展开），Q-1 与 `-Recurse` 的事实是前置条件；取证不全时按"不确定"弹卡，不按"在根内"放行。
5. **可证伪**。至少四条断言：根内递归删除静默；根内经 junction 指向系统目录的删除弹卡；`format C:` 在根内仍被 `critical` 拒；写 `~/.dsh` 仍被 R1 拦。

工作量 3–5 天，且需要一次独立的安全评审（这一条的风险高于本表其余所有条目）。

## 不在本表里的

- 写命令解析器、`standard/strict/paranoid` 等级、deny-only、12 个 CLI 子命令 + GUI、`rule.json` 双文件配置：`design/compare-cc-safety-net.md` §7 已明确不学，理由是不换血、不造第二套词汇
- 已实现并已验证的条目（如复合命令按最坏动作取 `facts.kind`，P1.9）：不进收集箱，留在各自的发布文档里

## 怎么用这份表

1. **2.0 立项时**先挑 C-1（唯一一条"现在就能复现的漏洞"），再按"改动小、可当场验证"排 C-2 / C-3 / C-4。
2. 每条立项时补三样：**判定在哪一行**、**新契约用例**、**怎么证伪**（一条会从红变绿的断言）。缺任何一样就不算可开工。
3. 这张表只收"想做"，不收"为什么不做"；否决记在各自的比对文档里，不在这里复活。
