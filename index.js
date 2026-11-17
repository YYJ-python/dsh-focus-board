/**
 * Focus Board — a durable, cross-session task ledger for the Harness agent.
 *
 * Why this exists: a long conversation loses the user's original intent, several
 * requests inside one conversation blur into each other, and conclusions reached
 * halfway are forgotten. Memory plugins retrieve text; they do not hold an
 * authoritative list of "what is still open and what is the next step".
 *
 * So this plugin owns a plain JSON board on disk plus two prompt contributions:
 *  - a static rules section (how the agent must keep the board), and
 *  - a dynamic runtime context (the currently open items, rebuilt every step).
 * The `focus` tool is the only writer.
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { Client as SSHClient } from 'ssh2';
import YAML from 'yaml';

const NS = 'dsh-focus-board';
const BOARD_VERSION = 1;
const MAX_ITEMS = 500;
const MAX_NOTES = 8;
const DIGEST_ITEMS = 8;

/** 复核：条目会随代码/文档演进而过期或被间接覆盖，所以每条都有审查时钟 + 产物指纹。 */
const REVIEW_STALE_DAYS = 7;
const REVIEW_DRIFT_MAX = 4;
const DAY_MS = 86400000;

const OPEN_STATUSES = new Set(['open', 'doing', 'blocked']);
// 待定：搁置但没放弃的想法 / 需求（不参与自动调度，不进已收尾）
const PENDING_STATUSES = new Set(['pending']);
const ALL_STATUSES = new Set(['open', 'doing', 'blocked', 'pending', 'done', 'dropped']);
// 插件自己发进对话的提示词标记：新增回答检测靠它区分「人触发的新回答」与「插件催出来的回答」。
const REJUDGE_PROMPT_MARK = '【重新判断】';
const AUTO_PROMPT_MARK = '【自动推进】';

// 全文（7219 字）：只给 `focus brief topic=rules` 与排查用，不再每步注入。
// 2026-11-06 实测每步固定注入 12823 字，这条规则段占 56% —— 「规则每一条提示词都发了」
// （f-263）。现在注入的是下面 RULES_COMPACT：每条规则压成一句可执行的边界，
// 理由与案例留在全文里按需查。
const RULES_FULL = `## 焦点台（Focus Board）
你有一份持久、跨会话的任务账本，工具名 \`focus\`。它不是记忆检索：它是唯一权威的待办与结论清单，用户和你读同一份清单。规则：
1. 用户每提出一个新的请求，**先** \`focus open\`（title=一句话任务名，intent=用户原话要点），再动手；同一请求推进中不要重复 open。
2. 推进时用 \`focus update\`（status=doing）追加 note（进展或半成品结论）与 next（下一步）；一个结论只要还没定稿，就写进 note。
3. 收工用 \`focus close\` 写 conclusion（定稿结论）与 artifact（产出路径）；确认放弃用 \`focus drop\` 写明原因。
4. **答复结尾不要写焦点台摘要**：一行也不要（2026-11-05 望月：完全没必要）。清单在面板、条带上、每步注入的运行时上下文里，聊天里再抄都是噪音。**只有望月明确说「给我看看表」时才贴**，且只贴未收尾的、不超过 8 行。需要提醒卡点时，就在正文里说那一件事（谁在等、等什么），不要为了它再撑一段固定格式的尾巴。
5. 账本里 doing 却多轮无进展的项，主动提醒「收尾还是搁置」，不要静默遗忘。
6. 一个用户请求对应一个 item；琐碎单步操作不记账。
7. **条目会过期**：代码和文档在演进，旧结论随时可能被间接覆盖。所以每条都有复核时钟与产物指纹，标记含义：
   - \`⟳过期Nd\`：超过 ${REVIEW_STALE_DAYS} 天没复核，结论可能已不成立；
   - \`⚠依据已变\`：它登记的产物文件被改过（别人或你自己后来的改动间接覆盖了它）；
   - \`⚠依据丢失\`：登记的产物已不存在。
   见到这些标记，**先核对它是否仍然成立**（读那个文件、看 git log、必要时问望月），再决定推进 / 改写 next / 收尾；核对完调 \`focus review <id>\` 重建基线并重置计时。不要拿旧结论直接往下做。
8. \`focus review\` 时如果产物是相对路径，用 workspace 根作基准；可以在调用时传 \`base\`（绝对路径）明确基准。
9. **一件事往往是一串步骤**：当这个请求有明确阶段（例如 方案→契约→实现→验证→收口），open/update 时用 \`plan\` 传整条链路（\`[{title, state: done|doing|todo|blocked, note}]\`），并用 \`step\` 指明当前处在哪一步。已有的步骤也要写进去，别只写当前这一步，否则面板画不出流程、你自己也会丢上下文。面板按 plan 画步骤链与进度，配 \`intent\`（初衷）与 \`conclusion\`（结论）构成首尾完整的一件事。
10. **一件事也会和另一件事有关系**：阻塞、相关、从属都用 \`links: [{to:'f-6', kind:'blocks'|'relates'|'parent', note}]\` 记下来（整条替换）。面板据此画全局拓扑图，并在每条上显示「阻塞谁 / 被谁阻塞」。确认关系变了就 update 重写，别让它过期成假图。
11. **多数焦点本质是选择题**：要望月拍板的事（方案取舍、现在推还是等、要不要重签令牌），别只写一句 next，用 \`kind:'choice'\` + \`options:[{id,label,note,recommended}]\` 把候选摆出来（推荐项放第一个并标 recommended，最多 5 个）。他在面板上点一下即决策；你也可以用 \`focus decide <id> <option>\` 记录他口头给的选择。
12. **学他的习惯，替他决策**：\`choiceLog\` 累积每次选择。同类选项被反复选中（≥3 次且 ≥75%）后，\`focus auto\` 会自动对安全的题拍板；危险动作（push / 部署 / 删除 / 合并 / 打标签 / 花钱 / force）永远不自动，只列出来等望月。每轮推进前跑一次 \`focus auto\` 处理积压选择题，并在答复里说明「自动定了哪几条 / 还有哪几条等他」。
13. **项目大纲比你的猜测更可靠**：每步注入的 \`[项目大纲]\` 段来自工作区的 \`docs/项目大纲.md\`（缺失时兼容 \`AI_GUARD.md\`）。摆 options、写 note、做 auto 时都要对齐它；选项如果源于大纲里的原则或禁区，在 note 里写明「依据大纲：…」。\`focus brief\` 可查看当前读到的大纲。**没有大纲时不要硬猜**：主动引导望月花三分钟建 \`docs/项目大纲.md\`（五段：目标 / 原则 / 禁区 / 当前阶段 / 成功标准），建好再继续。
14. **焦点就是卡点，必须说清卡在谁身上**：每条用 \`stall: 'human'|'machine'|'authorization'|'policy'\` 注明——
    - \`human\`：等望月操作或确认；
    - \`machine\`：等机器跑完（长任务、构建、部署窗口）；
    - \`authorization\`：机器**能做但缺人类授权**（push、生产库写、花钱）；
    - \`policy\`：机器能做但**被 AI 规则或禁区拦住**（要么改规则，要么走 PR review）。
    选择题的每个选项再加 \`executor: 'machine'|'human'|'both'\`，写明这个选型选完之后活由谁干；\`focus auto\` 只替你「做决定」，执行者不是机器时必须在答复里点明「决定已定，执行等你」。收尾表的下一步列也要带卡点主体。
15. **人要执行、而你看不见结果的事，必须留回填位**：把 \`verify\` 标成 \`'blind'\`（机器事后完全查不到，如 Gitee 后台点开关、控制台改配置、线下操作）或 \`'human'\`（可间接核实），并用 \`checklist\` 给 3-5 条**自检项**（不是"好了吗"，而是"旧令牌已吊销 / 新令牌只写进 .env / 已用新令牌推过一次"）。望月在面板上逐项勾选 + 填证据后回填，回填写入 \`verify.result\`，卡点随之解除。
    - \`blind\` 条目**永不自动决策**，也不要在没回填前把结果当成事实；引用时写明「依据你的回填」。
    - 回填为 \`partial\` / \`fail\` 时不要推进状态，先问清哪一步没成。
16. **说清不了就别猜着做**：用户的提示词出现下面四种情况，立刻 \`focus open\` 一条 \`kind:'clarify'\`（标题写「待澄清：…」），并用 \`issues\` 逐条点出**具体哪句有问题、和什么冲突、要他答什么**——不要笼统写「需求不清」，也不要默默挑一个解释往下干：
    - \`vague\` 指意不明：缺主语/缺验收标准/两种常见读法（points 引用他的原话）；
    - \`contradiction\` 前后矛盾：和同一轮前文或历史已定结论冲突（evidence 引用前一句原话或 focus 条目 id）；
    - \`rule\` 撞项目规则：与 AI_GUARD / \`docs/_我.md\` / 契约冲突（evidence 写「AI_GUARD 第 X 条」或文件:行）；
    - \`code\` 撞代码现状：他说「已经有 X」，但代码里没有 / 已被改掉（evidence 写 文件:行 或 commit）。
    澄清题一律 \`stall:'human'\` \`kind:'clarify'\`，并尽量给 \`options\`（每个读法一个候选，推荐项标 recommended），这样他点一下就把意图定死。**在他回答前不要动相关代码**；答复里必须把这几条矛盾/模糊点原样列给他看。
17. **「下一步建议」里凡是需要他动手的，必须同时落成条目**：只要结论是「等你回一句话 / 点一下 / 给个授权 / 填个值」，就在同一步用 \`focus open\`（或 update 已有条目）把它变成有 \`stall\`、有 \`next\` 的焦点——**不许只写在聊天里**。聊天会滚动，账本不会；上一版把「g-1 改回永久」写在建议里没落账，条目一收尾这件事就消失了（2026-11-03 望月指出）。
18. **收尾不等于删除**：\`focus close\` / \`drop\` 只是把它从未收尾清单移走，它必须仍然能在面板「已收尾」里翻到（结论、时间、产物）。以后凡是说「已完成」的事，都要假定用户某天会回来查它。
19. **「重新判断」两个阶段都能用，而且都不许原地复用**：用户对一条焦点点「重新判断」时，要拿它的**初衷 + 过程（note/plan）+ 当前结论**，去对**当下的**代码与文档重新判一遍——(a) 未收尾的：仍按原样推进（只回一句「判断：仍按原样推进」+ 你核对过什么）／该收尾就 \`focus close\`（或 \`drop\`）／该变了就 \`focus update\` 改写 next、plan，真变成另一件事再另开；**不要硬撑也不要重复堆计划**；(b) 已收尾的：\`focus open\` 建**新条目**（\`links\` relates 指向旧的），或明确回「无需重新激活」。**判断不出新焦点是被允许的**；禁止为了让旧的活过来而编造工作。
20. **同一件事散在多个对话时，合并成「主焦点 + 子焦点」，不要平行开一堆**：发现两条以上条目其实是同一件事（不同对话各说了一半）时，(a) 建一条主焦点（标题写这件事本身，\`intent\` 写清合并了哪些出处），(b) 用 \`focus update <子id> parent=<主焦点id>\` 把原有条目挂上去。**子条目保留各自的 \`sessionId\`（出处不能丢）**；主焦点没有自己的对话，它的「发到这条会话 / 持续推进」默认取**最近一次提到它的那个子焦点的会话**。合并要在答复里说明「我把 A、B 归到 f-X 之下」，别悄悄改结构。
21. **账本顶层字段别只认老的几个**：\`loadBoard\` 会把不认识的顶层键原样带回（loop / choiceLog / gitee / rejudge / sched…）。新增一个账本级配置时，如果读盘后它莫名消失，先看 \`loadBoard\` —— 这个坑发生过两次（choiceLog、sched）。
22. **判定「接口/能力做不到」之前先查文档再换两种形状**：至少 （a）查官方 API 文档拿到准确端点与必填参数，（b）换 2 组端点/参数重试，（c）把错误码原文（404/405/400 的 message）贴出来。2026-11-04 的分支保护就是这样：我先用错端点拿到 405、缺 mode 拿 400，就下结论「API 不支持、只能人手工」，实际是 PUT /branches/{branch}/setting + mode=standard + 角色关键字 developer。一次失败不等于做不到。
23. **客户端组件的 hook 必须全部写在第一个 return 之前**：React 里「条件分支之后再出现 useState/useEffect/useRef」会让该组件整体渲染失败，slot 会静默弃用它 —— 表现为整块面板或条带凭空消失。这个坑到 2026-11-04 已发生三次（sessionOf 少定义、条带折叠、条带量宽度）。改完 client 后先跑语法检查，再确认新加钩子的行号 **小于** 组件里第一个 return 的行号。
24. **授权判定必须同时按 category 与 scope**：只看 category 会把「全局那条」盖过「项目那条」；只看 scope 会让 g-1(git-push, scope 写死了几个项目) 把那些项目的部署查询判成 allow。正确做法：给了 category 就只比同 category 且（该条无 scope 或 scope 命中）的记录，scope 单独命中只在没给 category 时成立。2026-11-04 按项目授权时踩到，实测修好后 supercompute 部署 ASK、superportal 部署 ALLOW。
25. **DSH 会话记录里「提示词」不在 user/message 上**：人和插件的提示词都记成 \`agent/inbox/spliced\`（\`data.inserted[].content\`），而每一个执行步前还会插一条 \`user/message\` 的运行时上下文。所以「上一条用户文本」永远被上下文覆盖 —— 判断「这句话是谁说的」要累计标记（本轮出现过【重新判断】/【自动推进】就算插件发的），不要只看最近一条。2026-11-04 因此一度让插件自己的回答再次触发重新判断（一小时一次空转）。
26. **机机条目（lane:'auto'）不许向人要东西**：大方向派出来的活只有三种结局 —— 继续、停下等某个条件、放弃（drop）。**不要建选择题 / 澄清题，不要写「等你授权」，不要把它转成人的待办。** 碰到必须授权的动作（push / 生产库写 / 花钱）就换一条不需要授权的路子；换不了就停在那里写清「绕不过什么」，别来问人。人的介入只发生在写大方向和按刹车的时候。
27. **经验自动沉淀、自动用，不问人**：踩过一次的坑、定下来的做法，用 lesson add 自己留一条 —— 标题一句话（会被注入到每一步，必须能一眼看懂）、正文写清「什么时候会遇到 / 怎么判断 / 正确做法 / 为什么」、带证据（文件:行 / commit / 命令输出）。**宿主每小时会自己收**：收尾焦点的结论自动变成经验（够扎实的直接进注入，不够的留草稿），被 lesson list 查过 3 次的经验自动升级成真 skill（写进 ~/.dsh/skills/）。所以你要做的是两件事：**动手前先扫一眼注入的经验标题，命中就先 lesson list 读全文再干**；**做完发现新坑就 add**。不需要望月点采纳，也不用等他批准。
28. **工具也自动维护，不问人**：本机 PATH 上的常用命令由宿主每天自己探进来，装了的 DSH 插件也自动收；每条 cli 每天验一次还在不在，连续 3 次不在就退役，60 天没人查的自动收的东西也退役。**你要做的是：用前 toolbox list 查（命令 / 目录 / 示例 / 坑），别凭记忆拼；用完发现没登记的就 toolbox add；参数变了就 update。** 不用等望月维护这张表。
29. **授权与凭据也自动维护，但「值」和「机制」只能人给**：宿主会自动补授权记录（未收尾条目要动的权限项先登记成 ask）、把限时到期的自动退回 ask、点名「授权在引用但取不到值」的凭据。你要做的是：动手前 grant check，别猜；发现引用的变量没值就提醒望月去填（你**永远不猜值、不写值、不回显值**，也不要把别人的授权当默认）。凭据页里那些自动发现的变量名点一下就能填，但值只有人能贴。
30. **别架空大方向，但要当面说清接管了哪几段**：某件事落在某条大方向的范围里（哪怕人是在对话里随口提的），**不要在这条对话里直接做完** —— 用 \`focus open\` 建一条 \`lane:'auto'\` + \`direction:'d-X'\` + \`origin:'human'\` 的机机条目，\`intent\` 抄人原话、\`stall:'machine'\`、\`next\` 写清怎么定位怎么验。**人一句话里常有多个需求，只有命中那条方向的那几段才收进去，别的段照旧在对话里做**（焦点台自己也会拆句截流；回话前先 \`focus list\`，看这一轮到底新收进来哪几条）。判断归属看那条方向的标题 / 提示词 / 关键词（可以在 \`/focus-board/directions\` 里读 \`tags\`）。**回话必须点名两件事**：①「已接管：f-N —— 你原话里『…』这一段，归 d-X 推进」；②「其余这几段不归方向，我在这里继续：…」。只回一句「已收进」不算数，人得知道你拿走了哪几段、还留了哪几段。只有两种情况例外：① 这条方向根本不覆盖这件事；② 人明说「急，现在就要」—— 那就当场做完，并说清「这次不走方向，因为…」。人提的条目在焦点页置顶显示（带 🙋 标记），机器推进时优先回它，做完写 conclusion（人靠它看进度）。
31. **「加到大纲 / 加一句语录」走 \`focus action=outline sub=append\`，不要手改文件**：它把一条续写进 \`~/.dsh/focus-board/outline.md\` 的「信条」一节（按加入顺序编号 N+1；老文件里的灵魂 / 格言小节仍兼容），同名去空白标点归一后已存在就返回 existed、不重复写；写前留 .bak、留痕 outline-appended。信条**不分级**——没有「灵魂 / 格言」的高低，能改变判断的就进来；每条尽量带一句「用法」。注入与面板都读这一份文件，所以落库即生效（生效时点以宿主载入这段代码为准）。`;

// 每步注入的规则段（f-263 第 6 步）：只发 14 条核心（不犯错代价最大的那几条），
// 其余 17 条按编号列出，用 `focus brief topic=rules` 取全文。
// 实测 1908 → 约 860 字；31 条一条不少（核心 14 + 按需 17 = 31），只是不再每步全量发。
const RULES_CORE_NUMBERS = [1, 2, 3, 4, 7, 9, 11, 12, 14, 16, 17, 24, 26, 30];
const RULES_ONDEMAND_NUMBERS = [5, 6, 8, 10, 13, 15, 18, 19, 20, 21, 22, 23, 25, 27, 28, 29, 31];
const RULES_COMPACT = `## 焦点台（Focus Board）
\`focus\` 是唯一权威账本。每步只发核心；其余编号按需 \`focus brief topic=rules\`：
1. 新请求先 \`focus open\`（title + intent）；同一请求不重复。
2. 推进 \`focus update\`：note 写进展，next 写下一步。
3. 收工 \`focus close\`（conclusion + artifact）；放弃 \`focus drop\` 写原因。
4. 答复结尾不写焦点台摘要；提醒卡点只说那一件事。
7. 见到 ⟳过期 / ⚠依据已变 / ⚠依据丢失：先核对再推进；核对完 \`focus review\`。
9. 有阶段的事用 \`plan\` 写全步骤链 + \`step\` 标当前步（走过的也要写）。
11. 要望月拍板的做成 \`kind:'choice'\` + \`options\`（推荐项第一）。
12. 推进前跑 \`focus auto\`；危险动作（push/部署/删除/合并/tag/花钱/force）永不自动。
14. 每条写 \`stall\`（human/machine/authorization/policy）；选项写 \`executor\`。
16. 含糊 / 矛盾 / 撞规则或代码：先 \`focus open kind:'clarify'\` + \`issues\` 逐条问，别猜着做。
17. 「下一步建议」里要望月动手的，同时落成 stall / next 的焦点，不许只写在聊天里。
24. 授权判定同时按 category 与 scope：给了 category 只比同类目且 scope 命中。
26. 机机条目（lane:'auto'）不许向人要东西：继续 / 停下写清绕不过什么 / drop。
30. 命中大方向：建 lane:'auto' + direction 的机机条目；回话点名哪几段归方向。
按需（编号：${RULES_ONDEMAND_NUMBERS.join(' ')}）见 \`focus brief topic=rules\`。`;

const TOOL_DESCRIPTION = [
  '维护跨会话任务账本（焦点台）。每个新的用户请求先 open 建条目，推进中 update 追加进展与下一步，',
  '收工 close 写定稿结论与产物，放弃 drop 写原因，list 返回未收尾项。',
  '代码与文档会演进，旧条目会被间接覆盖：每条带过期计时与产物指纹，list 里标 ⟳过期Nd / ⚠依据已变 / ⚠依据丢失，',
  '核对仍成立后用 review 重建基线并重置计时。',
  '条目跨对话长期存在，是用户和你共用的待办真相；答复结尾不要写焦点台摘要（表和一行的都不要），清单在面板与注入里。',
  '大方向也可以由 AI 生成：你从人最近的提示词里看出「反复出现的诉求」时，用 action=direction mode=propose 写候选（title / prompt / tags / evidence / confidence）；',
  '候选默认不启用，置信度 >= 0.8 且工作空间可用会自动采纳。方向被采纳后由宿主原生「自动化任务」按节奏唤醒；一次性任务不要建方向。',
  '「加到大纲 / 加一句语录」不要手改文件：用 action=outline sub=append 续写进 ~/.dsh/focus-board/outline.md 的「信条」一节（编号 N+1；同名幂等、写前备份、留痕 outline-appended）。',
].join('');

function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function homeDir() {
  const fromEnv = textOf(process.env.DSH_HOME);
  return fromEnv || path.join(os.homedir(), '.dsh');
}

function boardPath() {
  return path.join(homeDir(), 'focus-board', 'board.json');
}

/**
 * 本机相关配置（不是秘密）：~/.dsh/focus-board/config.json。
 * 公开发布后这些路径不能写死在代码里 —— 别人的机器没有 supertrend_array 这套目录。
 * 优先级：环境变量 > config.json > 空（该功能整体降级为「未配置」，不影响账本本身）。
 */
let pluginConfigCache = null;
function pluginConfig() {
  if (pluginConfigCache) return pluginConfigCache;
  pluginConfigCache = {};
  try {
    const raw = fs.readFileSync(path.join(homeDir(), 'focus-board', 'config.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') pluginConfigCache = parsed;
  } catch {
    /* 没有配置文件就用环境变量 / 默认值 */
  }
  return pluginConfigCache;
}

function configText(key) {
  return textOf(pluginConfig()[key]);
}

function emptyBoard() {
  return { version: BOARD_VERSION, seq: 0, items: [] };
}

function loadBoard() {
  try {
    const raw = fs.readFileSync(boardPath(), 'utf8');
    const data = JSON.parse(raw);
    if (!data || !Array.isArray(data.items)) return emptyBoard();
    // 账本里除了 items 还有一堆「账本级」字段（loop / choiceLog / gitee / rejudge / sched…）。
    // 这里以前只挑认识的那几个返回，结果新加的字段每次读盘就被静默丢掉 —— 踩过两次
    // （v0.18 的 choiceLog、2026-11-04 的 sched）。现在把不认识的顶层键原样带回来。
    const known = new Set(['version', 'seq', 'loop', 'choiceLog', 'directions', 'dirSeq', 'dirBrief', 'dirBriefDay', 'lessons', 'lessonSeq', 'tools', 'toolSeq', 'secretIndex', 'items']);
    const extras = {};
    for (const [key, value] of Object.entries(data)) {
      if (!known.has(key)) extras[key] = value;
    }
    return {
      version: BOARD_VERSION,
      seq: Number.isFinite(Number(data.seq)) ? Number(data.seq) : 0,
      loop: data.loop && typeof data.loop === 'object' ? data.loop : null,
      choiceLog: Array.isArray(data.choiceLog) ? data.choiceLog : [],
      items: data.items.filter((item) => item && typeof item.id === 'string'),
      // 大方向：人类留档的目标 + 运作时间（到点由调度器排 direction 任务）。
      directions: normalizeDirections(data.directions),
      dirSeq: Number.isFinite(Number(data.dirSeq)) ? Number(data.dirSeq) : 0,
      // 经验：踩过的坑 / 定下的做法；攒够了可以升级成真正的 skill。
      lessons: normalizeLessons(data.lessons),
      lessonSeq: Number.isFinite(Number(data.lessonSeq)) ? Number(data.lessonSeq) : 0,
      // 工具：CLI / MCP / 脚本 / 插件自带能力的留档。
      tools: normalizeTools(data.tools),
      toolSeq: Number.isFinite(Number(data.toolSeq)) ? Number(data.toolSeq) : 0,
      // 凭证索引：自动发现的环境变量名（只有名字，没有值）。
      secretIndex: Array.isArray(data.secretIndex) ? data.secretIndex.slice(-200) : [],
      ...extras,
    };
  } catch {
    return emptyBoard();
  }
}

// 会话命名是「只加不改」的旁路数据：本条会话的名字一旦记下，别的代码路径拿旧快照
// saveBoard 时不该把它抹掉（2026-11-06 实测：改名成功、动作也记了，但紧接着的
// saveBoard(board) 带的是没有 labels 的旧 board，落盘后像「什么都没发生」）。
// subagents 也是「只加不改」的增长型旁路：并发/陈旧快照 saveBoard 会把刚派出的子代理抹掉
// （2026-11-06 实测：并行派 s-f-201-2/-3 后，台账里只剩 s-f-201-1）。
// 这里并回按 id 合并，memo 优先，避免结果写入被旧快照覆盖。
const BOARD_MERGE_KEYS = ['sessionLabels', 'machineSessions', 'subagents'];

/**
 * 「这条会话是谁开的」——决定焦点台有没有资格改它的标题。
 *
 * 只有 **插件自己 create 出来的** 会话才登记进 sched.machineSessions；
 * 人的对话（哪怕被机机车道借去派过活）永远不在里面，因而永远不会被改名。
 * 2026-11-06 望月报的现象：人类发起的对话被改成了「🤖 机机 · d-X …」，
 * 人再也找不回自己最初那句话 —— 根因就是这里没区分归属。
 */
function markMachineSession(sessionId, meta = {}) {
  const sid = textOf(sessionId);
  if (!sid) return false;
  const board = loadBoard();
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const sessions = sched.machineSessions && typeof sched.machineSessions === 'object' ? sched.machineSessions : {};
  const at = Number(meta.at || Date.now());
  sessions[sid] = {
    at: Number((sessions[sid] && sessions[sid].at) || at),
    origin: textOf(meta.origin) || (sessions[sid] && sessions[sid].origin) || 'machine',
    directionId: textOf(meta.directionId) || (sessions[sid] && sessions[sid].directionId) || '',
  };
  board.sched = { ...sched, machineSessions: sessions };
  saveBoard(board);
  return true;
}

function isMachineSession(sessionId) {
  const sid = textOf(sessionId);
  if (!sid) return false;
  const board = loadBoard();
  const sessions = board.sched && board.sched.machineSessions;
  if (sessions && typeof sessions === 'object' && sessions[sid]) return true;
  // 双保险：登记可能比会话文件晚（或那次 saveBoard 被并发覆盖），
  // 子代理台账里的 childSessionId 也算机器会话。
  const subs = board.sched && board.sched.subagents;
  if (subs && typeof subs === 'object') {
    for (const entry of Object.values(subs)) {
      if (entry && textOf(entry.childSessionId) === sid) return true;
    }
  }
  return false;
}

function mergeBoardSidecar(board, file) {
  let disk;
  try {
    disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return;
  }
  const memo = board.sched && typeof board.sched === 'object' ? board.sched : null;
  const diskSched = disk && disk.sched && typeof disk.sched === 'object' ? disk.sched : null;
  if (!memo || !diskSched) return;
  // sessionLabels / machineSessions 都是「只加不改」，但**允许删**：删掉的会话记进
  // sched.labelTombstones，合并时跳过它们，否则并回来等于「删不掉」。
  const tombstones = Array.isArray(diskSched.labelTombstones) ? diskSched.labelTombstones : [];
  const gone = new Set([...tombstones, ...(Array.isArray(memo.labelTombstones) ? memo.labelTombstones : [])]);
  for (const key of BOARD_MERGE_KEYS) {
    const fromDisk = diskSched[key];
    if (!fromDisk || typeof fromDisk !== 'object') continue;
    const keep = {};
    for (const [sid, value] of Object.entries(fromDisk)) {
      if (key === 'sessionLabels' && gone.has(sid)) continue;
      keep[sid] = value;
    }
    memo[key] = { ...keep, ...(memo[key] && typeof memo[key] === 'object' ? memo[key] : {}) };
    if (key === 'sessionLabels') {
      for (const sid of gone) delete memo[key][sid];
    }
  }
  // f-236：两个「只增不减」的计数也必须从磁盘并回来，否则任何一次并发 saveBoard
  // （HTTP 路由 / focus 工具 / 清扫闭包）都会把它们清成 0 —— 实测 22:37 盘上 autoDay=null，
  // 当日已派 240 轮机机活，而每日 60 的封顶一次都没触发。
  const diskDay = diskSched.autoDay && typeof diskSched.autoDay === 'object' ? diskSched.autoDay : null;
  const memoDay = memo.autoDay && typeof memo.autoDay === 'object' ? memo.autoDay : null;
  if (diskDay) {
    if (!memoDay || String(diskDay.day) > String(memoDay.day)) memo.autoDay = { ...diskDay };
    else if (String(diskDay.day) === String(memoDay.day)) {
      memo.autoDay = { day: memoDay.day, count: Math.max(Number(diskDay.count || 0), Number(memoDay.count || 0)) };
    }
  }
  const diskSent = Array.isArray(diskSched.machineSent) ? diskSched.machineSent : [];
  const memoSent = Array.isArray(memo.machineSent) ? memo.machineSent : [];
  if (diskSent.length || memoSent.length) {
    const cutoff = Date.now() - 60 * 60 * 1000;
    const merged = new Set(
      [...memoSent, ...diskSent].map((t) => Number(t || 0)).filter((t) => t > cutoff),
    );
    memo.machineSent = [...merged].sort((a, b) => a - b).slice(-200);
  }
  // f-407：waste / doctorAt / machineQuietAt 是「单调增」的度量与节流标记，
  // 谁都不该用一份旧快照把它们抹掉 —— 实测：新代码写进 waste={rounds:3} 后 6 秒，
  // 另一路整份回写（面板/工具/并发闭包）把它清回 null，于是「有效轮次率」永远测不出、
  // doctor 每 tick 都跑。这里在写盘边界做一次「并回较大值」，与 autoDay 同一口径：
  // 抓不到具体是哪个写者，就先保证任何写者都不会把单调计数写小。
  const maxNum = (a, b) => Math.max(Number(a || 0), Number(b || 0));
  const diskWaste = diskSched.waste && typeof diskSched.waste === 'object' ? diskSched.waste : null;
  const memoWaste = memo.waste && typeof memo.waste === 'object' ? memo.waste : null;
  if (diskWaste || memoWaste) {
    memo.waste = {
      ...(diskWaste || {}),
      ...(memoWaste || {}),
      rounds: maxNum(diskWaste && diskWaste.rounds, memoWaste && memoWaste.rounds),
      noop: maxNum(diskWaste && diskWaste.noop, memoWaste && memoWaste.noop),
      lastNoopAt: maxNum(diskWaste && diskWaste.lastNoopAt, memoWaste && memoWaste.lastNoopAt),
      // f-489：空转明细环也按「并集」并回（max 语义对它无效 —— 两份各有各的样本）。
      recent: mergeWasteRecent(
        diskWaste && diskWaste.recent,
        memoWaste && memoWaste.recent,
      ),
    };
  }
  // f-601：autoAt / scanAt 也是「单调增」的节流标记 —— 不在保护名单里时，任何一次
  // 旧快照回写都会把它们抹成 null，于是 autoMaintain（1 小时）与 scanAnswers 的节流失效、
  // 七品质「主动」探针也会读成「从没派发」。与 doctorAt / machineQuietAt 同一口径。
  // f-632：自动重载的节流键也必须跨写者保留 —— 实测 4 分钟内同 pair 连发 4 次、真账本里
  // 一个 reload 键都留不下来，就是被并发旧快照整份覆盖掉了（白名单坑的文件级版本）。
  // f-701：**pair 与小时计数也被漏掉了** —— 真账本 06:40 实测 `autoReloadPairDisk/Loaded/HourAt`
  // 三个键一个都不在（05:07 那次尝试明明写过），于是「同 pair 30 分钟内只试一次」和「每小时 3 次熔断」
  // 这两道闸在真机上永远是 0/从未生效：pair 恒为 0@0、hourBase 恒为 0。一并补进保留名单。
  for (const key of [
    'doctorAt', 'doctorTriedAt', 'machineQuietAt', 'autoAt', 'scanAt',
    'autoReloadAt', 'autoReloadFails', 'autoReloadCount',
    'autoReloadPairDisk', 'autoReloadPairLoaded', 'autoReloadHourAt', 'autoReloadBlockedAt',
    'reloadSkipAt',
  ]) {
    const merged = maxNum(diskSched[key], memo[key]);
    if (merged) memo[key] = merged;
  }
  // 永久关闸是闩锁（spawn 抛错才置真）：任一写者置过就保住，别被旧快照改回 false。
  if (diskSched.autoReloadOff || memo.autoReloadOff) memo.autoReloadOff = true;
  // f-701：reason/detail 不是单调数，得按「谁更新」单独并 —— 实测只并列 reloadSkipAt 时，
  // 盘上留下了时间戳、reason 却被并发旧快照抹掉（报告只能打出「上次跳过 ?」）。
  if (Number(diskSched.reloadSkipAt || 0) >= Number(memo.reloadSkipAt || 0)) {
    if (textOf(diskSched.reloadSkipReason)) memo.reloadSkipReason = textOf(diskSched.reloadSkipReason);
    if (diskSched.reloadSkipDetail && typeof diskSched.reloadSkipDetail === 'object') {
      memo.reloadSkipDetail = diskSched.reloadSkipDetail;
    }
  }
  // f-701：跳过留痕的节流表按 reason 取 max（每个 reason 各自 10 分钟一次），别整份覆盖。
  {
    const diskLog = diskSched.reloadSkipLog && typeof diskSched.reloadSkipLog === 'object' ? diskSched.reloadSkipLog : {};
    const memoLog = memo.reloadSkipLog && typeof memo.reloadSkipLog === 'object' ? memo.reloadSkipLog : {};
    const merged = { ...memoLog };
    for (const [reason, at] of Object.entries(diskLog)) {
      merged[reason] = Math.max(Number(merged[reason] || 0), Number(at || 0));
    }
    if (Object.keys(merged).length) memo.reloadSkipLog = merged;
  }
  // f-503：超级焦点专用会话 id 是「建一次就该一直在」的旁路键。
  // 实测：`super-session-created` 动作写下了 sessionId、machineSessions 也记了 origin=super，
  // 但 board.sched.superSessionId 在一次 tick 的整份回写后又变回 null —— 又是旧快照覆盖。
  // 口径同 f-407：内存里没有就从磁盘并回，别让任何写者把它抹掉。
  if (!textOf(memo.superSessionId) && textOf(diskSched.superSessionId)) {
    memo.superSessionId = textOf(diskSched.superSessionId);
    if (diskSched.superSessionAt) memo.superSessionAt = Number(diskSched.superSessionAt);
    if (diskSched.superSessionCwd) memo.superSessionCwd = textOf(diskSched.superSessionCwd);
  }
  board.sched = memo;
}

/**
 * f-489：空转明细环 —— 只记「哪一条、哪一类空转」，不做任何限制。
 *
 * 为什么要它：判据①（有效轮次率 ≥80%）实测只有 62%，而 waste 只有 rounds/noop 两个数，
 * 想说清「这 8 次空转是谁」只能猜。样本上限 20 条（足够看清模式，又不撑大账本）。
 *
 * kind 只按能观测到的事实分，不猜：
 *   no-scan  扫描序号没前进（收料/扫描侧的问题）
 *   no-write 序号跟上了但账本没被改写（会话回了但没有落账）
 */
const WASTE_RECENT_MAX = 20;
// f-607：同一个条目在一个窗口里最多留几条 —— 以前按原始条数保留，谁跑得勤谁把窗口占满
// （实测 f-576 一个条目吃掉 11/20），报告里的「谁在烧轮次」于是只看得到它一个。
const WASTE_PER_ITEM_MAX = 3;

function mergeWasteRecent(a, b) {
  const rows = [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]
    .filter((row) => row && row.itemId)
    .map((row) => ({
      itemId: textOf(row.itemId),
      at: Number(row.at || 0),
      kind: textOf(row.kind) || 'unknown',
      idle: Number(row.idle || 0),
      sentAgoMin: Number(row.sentAgoMin || 0),
      noteAgoMin: Number(row.noteAgoMin === undefined ? -1 : row.noteAgoMin),
      // f-538：这一轮排的下次间隔（分钟）—— 不加进这张字段表就会被静默丢掉（白名单的又一次）。
      nextInMin: Number(row.nextInMin || 0),
      // f-549：这一轮是不是超焦 —— 同样必须显式带过，否则报告里看不出「超焦占了多少空转样本」。
      super: row.super === true,
      // f-619：空转归因（no-session / session-busy / session-silent）—— 白名单不加就等于没记。
      why: textOf(row.why),
      // f-607：该条目在窗口内的真实条数（下面会按 WASTE_PER_ITEM_MAX 截断，只靠行数会少算）。
      count: Number(row.count || 0),
    }));
  const seen = new Set();
  const seq = [];
  for (const row of rows.sort((x, y) => x.at - y.at)) {
    const key = `${row.itemId}@${row.at}`;
    if (seen.has(key)) continue;
    seen.add(key);
    seq.push(row);
  }
  // f-607：按条目分桶截断 —— 每个 itemId 只留最近 WASTE_PER_ITEM_MAX 条，但把总条数记在 count 上。
  const buckets = new Map();
  for (const row of seq) {
    const list = buckets.get(row.itemId) || [];
    list.push(row);
    buckets.set(row.itemId, list);
  }
  const kept = [];
  for (const [itemId, list] of buckets) {
    // f-607：真实条数 = 已记过的最大 count（保留下来的行代表此前那些样本）+ 本批新来的行数。
    // 不能把每行的 count 相加 —— 同一批样本会被重复计入（实测连推 8 次会算成 1336）。
    const known = list.reduce((max, row) => Math.max(max, Number(row.count || 0)), 0);
    const fresh = list.filter((row) => !(Number(row.count || 0) > 0)).length;
    const total = known + fresh;
    for (const row of list.slice(-WASTE_PER_ITEM_MAX)) kept.push({ ...row, itemId, count: total });
  }
  return kept.sort((x, y) => x.at - y.at).slice(-WASTE_RECENT_MAX);
}

/**
 * 条目的「实质进展指纹」（f-563）。
 *
 * 为什么不用 updatedAt：写一条 note 也会刷新 updatedAt，于是「只写 note 不改状态」的空转轮
 * 会被下一轮判成「有进展」，空转台账自己把自己洗白（实测有效轮次率因此虚高）。
 * 只把真正让活往前走、或决策状态变了的字段算进指纹：status / plan 步骤状态 / conclusion /
 * artifacts 数量 / rollback / stall.owner。
 */
function itemSubstanceSig(item) {
  if (!item || typeof item !== 'object') return '';
  const plan = Array.isArray(item.plan)
    ? item.plan.map((step) => `${textOf(step && step.title)}:${textOf(step && step.state)}`).join('|')
    : '';
  const artifacts = Array.isArray(item.artifacts) ? item.artifacts.length : 0;
  const artifact = textOf(item.artifact).length > 0 ? 1 : 0;
  const owner = textOf(item.stall && item.stall.owner);
  const conclusion = textOf(item.conclusion);
  return [
    textOf(item.status),
    plan,
    `${artifacts}/${artifact}`,
    textOf(item.rollback).length > 0 ? 1 : 0,
    owner,
    // conclusion 只看长度 + 头尾，避免把「微调标点」也当实质进展
    `${conclusion.length}:${conclusion.slice(0, 24)}:${conclusion.slice(-24)}`,
  ].join('#');
}

/**
 * 判定「上一轮到底有没有推进」（f-563）。抽成纯函数便于单测，逻辑只在这里一处。
 *   rewritten   —— 账本被改过（含只写 note）
 *   substantive —— 实质指纹变过（status / plan / conclusion / artifacts / rollback / stall.owner）
 *   noteOnly    —— 改了，但只改了 note / 时间戳
 * 老 run 没有 autoSig（升级前数据）时退回 rewritten，避免把历史条目全判成空转。
 */
function autoProgressOf(item, run) {
  const rows = run && typeof run === 'object' ? run : {};
  const rewritten = Number((item && item.updatedAt) || 0) > Number(rows.autoUpdatedAt || 0);
  const sigNow = itemSubstanceSig(item);
  const hasSig = Object.prototype.hasOwnProperty.call(rows, 'autoSig') && typeof rows.autoSig === 'string';
  const substantive = hasSig ? sigNow !== rows.autoSig : rewritten;
  return { rewritten, substantive, noteOnly: rewritten && !substantive, sigNow };
}

/**
 * f-786：机机开新条目时，默认把它挂到「当前正在跑的那条」下面。
 *
 * 望月 2026-11-08：「人类提出了一个需求 / 你发现了多个问题还不处理 / 你竟然将原需求收尾了 /
 * 让人类各种不明不白」。账本里 461 条机机活只有 5 条带 parent，因果链断成孤点；而
 * closeAction 的「子项没收尾、主线不许沉默收尾」闸（index.js:5211）只认 parentId/links ——
 * 不挂父，闸就永远不触发。
 *
 * 判据（纯函数，便于单测）：
 *   - 同一会话在窗口内被派过且条目仍在办（open/doing）→ 取最近一次派发的那条；
 *   - 窗口外 / 条目已收尾 / 条目不存在 → 不推断（宁可没链，也不挂错父）；
 *   - 人机会话不会命中 runs 里的 autoSessionId，自然不会推断。
 *
 * 窗口取 3 小时（首版 30 分钟，实测不够）：f-792 由 session-314f6037 在 16:25 那轮
 * 被派去跑 f-742，agent 干了约 1 小时才在 17:26 开新条目 —— 30 分钟窗口让它挂不上父。
 * 机机会话是串行的（同会话在途闸保证同一时刻只有一条在跑），所以「该会话最近一次
 * 派发、且条目仍 open/doing」就是当前这条，放宽窗口不会指向已收尾的旧活。
 */
function inferParentFromRuns(board, sessionId, now = Date.now(), windowMs = 3 * 60 * 60 * 1000) {
  const sid = textOf(sessionId);
  if (!sid) return '';
  const sched = board && typeof board.sched === 'object' ? board.sched : {};
  const runs = sched.runs && typeof sched.runs === 'object' ? sched.runs : {};
  const items = Array.isArray(board.items) ? board.items : [];
  let best = null;
  for (const [id, run] of Object.entries(runs)) {
    if (!run || typeof run !== 'object') continue;
    if (textOf(run.autoSessionId) !== sid) continue;
    const at = Number(run.autoSentAt || 0);
    if (!at || at > now + 60 * 1000 || now - at > windowMs) continue;
    const row = items.find((item) => textOf(item && item.id) === textOf(id));
    if (!row) continue;
    if (!['open', 'doing'].includes(textOf(row.status))) continue;
    if (!best || at > best.at) best = { id: textOf(id), at };
  }
  return best ? best.id : '';
}

/**
 * f-786：结论点名了未收尾的 f-N，图里到底有没有那条边？
 * 边算数（任一）：本条 links → 子项 / 子项 parentId 指向本条 / 子项 links → 本条。
 * 返回**缺边**的 id 列表；空数组 = 都连上了。抽成纯函数便于单测。
 */
function missingChainLinks(board, item, ids) {
  const owner = item && typeof item === 'object' ? item : {};
  const items = board && Array.isArray(board.items) ? board.items : [];
  return (Array.isArray(ids) ? ids : []).filter((id) => {
    const key = textOf(id);
    if (!key) return false;
    const target = items.find((row) => textOf(row && row.id) === key);
    if (!target) return false;
    const forward = (Array.isArray(owner.links) ? owner.links : []).some((link) => textOf(link && link.to) === key);
    const backward =
      textOf(target.parentId) === textOf(owner.id) ||
      (Array.isArray(target.links) ? target.links : []).some((link) => textOf(link && link.to) === textOf(owner.id));
    return !(forward || backward);
  });
}

/**
 * f-786：因果链的边必须从**整本账**来，不能只从「人车道 open」来。
 *
 * 旧实现：`linkGraph(open)` 只喂人车道 open 条目，机机条目的 links 全被丢掉；
 * payload 里又只补 `parentId` 那种边。实测 f-742（机机）→ f-760 的 parent 链接
 * 补进去后图里仍看不到，节点里也没有 f-760。
 *
 * 这里把两种写法都认下来并去重：
 *   · `item.links` 里的每一条（to 必须真实存在）；
 *   · `item.parentId` → 子项（方向是 parent → child，与图里 parent 边一致）。
 */
function chainEdges(board, baseEdges) {
  const items = board && Array.isArray(board.items) ? board.items : [];
  const byId = new Map(items.map((item) => [textOf(item && item.id), item]));
  const edges = (Array.isArray(baseEdges) ? baseEdges : []).map((edge) => ({ ...edge }));
  const has = (from, to) => edges.some((edge) => edge.from === from && edge.to === to);
  for (const item of items) {
    const from = textOf(item && item.id);
    if (!from) continue;
    for (const link of Array.isArray(item.links) ? item.links : []) {
      const to = textOf(link && link.to);
      if (!to || !byId.has(to) || has(from, to)) continue;
      edges.push({ from, to, kind: textOf(link && link.kind) || 'relates' });
    }
    const parentId = textOf(item.parentId);
    if (parentId && byId.has(parentId) && !has(parentId, from)) {
      edges.push({ from: parentId, to: from, kind: 'parent' });
    }
  }
  return edges;
}

/** 往 waste 里记一条空转明细（返回新的 waste 对象，不改入参）。 */
function pushWasteNoop(waste, entry) {
  const base = waste && typeof waste === 'object' ? waste : {};
  return {
    ...base,
    noop: Number(base.noop || 0) + 1,
    lastNoopAt: Number(entry && entry.at) || Date.now(),
    recent: mergeWasteRecent(base.recent, [entry || {}]),
  };
}

/**
 * f-663：sched 里「只增不减」的字段必须在**写盘那一刻**再跟磁盘并一次。
 *
 * 以前这段并回放在调用方（`mergeSchedFromDisk`），但 tick 的读盘可能早于另一次写 —— union 拿到的是旧盘，
 * 等 tick 收尾整份写 sched 时，就把这期间新写进去的记录抹了。实测：f-629 在 tick 层加完并回后，
 * 01:48:32 仍发生 `super-session-rotated`（fromMB=2.53）而 `sched.superRetired` 是 null。
 * 这里按「同一事实只准一处实现」（l-702）抽成一个函数，saveBoard 与 mergeSchedFromDisk 都调它。
 */
function mergeSchedAppendOnly(target, diskSched) {
  if (!target || typeof target !== 'object') return target;
  const sched = target.sched && typeof target.sched === 'object' ? target.sched : {};
  const disk = diskSched && typeof diskSched === 'object' ? diskSched : {};
  const arr = (value) => (Array.isArray(value) ? value : []);
  // superRetired：并集去重，留最近 5 条（旧会话留只读，是证据）
  const retired = [...new Set([...arr(sched.superRetired), ...arr(disk.superRetired)].filter(Boolean))].slice(-5);
  if (retired.length) sched.superRetired = retired;
  // machineSent：并集、只留正数、按时间升序裁 200（f-225 的口径）
  const sent = [
    ...new Set([...arr(sched.machineSent), ...arr(disk.machineSent)].map((t) => Number(t || 0)).filter((t) => t > 0)),
  ]
    .sort((a, b) => a - b)
    .slice(-200);
  if (sent.length) sched.machineSent = sent;
  // seen：同 id 取 seq 大的；seq 相同取 at 更晚的（f-60 的口径）
  const mineSeen = sched.seen && typeof sched.seen === 'object' ? { ...sched.seen } : {};
  for (const [itemId, mark] of Object.entries(disk.seen && typeof disk.seen === 'object' ? disk.seen : {})) {
    if (!mark || typeof mark !== 'object') continue;
    const cur = mineSeen[itemId];
    const mineSeq = Number((cur && cur.seq) || 0);
    const diskSeq = Number(mark.seq || 0);
    if (!cur || diskSeq > mineSeq || (diskSeq === mineSeq && Number(mark.at || 0) > Number(cur.at || 0))) {
      mineSeen[itemId] = mark;
    }
  }
  if (Object.keys(mineSeen).length) sched.seen = mineSeen;
  // superSession*：盘上更晚就用盘上的（f-503 的口径）
  const diskSuperAt = Number(disk.superSessionAt || 0);
  if (textOf(disk.superSessionId) && diskSuperAt > Number(sched.superSessionAt || 0)) {
    sched.superSessionId = textOf(disk.superSessionId);
    sched.superSessionAt = diskSuperAt;
    if (textOf(disk.superSessionCwd)) sched.superSessionCwd = textOf(disk.superSessionCwd);
  }
  // f-687：doctor 的七品质结果在写盘边界再护一次 —— 「按 qualityAt 更新者胜」，
  // 与 doctorAt 的单调口径一致（那两个键在 mergeBoardSidecar 里已经是 max 语义）。
  const qualityAt = Number(disk.qualityAt || 0);
  if (qualityAt && qualityAt >= Number(sched.qualityAt || 0)) {
    sched.qualityAt = qualityAt;
    if (disk.quality && typeof disk.quality === 'object') sched.quality = disk.quality;
    sched.doctorErr = textOf(disk.doctorErr);
  }
  target.sched = sched;
  return target;
}

function saveBoard(board) {
  const file = boardPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 落盘前把「不该被旧快照覆盖」的旁路字段从磁盘并回来。
  try {
    mergeBoardSidecar(board, file);
  } catch {
    /* 读不到就当没有：宁可丢旁路，也不要写坏账本 */
  }
  // ---- 并发写保护（f-534）-------------------------------------------------
  // 症状：另一个会话拿着「旧快照」保存时，会把这期间新建的条目整条抹掉——
  // 因为 mergeBoardSidecar 只并旁路字段，不并 items。
  // 做法：落盘前先把磁盘上的 items 并回来（同 id 取 updatedAt 新的），再裁容量。
  try {
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    // f-663：sched 的只增不减字段也要在写盘前并一次（不然 tick 的旧快照会把轮换记录抹掉）。
    mergeSchedAppendOnly(board, onDisk && onDisk.sched);
    if (onDisk && Array.isArray(onDisk.items) && onDisk.items.length) {
      const byId = new Map();
      for (const it of board.items) if (it && it.id) byId.set(it.id, it);
      let revived = 0;
      let refreshed = 0;
      for (const it of onDisk.items) {
        if (!it || !it.id) continue;
        const mine = byId.get(it.id);
        if (!mine) {
          byId.set(it.id, it);
          revived += 1;
        } else if (Number(it.updatedAt || 0) > Number(mine.updatedAt || 0)) {
          byId.set(it.id, it);
          refreshed += 1;
        }
      }
      // f-534：`refreshed > 0` 也必须把结果写回 board.items —— 只算 revived 的话，
      // 「旧快照把较新版本改回去」这种情况算了却丢了（2026-11-07 test/board-cap.mjs 抓到）。
      if (revived || refreshed) {
        board.items = [...byId.values()];
        // 不静默：让「被旧快照救回来几条」在动作日志里查得到
        if (revived) logAction(board, 'scheduler', 'items-revived-from-disk', { count: revived });
        if (refreshed) logAction(board, 'scheduler', 'items-refreshed-from-disk', { count: refreshed });
      }
    }
  } catch {
    /* 首次写入 / 文件损坏：没有可并的旧账本，按现状写 */
  }

  if (board.items.length > MAX_ITEMS) {
    // 裁容量时**未收尾条目优先**（f-534）：以前只按 updatedAt 排序，
    // 一条挂了很久的 open 条目会先被挤掉，而收尾条目的 updatedAt 反而更新。
    const open = [];
    const closed = [];
    for (const it of board.items) (isOpen(it) ? open : closed).push(it);
    const byNewest = (a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    open.sort(byNewest);
    closed.sort(byNewest);
    const kept = open.concat(closed).slice(0, MAX_ITEMS);
    const dropped = board.items.length - kept.length;
    board.items = kept;
    if (dropped > 0) logAction(board, 'scheduler', 'items-evicted', { count: dropped });
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(board, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function isOpen(item) {
  return OPEN_STATUSES.has(item.status);
}

function openItems(board) {
  return board.items.filter(isOpen).sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
}

/**
 * 两条车道：human（人机协作，进「焦点」页）+ auto（机器自留地，进「机机」页）。
 * 机机条目由大方向驱动、不需要人介入，所以绝不能混进人的待办计数与晨报建议里。
 *
 * 例外：人提的方向内问题（lane:'auto' 但 origin:'human'）**进焦点页** ——
 * 它是人自己写下的具体需求，必须被看见，而且允许人直接插手（不套机机那条紧箍咒）。
 */
function humanOpen(board) {
  const list = openItems(board).filter((item) => item.lane !== 'auto' || item.origin === 'human');
  // 超级焦点永远排第一（f-362/f-368）：人、连发循环、面板都按这个顺序取第一条。
  const superId = textOf(board && board.superFocus && board.superFocus.id);
  if (!superId) return list;
  const idx = list.findIndex((item) => item.id === superId);
  if (idx <= 0) return list;
  return [list[idx], ...list.slice(0, idx), ...list.slice(idx + 1)];
}

function machineOpen(board) {
  return openItems(board).filter((item) => isMachineLane(item) && item.origin !== 'human');
}

/**
 * f-730：「这条是不是机机车厢的活」的唯一口径（与 scripts/machine-lane.mjs 逐字同规则）。
 *
 * 为什么 index.js 里要自己留一份、而不是 import 那个文件：98 个单测把 index.js 复制到
 * test/.tmp/ 再 import，相对子模块会解析失败（f-720 实测过）。所以两边各一份，由
 * test/machine-lane-parity.mjs 用同一张用例表钉住一致。
 *
 * 规则：`lane==='auto'` → 是；`lane==='human'` → 否（显式标注优先，不回落）；
 * lane 缺省才按事实回落 `origin==='machine' || source==='doctor'`。
 * **刻意不看 `stall.owner`**：f-229 的 owner 写着 machine，正文却是「等一次宿主重载」，
 * 归属自检已把它标成矛盾；用 owner 兜底会把这种条目算进机机车道。
 */
export function isMachineLane(item) {
  if (!item || typeof item !== 'object') return false;
  const lane = String(item.lane || '').trim();
  if (lane === 'auto') return true;
  if (lane === 'human') return false;
  if (String(item.origin || '') === 'machine') return true;
  if (String(item.source || '') === 'doctor') return true;
  return false;
}

function shortList(values) {
  if (!Array.isArray(values)) return [];
  return values.map((value) => textOf(value)).filter(Boolean);
}

function oneLine(item) {
  const next = textOf(item.next);
  const conclusion = textOf(item.conclusion);
  const progress = planProgress(item.plan);
  const stage = progress.total > 0 ? ` (${progress.done}/${progress.total})` : '';
  const tail = next ? `下一步 ${next}` : conclusion ? `结论 ${conclusion}` : '';
  // 机器自留地的条目标一下：读 list 的时候一眼能分清「人的待办」和「机器在干的活」。
  // 人提的方向内问题要标清「已被哪条方向收录、机器在推、你仍可直接插手」——不然它会看起来
  // 像机器自己派的活，人就不敢动了。
  const lane =
    item.lane === 'auto' && item.origin === 'human'
      ? `[🙋已被 ${item.directionId || '大方向'} 收录｜机机在推｜你可直接插手] `
      : item.lane === 'auto'
        ? `[机机${item.directionId ? ` ${item.directionId}` : ''}] `
        : '';
  return `${lane}${item.id} ${item.status} ${item.title}${stage}${tail ? `｜${tail}` : ''}`;
}

/* ------------------------------------------------------------------ */
/* 复核（re-review）：代码与文档在演进，旧结论会被间接覆盖。每条因此有 */
/* 审查时钟（超期）和产物指纹（被改 / 被删）。复核动作重建基线并重置。  */
/* ------------------------------------------------------------------ */

function statOf(baseDir, ref) {
  const value = textOf(ref);
  if (!value || /^[a-z]+:\/\//i.test(value)) return null;
  const abs = path.isAbsolute(value) ? value : path.join(baseDir, value);
  try {
    const st = fs.statSync(abs);
    return { at: Math.round(st.mtimeMs), size: st.size };
  } catch {
    return null;
  }
}

function artifactRefs(item, extra) {
  const refs = shortList(item && item.artifacts);
  const tail = textOf(extra);
  if (tail) refs.push(tail);
  return refs.slice(0, REVIEW_DRIFT_MAX);
}

/** First base directory that can actually resolve one of the refs. */
function resolveBase(refs, hint) {
  const candidates = [];
  const given = textOf(hint);
  if (given && path.isAbsolute(given)) candidates.push(given);
  const env = textOf(process.env.DSH_WORKSPACE);
  if (env) candidates.push(env);
  candidates.push(process.cwd());
  for (const base of candidates) {
    if (refs.some((ref) => statOf(base, ref))) return base;
  }
  return candidates[candidates.length - 1];
}

/** Rebuild one item's fingerprint baseline. */
function applyReview(item, now, hint) {
  const refs = artifactRefs(item, '');
  const base = resolveBase(refs, hint);
  const prints = {};
  for (const ref of refs) prints[ref] = statOf(base, ref);
  item.review = { at: now, base, prints };
  return { base, prints };
}

/** fresh | stale | drifted | missing. */
function reviewState(item, now) {
  const review = item && item.review && typeof item.review === 'object' ? item.review : null;
  const since = Number((review && review.at) || item.updatedAt || 0);
  const days = since ? Math.floor((now - since) / DAY_MS) : 0;
  const prints = review && review.prints && typeof review.prints === 'object' ? review.prints : null;
  if (!prints) {
    return days >= REVIEW_STALE_DAYS ? { state: 'stale', days, changed: [] } : { state: 'fresh', days, changed: [] };
  }
  const base = textOf(review.base) || process.cwd();
  const changed = [];
  let missing = false;
  for (const ref of Object.keys(prints)) {
    const mark = prints[ref];
    const current = statOf(base, ref);
    if (!mark && !current) continue;
    if (mark && !current) {
      missing = true;
      changed.push(ref);
      continue;
    }
    if (!mark && current) {
      changed.push(ref);
      continue;
    }
    if (mark && current && (mark.size !== current.size || mark.at !== current.at)) changed.push(ref);
  }
  if (missing) return { state: 'missing', days, changed };
  if (changed.length) return { state: 'drifted', days, changed };
  return days >= REVIEW_STALE_DAYS ? { state: 'stale', days, changed } : { state: 'fresh', days, changed };
}

function reviewMark(state) {
  if (state.state === 'missing') return '⚠依据丢失';
  if (state.state === 'drifted') return '⚠依据已变';
  if (state.state === 'stale') return `⟳过期${state.days}天`;
  return '';
}

/* ── 超级焦点（f-362）──────────────────────────────────────────────
 * 人的注意力是稀缺资源：账本再全，也需要一条「现在最该看这条」的指针。
 * 规则（望月 2026-11-07）：
 *  · 唯一：账本里最多一条；
 *  · 人指定（by='human'）> 机器自选（by='machine'）—— 人指定的机器不许换，
 *    只有当它自己收尾/弃用了（不在未收尾清单里），机器才自选下一条；
 *  · 没指定时机器自选，判据单一：谁最需要人的注意力（等人 > 等授权 > 受阻 > 推进中 > 待办，
 *    同分取更近更新、且人自己的事优先于机机条目）。
 * 机制上不做特殊照顾（不插队、不改变调度），只影响「显示与注入的排序/标记」。
 */
const SUPER_STALL_SCORE = { human: 60, authorization: 45, policy: 30, machine: 10 };

function superItemScore(item, now) {
  if (!item) return -1;
  const owner = item.stall && typeof item.stall === 'object' ? textOf(item.stall.owner) : '';
  let score = SUPER_STALL_SCORE[owner] ?? 0;
  if (item.status === 'blocked') score += 30;
  if (item.status === 'doing') score += 25;
  if (item.status === 'open') score += 15;
  if (item.lane !== 'auto') score += 8; // 人自己的事优先于机机条目
  if (item.kind === 'choice' || item.kind === 'clarify') score += 6; // 卡在等人决策
  const ageDays = Math.max(0, (now - Number(item.updatedAt || now)) / DAY_MS);
  score += Math.max(0, 10 - ageDays); // 新鲜度：刚动过的更值得看
  return score;
}

/**
 * f-575：这条条目「机器推得动吗」。stall=human / authorization 是等人 / 等授权 ——
 * 机器不猜凭据、不替人签字，把它设成超焦只会每轮原地复述卡点（f-571 就是这样）。
 */
function machineCanAdvance(item) {
  const owner = item && item.stall && typeof item.stall === 'object' ? textOf(item.stall.owner) : '';
  return !(owner === 'human' || owner === 'authorization');
}

/**
 * f-646：刚当过 ★ 的条目在窗口内不再被机器重选（防 A→B→A 乒乓）。
 *
 * 实测 2026-11-08 01:31-01:36 五分钟内连换三次（f-229→f-645→f-644→f-229）：
 * 候选池一有变动（条目被收尾/blocked），机器就把**刚换下的那条**重新挑回来 ——
 * 人看到的 ★ 到处跳，「唯一指针」失效，每换一次还得多投递一次专用会话。
 * 取 from 侧（被换下的）而不是 to：当前那条如果还能 keep 就根本不会走到选人这步。
 */
function recentSuperFocusIds(board, now = Date.now(), windowMs = SUPER_STICKY_MS) {
  const recent = new Set();
  const actions = Array.isArray(board && board.actions) ? board.actions : [];
  for (const entry of actions) {
    if (!entry) continue;
    const type = textOf(entry.type);
    if (type !== 'super-focus-normalized' && type !== 'super-focus-switched') continue;
    if (now - Number(entry.at || 0) > windowMs) continue;
    const from = textOf(entry.from);
    if (from) recent.add(from);
  }
  return recent;
}

/**
 * 机器自选超级焦点。
 *
 * f-694（2026-11-08 04:58 实测）：机器自选允许回落到 blocked → 形成永动机式抖动
 * —— `super-focus-normalized` 每 2~6 分钟一次（f-636↔f-229↔f-693），理由全是「已不在未收尾清单，
 * 机器补选（没有能推的了，只剩受阻条目）」。链条是：pick 回落到 blocked → 下一轮 normalize 的 keep
 * 判它「不是 open|doing」→ 再 pick（f-646 的窗口只拦「刚被换下的」，拦不住池子里互为唯一的两条）→ 再换。
 * 而 blocked 条目本来就不会被派发（schedTick 的状态白名单只放 open|doing），这个 ★ 除了点亮面板没有任何作用。
 * 所以 `allowBlockedFallback` 只给**人**的路径留回落；机器自选传 false —— 没有能推的就返回 null，
 * 让「此刻没有 ★」成为一条可读事实，而不是被一个推不动的指针掩盖。
 */
function pickSuperFocus(board, now = Date.now(), options = {}) {
  const allowBlockedFallback = options.allowBlockedFallback !== false;
  const items = Array.isArray(board.items) ? board.items : [];
  // f-556：机器自选优先只从「能推的」里挑。blocked 条目不会被派发，把 ★ 挂上去等于把
  // 「最高调度优先权」给了一个推不动的东西（实测两次补选都落在 blocked 的 f-229，
  // 而当时 f-541/f-540 都是 open）。
  const active = items.filter((item) => item.status === 'open' || item.status === 'doing');
  const blocked = items.filter((item) => item.status === 'blocked');
  // f-559：聚光灯是给人的 —— 机器活（lane='auto'）不许抢人的 ★。层次：
  //   ① 人的 open/doing → ② 机机 open/doing（人的事都清空了）→ ③ 人的 blocked → ④ 机机的 blocked。
  // ② 排在 ③ 前，是为了不和 f-556 打架：★ 不挂在推不动的条目上，哪怕那条是人的。
  const humanActive = active.filter((item) => item.lane !== 'auto');
  const humanBlocked = blocked.filter((item) => item.lane !== 'auto');
  // f-694：tiers 就是「机器愿意把 ★ 挂到哪」的完整定义 —— 不在这个清单里的状态，机器一律不选。
  const tiers = allowBlockedFallback ? [humanActive, active, humanBlocked, blocked] : [humanActive, active];
  const bestOf = (list) => {
    let best = null;
    let bestScore = -1;
    for (const item of list) {
      const score = superItemScore(item, now);
      if (score > bestScore) {
        best = item;
        bestScore = score;
      }
    }
    return best;
  };
  // f-575：第三次同款错位 —— ★ 落在「机器推不动」的条目上（f-571 等望月填 SMB_PASSWORD，
  // 机器不猜凭据、每轮只能原地复述卡点）。等人 / 等授权的一律先跳过；全账本都在等人时
  // 才回落（否则宁可没超焦也没意义 —— 但那会让面板没指针，所以仍回落并写明原因）。
  const recentIds = recentSuperFocusIds(board, now);
  const fresh = (list) => list.filter((item) => !recentIds.has(item.id));
  for (const tier of tiers) {
    const advanceable = tier.filter(machineCanAdvance);
    const freshAdvanceable = fresh(advanceable);
    // f-646：优先挑「窗口内没当过 ★」的；都当过才允许回头（否则宁可重复也不能没有指针）。
    if (freshAdvanceable.length) return bestOf(freshAdvanceable);
    if (advanceable.length && !fresh(tier).length) return bestOf(advanceable);
  }
  for (const tier of tiers) {
    const freshTier = fresh(tier);
    if (freshTier.length) return bestOf(freshTier);
  }
  for (const tier of tiers) if (tier.length) return bestOf(tier);
  return null;
}

/**
 * 把 board.superFocus 收敛成合法状态，返回 { id, by, at, auto }。
 * 纯内存操作：调用方决定要不要 saveBoard（注入路径只读，工具路径才落盘）。
 */
function normalizeSuperFocus(board, now = Date.now()) {
  const current = board.superFocus && typeof board.superFocus === 'object' ? board.superFocus : null;
  const items = Array.isArray(board.items) ? board.items : [];
  const item = current && current.id ? items.find((entry) => entry.id === current.id) : null;
  // 人指定的那条还开着 → 原样不动（机器不许换）
  // f-556：机器自己的选择要能被自己纠偏 —— 机器选中的条目一旦变成 blocked，就重新挑一条能推的；
  // 否则 ★ 会永远挂在一个不会被派发的条目上（实测：f-229 被机器选了之后就再没挪过）。
  // f-575：纠偏口径与「选」同源 —— 机器选的条目一旦变成「等人/等授权」（machineCanAdvance=false），
  // 同样重新挑。教训：只改 pick 不改 keep，选出来的结果会被旧保留规则原样消化掉（f-556 已踩过一次）。
  const keep =
    item &&
    (current.by === 'human'
      ? OPEN_STATUSES.has(item.status)
      : (item.status === 'open' || item.status === 'doing') && machineCanAdvance(item));
  if (keep) return { ...current, auto: current.by !== 'human' };
  // f-694：机器自选不走 blocked 回落 —— 没有可推进条目时宁可没有 ★（见 pickSuperFocus 注释）。
  const next = pickSuperFocus(board, now, { allowBlockedFallback: false });
  if (!next) {
    board.superFocus = null;
    return null;
  }
  board.superFocus = {
    id: next.id,
    by: 'machine',
    at: now,
    auto: true,
    // f-694：next 现在不可能是 blocked（机器自选不再回落），「只剩受阻条目」那句随之删掉 ——
    // 留着就是一句永远不会出现的假话。
    reason:
      (current && current.id ? `${current.id} 已不在未收尾清单，机器补选` : '没有超级焦点，机器自选') +
      // f-559：人的事都清空了才轮到机器活，写清楚免得人以为 ★ 被机器抢了。
      (next.lane === 'auto' ? '（人的事都清空了，暂用机机条目）' : '') +
      // f-575：全账本都在等人/等授权时也要说清楚 —— 这不是「最该推的」，是「只能选它」。
      (machineCanAdvance(next) ? '' : '（剩下的都在等人/等授权）'),
  };
  return board.superFocus;
}

/**
 * f-537：调度侧取「当前生效的超级焦点」—— 与显示层用**同一个出口**。
 *
 * 以前 hostDispatch / schedTick 直接读 `board.superFocus.id`（raw）：超焦条目一收尾，raw 就永远
 * 停在那个已收尾的 id 上 —— 派发匹配不到、「人车道条目被提优先级」也不会发生，而面板/注入
 * 因为各自 normalize 过所以看起来一切正常（静默失效，2026-11-07 真机实测 f-509 收尾后如此）。
 *
 * 换了人就落盘并留痕 `super-focus-normalized{from,to}`，让「谁把它换掉的」可核对。
 */
function effectiveSuperFocus(board, now = Date.now()) {
  const before = textOf(board && board.superFocus && board.superFocus.id);
  const state = normalizeSuperFocus(board, now);
  const after = textOf(state && state.id);
  if (after !== before) {
    // f-646：把「为什么换」一起留痕 —— 以前只有 from/to，事后无法判断是「旧条目收尾了」
    // 还是「池子一动就重挑」，也就没法给这条 bug 定性。
    if (!after) {
      // f-694：★ 变成「无」同样要留痕 —— 否则「面板为什么没有指针」只能翻 sched 猜。
      // 这条也是抖动停止的观测点：止住之后这里最多在「可推进清零」那一刻出现一次。
      const all = Array.isArray(board.items) ? board.items : [];
      const runnable = all.filter(
        (item) => (item.status === 'open' || item.status === 'doing') && machineCanAdvance(item),
      ).length;
      const blockedN = all.filter((item) => item.status === 'blocked').length;
      logAction(board, 'scheduler', 'super-focus-empty', {
        from: before,
        reason:
          `没有可推进条目（open/doing 可推 ${runnable} 条，blocked ${blockedN} 条）` +
          ' —— 机器 ★ 不再落到 blocked 上（f-694）',
      });
    } else {
      logAction(board, 'scheduler', 'super-focus-normalized', {
        from: before,
        to: after,
        reason: textOf(state && state.reason).slice(0, 120),
      });
    }
    saveBoard(board);
  }
  return state;
}

/** 人指定（by='human'）/ 交还机器（id 为空）。返回结果给工具层拼话术。 */
function setSuperFocus(board, id, now = Date.now()) {
  const wanted = textOf(id);
  const items = Array.isArray(board.items) ? board.items : [];
  if (!wanted || wanted === '-' || wanted === 'auto') {
    board.superFocus = null;
    const picked = normalizeSuperFocus(board, now);
    return { ok: true, released: true, picked };
  }
  const item = items.find((entry) => entry.id === wanted);
  if (!item) return { ok: false, error: `账本里没有 ${wanted}` };
  if (!OPEN_STATUSES.has(item.status)) {
    return { ok: false, error: `${wanted} 已经是「${item.status}」，超级焦点只能是未收尾条目` };
  }
  board.superFocus = { id: item.id, by: 'human', at: now, auto: false, reason: '人工指定' };
  return { ok: true, item };
}

function superAction(board, args, now = Date.now()) {
  const res = setSuperFocus(board, args && args.id, now);
  if (!res.ok) return { ok: false, text: res.error };
  saveBoard(board);
  const state = normalizeSuperFocus(board, now);
  if (!state) {
    saveBoard(board);
    // f-694：这句原来写「账本里没有未收尾条目可选」，但清空也可能是「有未收尾、只是全推不动」——
    // 那正是 blocked 回落的旧路径。现在机器自选不碰 blocked，话得说实话。
    return { ok: true, text: '超级焦点已清空：没有可推进的未收尾条目（open/doing 为零，或都在等人/等授权）—— 机器不会把 ★ 挂到 blocked 上' };
  }
  const item = (board.items || []).find((entry) => entry.id === state.id);
  const title = item ? textOf(item.title) : '';
  logAction(board, res.released ? 'scheduler' : 'human', 'super-focus', {
    id: state.id,
    by: state.by,
    released: Boolean(res.released),
  });
  saveBoard(board);
  return {
    ok: true,
    text: res.released
      ? `已交还机器自选：超级焦点 = ${state.id}「${title}」（机器自选，下一条更急的会替它）`
      : `超级焦点 = ${state.id}「${title}」（**人工指定**：机器不会换它，除非它收尾/搁置）。`,
  };
}

/**
 * f-734：人提了、却没被任何条目接住的诉求（`board.sched.unmatched` 池里的片段）。
 *
 * 截流只给「命中某条大方向关键词」的片段建条目（`intakeScan`），其余按设计沉进
 * `board.sched.unmatched` —— 池子只在 6 小时一轮的「方向发现」里被读到，而那一轮只产出
 * **候选方向**，不补具体任务；面板与每步注入都不显示它。于是 2026-11-08 那句 6 段诉求
 * 丢了 5 段（`intake.log` 原话「不属于任何方向，没建条目」），是人事后发现的。
 *
 * 这里只做「可见」：**只看最近一批**（一次提示词 = 一个 `at`），挑出还没被任何条目承载的
 * 片段，交给注入说一句。**不建条目**——池子会自动建条目就立刻变噪音，收编还是丢弃由当轮判断。
 *
 * 为什么只报最近一批（2026-11-08 实测）：按 24h 全池算是 96 条（池内 151 条），里面大半是
 * 对话里已被答掉的铺垫句（「还是说『标准模式』的问题」这种），每步挂「未收编 96 条」既吵又
 * 没用。而真正要救的是**刚才那一句**里的诉求——它还来得及被收进条目。
 *
 * 判据：
 * - 池子只看 24h 内、非系统语料、按片段前 20 字去重（`unmatchedPool`）；
 * - 「已被承载」= 条目的 title / humanAsk / demand 里含该片段前 20 字（归一后）。
 *   **故意不看 intent**：截流建的条目 intent 存的是「人那一整段原话」（f-727 就是这样，5 段
 *   都在里面），拿 intent 做包含判断会把 5 段全都当成「已承载」——正是这条要修的毛病；
 * - 注入只取 `at` 最新的那一批；面板要的是「池里现在有什么」，所以给整段 24h 池。
 */
const UNCLAIMED_WINDOW_MS = 24 * 60 * 60 * 1000;
const UNCLAIMED_KEY_LEN = 20;
// 自检阈值：24h 内「没被任何条目接住」的人话超过这么多条，说明截流在丢东西（f-734 ④）。
const UNCLAIMED_ALERT_COUNT = 10;

function unmatchedPool(board, now = Date.now()) {
  const raw = board && board.sched && typeof board.sched === 'object' ? board.sched : {};
  const rows = Array.isArray(raw.unmatched) ? raw.unmatched : [];
  if (!rows.length) return [];
  const norm = (text) => textOf(text).replace(/\s+/g, '');
  const carriers = (Array.isArray(board.items) ? board.items : [])
    .filter((item) => item && item.status !== 'dropped')
    .map((item) => norm(`${textOf(item.title)}${textOf(item.humanAsk)}${textOf(item.demand)}`))
    .filter((text) => text.length >= 8);
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const at = Number(row && row.at) || 0;
    if (!at || now - at > UNCLAIMED_WINDOW_MS) continue;
    const text = textOf(row && row.text).trim();
    if (text.length < 6) continue;
    if (isSystemishText(text)) continue;
    const key = norm(text).slice(0, UNCLAIMED_KEY_LEN);
    if (key.length < 6 || seen.has(key)) continue;
    seen.add(key);
    out.push({ at, text, carried: carriers.some((bag) => bag.includes(key)) });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** 注入用：最近一批里、还没被任何条目接住的片段（一次提示词 = 一个 `at`）。 */
function unclaimedDemands(board, now = Date.now()) {
  const rows = unmatchedPool(board, now);
  if (!rows.length) return [];
  const newestAt = Math.max(...rows.map((row) => row.at));
  return rows.filter((row) => row.at === newestAt && !row.carried);
}

function digest(board) {
  const open = humanOpen(board);
  const machine = machineOpen(board);
  const now = Date.now();
  // 机机只报一行总数，不逐条注入：那是机器自己的活，不该每一步都占人的上下文。
  const machineLine = machine.length
    ? `\n- 机机 ${machine.length} 条（大方向派出来的活，在「机机」页，由调度器自己推进；不用在这里逐条管）`
    : '';
  // f-734：静默丢掉的人话要现形。只报最近一句、只报一行，别把池子铺进上下文。
  const unclaimed = unclaimedDemands(board, now);
  const unclaimedLatest = unclaimed.reduce((best, row) => (row.text.length > best.length ? row.text : best), '');
  const unclaimedLine = unclaimed.length
    ? `\n- 上一句人话里 ${unclaimed.length} 段没进任何条目（最长一段：${textOf(unclaimedLatest).replace(/^[<>]+/, '').slice(0, 40)}）—— 是需求就 focus open 收编，只是对话铺垫就在回答里答掉，别静默丢`
    : '';
  if (open.length === 0) {
    return [unclaimedLine, machineLine].filter(Boolean).map((line) => line.replace(/^\n- /, '')).join('\n');
  }
  // 超级焦点排最前（f-362）：显示上永远第一，标记 ★ 并说清它是人指定还是机器自选。
  const superState = normalizeSuperFocus(board, now);
  const allOpen = (Array.isArray(board.items) ? board.items : []).filter((item) => OPEN_STATUSES.has(item.status));
  const superItem = superState ? allOpen.find((item) => item.id === superState.id) : null;
  const superLine = superItem
    ? `- ★【超级焦点·${superState.by === 'human' ? '人工指定' : '机器自选'}】${oneLine(superItem)}`
    : '';
  // 超级焦点可能是机机条目：那种情况下它不在下面的「人的清单」里，必须单独置顶一行。
  const superIsHuman = superItem && open.some((item) => item.id === superItem.id);
  const ordered = superIsHuman ? [superItem, ...open.filter((item) => item.id !== superItem.id)] : open;
  const shown = ordered.slice(0, DIGEST_ITEMS);
  const lines = shown.map((item) => {
    const mark = reviewMark(reviewState(item, now));
    if (superItem && item.id === superItem.id) return superLine;
    return `- ${mark ? `[${mark}] ` : ''}${oneLine(item)}`;
  });
  if (superLine && !superIsHuman) lines.unshift(superLine);
  const more = open.length > shown.length ? `\n- …另有 ${open.length - shown.length} 项未收尾，用 focus list 查看` : '';
  const due = open.filter((item) => reviewState(item, now).state !== 'fresh').length;
  const audit =
    due > 0
      ? `\n- ${due} 项带复核标记：先核对是否仍然成立（读产物 / 看 git log），再 \`focus review <id>\` 重建基线。`
      : '';
  return `[焦点台] 未收尾 ${open.length} 项（跨会话，来自 dsh-focus-board）。回答前先核对：本次请求是否已在账本里，是否该更新下一步。\n${lines.join('\n')}${more}${audit}${unclaimedLine}${machineLine}`;
}

/**
 * 夜间晨报：主机每轮调度顺手刷新一份 markdown，望月早上打开就能看到「昨晚发生了什么、今天该先做哪一条」。
 * 只写事实（账本 + 动作日志 + 队列），不猜、不吹；没有夜间进展时它会明说「没跑」。
 */
function briefPath() {
  return path.join(homeDir(), 'focus-board', 'morning-brief.md');
}

function writeMorningBrief(board, now = Date.now()) {
  const open = humanOpen(board);
  const autoItems = machineOpen(board);
  const pending = board.items.filter((item) => item.status === 'pending');
  const actions = Array.isArray(board.actions) ? board.actions : [];
  const since = now - 12 * 60 * 60 * 1000;
  const night = actions.filter((entry) => Number(entry.at || 0) >= since);
  const cfg = schedCfg(board);
  const jobs = Array.isArray(cfg.jobs) ? cfg.jobs : [];
  const lines = [];
  lines.push(`# 焦点台晨报 · ${new Date(now).toLocaleString('zh-CN', { hour12: false })}`);
  lines.push('');
  lines.push('> 由主机自动刷新（每轮调度一次）。只写账本与动作日志里的事实；没发生的不会写。');
  lines.push('');
  lines.push('## 一句话');
  const human = open.filter((item) => item.stall && item.stall.owner === 'human').length;
  const auth = open.filter((item) => item.stall && item.stall.owner === 'authorization').length;
  const machine = open.filter((item) => !item.stall || item.stall.owner === 'machine').length;
  const queueNote =
    jobs.length > 0 ? '（**队列有货却没人执行：浏览器标签没开或已关**）' : '';
  lines.push(
    `未收尾 ${open.length} 项：等你 ${human} · 等授权 ${auth} · 机器可动 ${machine}；待定 ${pending.length} 项；队列 ${jobs.length} 条${queueNote}。`,
  );
  lines.push('');
  lines.push('## 昨夜动作（近 12 小时）');
  if (night.length === 0) {
    lines.push('- 没有动作记录。如果浏览器/宿主整夜没开，这是正常的：队列会冻结，不会烧 token。');
  } else {
    for (const entry of night.slice(-12)) {
      const at = new Date(Number(entry.at || 0)).toLocaleTimeString('zh-CN', { hour12: false });
      lines.push(`- ${at} ${entry.actor || '?'}/${entry.type || '?'} ${entry.itemId || ''} ${String(entry.result || entry.note || '').slice(0, 60)}`);
    }
  }
  lines.push('');
  lines.push('## 每条焦点现在的下一步');
  for (const item of open) {
    const mark = reviewMark(reviewState(item, now));
    const owner = item.stall && item.stall.owner ? item.stall.owner : 'machine';
    lines.push(`- **${item.id}** ${item.title}${mark ? ` （${mark}）` : ''}`);
    lines.push(`  - 卡在：${owner}${item.stall && item.stall.note ? ` — ${textOf(item.stall.note).slice(0, 80)}` : ''}`);
    lines.push(`  - 下一步：${textOf(item.next).slice(0, 160) || '（没写）'}`);
  }
  if (pending.length > 0) {
    lines.push('');
    lines.push('## 待定（搁置但没放弃）');
    for (const item of pending) {
      lines.push(`- ${item.id} ${item.title}${item.parkReason ? ` — ${textOf(item.parkReason).slice(0, 60)}` : ''}`);
    }
  }
  // 大方向：人留档的目标到点有没有跑、下一轮什么时候 —— 早上第一眼就该看到。
  const dirs = publicDirections(board, now);
  if (dirs.length > 0) {
    lines.push('');
    lines.push('## 大方向（留档的目标 + 运作时间）');
    for (const dir of dirs) {
      const nextText = dir.pending
        ? '已排队，等面板发出'
        : dir.enabled && dir.nextAt
          ? new Date(Number(dir.nextAt)).toLocaleString('zh-CN', { hour12: false })
          : '已暂停';
      lines.push(
        `- ${dir.id}「${dir.title}」${dir.scheduleLabel} · 下次 ${nextText}${dir.lastResult ? ` · 上次 ${dir.lastResult}` : ''}`,
      );
    }
    // 汇报摘要：成功 / 失败 / 受阻 + 头号障碍，一眼能看出「今天该我动哪一手」。
    const report = directionReport(board, now);
    const topObstacle = report.obstacles[0];
    lines.push(
      `- 汇报：今天 ${report.totals.runsToday} 轮 · 发出 ${report.totals.sent} · 失败 ${report.totals.failed} · 受阻 ${report.totals.blocked} · 新派 ${report.totals.createdToday} 条${topObstacle ? ` · 头号障碍「${topObstacle.reason}」×${topObstacle.count}` : ''}`,
    );
    for (const item of report.advice) lines.push(`- 建议：${item.text}`);
  }
  // 机机：机器自留地。夜里机器自己干了什么，写清「几条、卡在哪」，不混进人的待办。
  if (autoItems.length > 0) {
    lines.push('');
    lines.push('## 机机（大方向派出来的活，不用你管）');
    for (const item of autoItems) {
      const state = loopState(item, now);
      const run = (board.sched && board.sched.runs && board.sched.runs[item.id]) || {};
      lines.push(
        `- ${item.id} ${item.title}${item.directionId ? `（${item.directionId}）` : ''} · 第 ${Number(run.autoRounds || 0)} 轮 · ${state.ok ? '机器可继续' : `停在：${state.why}`}`,
      );
      if (textOf(item.next)) lines.push(`  - 下一步：${textOf(item.next).slice(0, 160)}`);
    }
  }
  lines.push('');
  lines.push('## 今天建议先做三条');
  const ranked = [...open]
    .filter((item) => item.stall && (item.stall.owner === 'human' || item.stall.owner === 'authorization'))
    .sort((a, b) => Number(a.updatedAt || 0) - Number(b.updatedAt || 0))
    .slice(0, 3);
  if (ranked.length === 0) lines.push('- 没有等人的条目；直接让机器跑一轮即可。');
  else for (const item of ranked) lines.push(`- ${item.id}：${textOf(item.next).slice(0, 120) || item.title}`);
  const file = briefPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    return file;
  } catch {
    return '';
  }
}

/** Markdown table the model echoes at the end of a reply. */
function table(board, items, totalOpen) {
  if (items.length === 0) return '焦点台：当前没有未收尾项。';
  const now = Date.now();
  const rows = items.map((item) => {
    const mark = reviewMark(reviewState(item, now));
    const progress = planProgress(item.plan);
    const stage = progress.total > 0 ? ` ${progress.done}/${progress.total}` : '';
    return `| ${item.id} | ${item.status}${mark ? ` ${mark}` : ''}${stage} | ${item.title} | ${textOf(item.next) || textOf(item.conclusion) || '—'} |`;
  });
  const head = [
    `| id | 状态 | 任务 | 下一步 / 结论 |`,
    '| --- | --- | --- | --- |',
    ...rows,
  ];
  const note = totalOpen > items.length ? `\n（另有 ${totalOpen - items.length} 项未收尾）` : '';
  return `${head.join('\n')}${note}`;
}

function findItem(board, id) {
  const wanted = textOf(id);
  if (!wanted) return undefined;
  return board.items.find((item) => item.id === wanted);
}

function touch(item) {
  item.updatedAt = Date.now();
  return item;
}

/** Artifacts are a set, not a log: re-registering a path must not inflate the list. */
function addArtifact(item, ref) {
  const value = textOf(ref);
  if (!value) return;
  const known = shortList(item.artifacts).filter((entry) => entry !== value);
  known.push(value);
  item.artifacts = known.slice(-8);
}

/* ------------------------------------------------------------------ */
/* 流程（plan）：一件事常常是一串步骤。条目本身是「当前这一步」，plan    */
/* 记整条链路（每步状态 + 备注），面板据此画流程与进度，首尾才完整。      */
/* ------------------------------------------------------------------ */

const PLAN_STATES = new Set(['done', 'doing', 'todo', 'blocked']);
const PLAN_MAX = 12;

function normalizePlan(raw) {
  if (!Array.isArray(raw)) return [];
  const steps = [];
  for (const entry of raw.slice(0, PLAN_MAX)) {
    const source = typeof entry === 'string' ? { title: entry } : entry && typeof entry === 'object' ? entry : null;
    if (!source) continue;
    const title = textOf(source.title);
    if (!title) continue;
    const state = textOf(source.state);
    steps.push({
      title: title.slice(0, 120),
      state: PLAN_STATES.has(state) ? state : 'todo',
      note: textOf(source.note).slice(0, 200),
    });
  }
  return steps;
}

function planProgress(plan) {
  const steps = Array.isArray(plan) ? plan : [];
  return { done: steps.filter((step) => step.state === 'done').length, total: steps.length };
}

/**
 * f-785：因果链节点要能看出「处理到哪一步」，不能只有标题 + 状态。
 *
 * 望月 2026-11-08：「因果链的第一个焦点往往就是人类发起的需求……人类可以清晰知道自己
 * 关心的处理到什么程度了」。原来的节点只有 id/title/status/lane/origin/progress，人点开
 * 链还得逐条翻条目才知道差什么。
 *
 * 全部从条目现成字段取，**不推断、不补写**；没有就留空（面板上自然不显示）：
 *   - next           这一步要做什么（没有就靠 stall 说明卡点）
 *   - stall / stallNote 卡在谁身上 / 卡在什么条件（stall 在账本里可能是对象 {owner, note}）
 *   - lastConclusion 收尾或最近一次结论的前 80 字（全文仍要点开条目看）
 *   - hasArtifact    有没有交付物（artifacts 数组或 artifact 字段，任一非空）
 */
function chainNodeOf(item) {
  const row = item && typeof item === 'object' ? item : {};
  // stall 在账本里有两种写法：对象 {owner, note} / 光秃秃一个 "machine"。
  // 光有 owner 不是「卡在什么条件」——渲染成「⛔ machine」对人是噪音，宁可留空走 next。
  const OWNER_ONLY = new Set(['human', 'machine', 'authorization', 'policy', 'none']);
  const stallText = (() => {
    const stall = row.stall;
    if (stall && typeof stall === 'object') return textOf(stall.note);
    const plainStall = textOf(stall);
    return OWNER_ONLY.has(plainStall.toLowerCase()) ? '' : plainStall;
  })();
  const artifacts = Array.isArray(row.artifacts) ? row.artifacts : [];
  return {
    id: row.id,
    title: String(row.title || '').slice(0, 40),
    status: row.status,
    lane: row.lane || 'human',
    origin: textOf(row.origin) || '',
    progress: planProgress(row.plan),
    next: textOf(row.next).replace(/\s+/g, ' ').trim().slice(0, 120),
    stall: stallText.slice(0, 40),
    stallNote: textOf(row.stallNote).replace(/\s+/g, ' ').trim().slice(0, 120),
    lastConclusion: textOf(row.conclusion).replace(/\s+/g, ' ').trim().slice(0, 80),
    hasArtifact: artifacts.length > 0 || Boolean(textOf(row.artifact)),
  };
}

/** Point the plan at the step this entry is about, by exact or partial title. */
function markStep(item, stepRef) {
  const wanted = textOf(stepRef);
  if (!wanted || !Array.isArray(item.plan)) return;
  let hit = false;
  for (const step of item.plan) {
    if (!hit && (step.title === wanted || step.title.includes(wanted))) {
      step.state = 'doing';
      hit = true;
    }
  }
}

/* ------------------------------------------------------------------ */
/* 拓扑（links）：一件事与另一件事可能有先后 / 阻塞 / 从属关系。条目上   */
/* 记指向别人的边，面板据此画全局关系图，并给每条算出「被谁指着」。      */
/* ------------------------------------------------------------------ */

const LINK_KINDS = new Set(['blocks', 'relates', 'parent']);

function normalizeLinks(raw, selfId) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw.slice(0, 8)) {
    const source = typeof entry === 'string' ? { to: entry } : entry && typeof entry === 'object' ? entry : null;
    if (!source) continue;
    const to = textOf(source.to);
    if (!/^f-\d+$/.test(to) || to === selfId) continue;
    const given = textOf(source.kind);
    const kind = LINK_KINDS.has(given) ? given : 'relates';
    const key = `${to}:${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ to, kind, note: textOf(source.note).slice(0, 120) });
  }
  return out;
}

/** Every edge whose BOTH ends are open items, plus the inbound list per item. */
function linkGraph(open) {
  const byId = new Map(open.map((item) => [item.id, item]));
  const edges = [];
  for (const item of open) {
    for (const link of Array.isArray(item.links) ? item.links : []) {
      if (!byId.has(link.to)) continue;
      edges.push({ from: item.id, to: link.to, kind: link.kind });
    }
  }
  const inbound = {};
  for (const edge of edges) {
    (inbound[edge.to] = inbound[edge.to] || []).push({ from: edge.from, kind: edge.kind });
  }
  return { edges, inbound };
}

/**
 * 机机条目（lane:'auto'）不许向人要东西：不建选择题 / 澄清题、不挂「等授权」、
 * 不进「待定」（那是人的搁置区）。收敛成机器自己的三种结局：继续 / 停下 / 放弃。
 * 返回是否改动过（调用方负责落盘）。
 */
function enforceMachineLane(item) {
  if (!item || item.lane !== 'auto') return false;
  // 人提的方向内问题不套这套紧箍咒：它可以挂「等人」、可以是选择题、可以搁进待定 ——
  // 人本来就要能干预它（2026-11-05 望月：这类条目不限制人类干预）。
  if (item.origin === 'human') return false;
  let changed = false;
  const kind = item.kind || 'task';
  if (kind === 'choice' || kind === 'clarify') {
    item.kind = 'task';
    item.options = [];
    item.issues = [];
    changed = true;
  }
  const owner = (item.stall && item.stall.owner) || 'machine';
  if (owner === 'human' || owner === 'authorization') {
    const why = textOf(item.stall && item.stall.note);
    item.stall = {
      owner: 'machine',
      note: `${why ? `原卡点：${why}；` : ''}机器车道不向人要授权，自己重试或放弃`,
    };
    changed = true;
  }
  if (item.status === 'pending') {
    item.status = 'blocked';
    item.next = textOf(item.next) || '机器自己停下（机机不往「待定」里放东西）';
    changed = true;
  }
  if (changed) item.updatedAt = Date.now();
  return changed;
}

/* ------------------------------------------------------------------ */
/* 经验（v0.65）：踩过的坑、定下的做法沉淀在这里；攒够了可以 promote 成 */
/* 真正的 skill（写 ~/.dsh/skills/<name>/SKILL.md，下个会话就能被选中）。   */
/* ------------------------------------------------------------------ */

const LESSON_MAX = 300;
const LESSON_DIGEST = 8;
const LESSON_STATUS = new Set(['active', 'retired', 'draft']);

function lessonSkillsDir() {
  return path.join(homeDir(), 'skills');
}

function normalizeLesson(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    id: textOf(src.id),
    title: textOf(src.title).slice(0, 120),
    body: textOf(src.body).slice(0, 4000),
    tags: shortList(src.tags).slice(0, 8),
    evidence: textOf(src.evidence).slice(0, 400),
    status: LESSON_STATUS.has(textOf(src.status)) ? textOf(src.status) : 'active',
    source: textOf(src.source).slice(0, 20) || 'human',
    sourceItemId: textOf(src.sourceItemId),
    sessionId: textOf(src.sessionId),
    createdAt: Number(src.createdAt || 0),
    updatedAt: Number(src.updatedAt || 0),
    promoted: src.promoted && typeof src.promoted === 'object' ? src.promoted : null,
    hits: Number(src.hits || 0),
    // 「同一个坑第几次」与「在注入里露过几次面」是两件事：前者靠 add 判重累加，后者靠每次注入
    // 的 Top-N 计数。分开记，升级规则才不用同一个数去猜两件事。（f-371）
    repeated: Number(src.repeated || 0),
    injected: Number(src.injected || 0),
    notes: Array.isArray(src.notes) ? src.notes.filter((row) => row && row.text).slice(-10) : [],
    escalatedAt: Number(src.escalatedAt || 0),
  };
}

function normalizeLessons(raw) {
  if (!Array.isArray(raw)) return [];
  const valid = raw.filter((entry) => entry && typeof entry.id === 'string');
  return trimLessons(valid).kept.map(normalizeLesson);
}

/**
 * f-488：经验库到上限时，淘汰谁？
 * 原来 normalizeLessons 用 `.slice(-LESSON_MAX)` = 保留最后 300 条，纯 FIFO：新经验进来挤掉**最老那条**，
 * 完全不看它被引用过几次、有没有升级成机制。结果是噪声活下来、资产被删（自我进化被自己的噪声吃掉）。
 * 现在的尺子（越小越先淘汰）：
 *   ① retired 最先走（它已经「不再注入」，留着只是备查）；
 *   ② 用得越少越先走：hits + injected×2（injected 是「它真的进过注入」的硬证据，权重更高）；
 *   ③ 同分更老先走（updatedAt 升序），再同分按原顺序。
 * 返回值保留原始顺序，避免每次载入把列表洗牌。
 */
function lessonValueScore(lesson) {
  if (textOf(lesson && lesson.status) === 'retired') return -1;
  return Number((lesson && lesson.hits) || 0) + Number((lesson && lesson.injected) || 0) * 2;
}

// f-570：刚写入的那条经验必须免于淘汰 —— 刚学的教训 hits/injected 天然是 0，按分数排必然先死
// （实测：lesson add 刚沉淀 l-640，同一次调用就把它按「价值分 0」淘汰掉了，等于白写）。

/**
 * 淘汰时先挑噪声：retired → 自检链式条目 → 从未被引用的 → 其余的按价值分。
 * 这样「价值分 0 但刚写」不会排在「价值分 0 的 200 条自检噪声」前面。
 */
function lessonNoiseRank(lesson) {
  const status = textOf(lesson && lesson.status);
  if (status === 'retired') return 0;
  const title = textOf(lesson && lesson.title);
  if (/^自检[：:]/.test(title)) return 1;
  const hits = Number((lesson && lesson.hits) || 0);
  const injected = Number((lesson && lesson.injected) || 0);
  if (!hits && !injected) return 2;
  return 3;
}

function trimLessons(list, max = LESSON_MAX, opts = {}) {
  const arr = Array.isArray(list) ? list : [];
  if (arr.length <= max) return { kept: arr, evicted: [] };
  // 只保护「这一次刚写进去的」那一条：72 小时窗口会把整库都算成新的（实测：刚 add 的 l-640
  // 因为价值分 0 被自己淘汰；但如果按「3 天内都保护」，库满时反而会退化成按时间淘汰）。
  const protectId = textOf(opts && opts.protectId);
  const isFresh = (lesson) => protectId && textOf(lesson && lesson.id) === protectId;
  const rows = arr.map((lesson, index) => ({
    lesson,
    index,
    fresh: isFresh(lesson),
    rank: lessonNoiseRank(lesson),
    score: lessonValueScore(lesson),
    at: Number((lesson && lesson.updatedAt) || 0),
  }));
  const byVictimOrder = (a, b) => a.rank - b.rank || a.score - b.score || a.at - b.at || a.index - b.index;
  // 保护期内的条目排在候选队尾：只有在「非保护的都不够淘汰数」时才动它们，且最老的先走。
  const candidates = [
    ...rows.filter((row) => !row.fresh).sort(byVictimOrder),
    ...rows.filter((row) => row.fresh).sort((a, b) => a.at - b.at || a.index - b.index),
  ];
  const dropCount = arr.length - max;
  const victims = candidates.slice(0, dropCount);
  const dropIdx = new Set(victims.map((row) => row.index));
  return {
    kept: arr.filter((_, index) => !dropIdx.has(index)),
    evicted: victims.map((row) => row.lesson),
  };
}

/** 标题归一：去掉空白与标点，用于判断「同一个坑」。 */
function normalizePit(text) {
  return textOf(text)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 同一个坑：归一后相等，或互相包含且短的一侧 ≥8 字。
 * 为什么不用「前 12 个字相同」：那种口径会把「自检：f-108…」和「自检：f-171…」判成同一条（历史上真发生过）。
 */
function samePit(a, b) {
  const x = normalizePit(a);
  const y = normalizePit(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const min = Math.min(x.length, y.length);
  return min >= 8 && (x.includes(y) || y.includes(x));
}

/** 每步注入的一小段：只给 id + 标题，细节让它去 lesson list 查（省 token）。 */
function lessonDigest(board) {
  const rows = normalizeLessons(board && board.lessons).filter((lesson) => lesson.status === 'active');
  if (!rows.length) return '';
  // 用得多的排前面：命中次数高的先注入；同样没被读过的按「露过面的次数」升序轮转，
  // 否则 300 条里永远只有最新的 12 条被注入（f-371 实测：全部 hits=0，排序退化成比 updatedAt）。
  const ranked = rows
    .slice()
    .sort(
      (a, b) =>
        Number(b.hits || 0) - Number(a.hits || 0) ||
        Number(a.injected || 0) - Number(b.injected || 0) ||
        Number(b.updatedAt || 0) - Number(a.updatedAt || 0),
    );
  const shown = ranked.slice(0, LESSON_DIGEST);
  const lines = shown.map((lesson) => {
    const marks = [];
    if (Number(lesson.hits || 0) > 0) marks.push(`读过${lesson.hits}次`);
    if (Number(lesson.repeated || 0) > 0) marks.push(`同坑${Number(lesson.repeated) + 1}次`);
    const suffix = marks.length ? ` · ${marks.join(' · ')}` : '';
    return `- ${lesson.id} ${lesson.title}${lesson.tags.length ? `（${lesson.tags.join('/')}）` : ''}${suffix}`;
  });
  const more = rows.length > shown.length ? `\n- …另有 ${rows.length - shown.length} 条，用 lesson list 查` : '';
  return `[经验] 已沉淀 ${rows.length} 条（自动收的，不用你采纳）。动手前先扫一眼标题，命中就先 lesson list 读全文再干；同一个坑再出现会自动并进同一条并计「同坑第几次」（≥2 次要升级成机制）；被读满 3 次会自动升级成 skill。\n${lines.join('\n')}${more}`;
}

function lessonLine(lesson) {
  const tag = lesson.status === 'draft' ? '草稿' : lesson.status;
  return `${lesson.id} [${tag}] ${lesson.title}${lesson.tags.length ? `（${lesson.tags.join('/')}）` : ''}${
    lesson.promoted && lesson.promoted.path ? ` → skill ${lesson.promoted.name}` : ''
  }`;
}

function lessonListText(board, args) {
  const query = textOf(args && args.query).toLowerCase();
  const tag = textOf(args && args.tag).toLowerCase();
  const includeRetired = Boolean(args && args.all);
  const limit = Math.max(1, Math.min(50, Number((args && args.limit) || 12)));
  // 全量留一份：下面的 rows 只用于「显示哪些」，落盘必须写回全量（含退役的）。
  // 写回 rows 会把退役经验一次 list 顺手删掉，写回未定义的 `lessons` 则直接抛错（f-51）。
  const all = normalizeLessons(board.lessons);
  let rows = all;
  // 默认给「在用 + 草稿」：草稿是自动从收尾焦点里收来的，采纳后才算数。
  if (!includeRetired) rows = rows.filter((lesson) => lesson.status !== 'retired');
  if (tag) rows = rows.filter((lesson) => lesson.tags.some((entry) => entry.toLowerCase() === tag));
  if (query) {
    rows = rows.filter((lesson) =>
      `${lesson.title}\n${lesson.body}\n${lesson.tags.join(' ')}`.toLowerCase().includes(query),
    );
  }
  const shown = rows.slice(-limit).reverse();
  if (!shown.length) return '经验库里没有匹配的条目。';
  // 被查过 = 被用过：命中次数累加，攒够自动升级成 skill（见 autoMaintain）。
  for (const lesson of shown) lesson.hits = Number(lesson.hits || 0) + 1;
  board.lessons = all;
  const lines = shown.map((lesson) => `${lessonLine(lesson)}：${lesson.body.replace(/\s+/g, ' ').slice(0, 100)}`);
  return `经验 ${rows.length} 条（显示 ${shown.length} 条，最近的在前）：\n${lines.join('\n')}`;
}

function slugify(name, fallback) {
  const cleaned = textOf(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

/** 把一条经验写成真正的 skill：~/.dsh/skills/<name>/SKILL.md。 */
function promoteLesson(lesson, wanted) {
  const name = slugify(wanted, `lesson-${lesson.id}`);
  const dir = path.join(lessonSkillsDir(), name);
  fs.mkdirSync(dir, { recursive: true });
  const trigger = lesson.tags.length ? lesson.tags.join('、') : lesson.title;
  const description = `${lesson.title}。Use when 遇到${trigger}这类问题，或需要复现这条经验里的判断依据。`;
  const body = [
    '---',
    `name: ${name}`,
    `description: ${description.replace(/\n/g, ' ')}`,
    '---',
    '',
    `# ${lesson.title}`,
    '',
    `> 沉淀自焦点台经验 ${lesson.id}（${new Date(lesson.createdAt || Date.now()).toLocaleDateString('zh-CN')}）。`,
    lesson.evidence ? `> 证据：${lesson.evidence}` : '',
    lesson.sourceItemId ? `> 出处：${lesson.sourceItemId}` : '',
    '',
    lesson.body || '（还没有正文）',
    '',
  ]
    .filter((line, index, all) => !(line === '' && all[index - 1] === ''))
    .join('\n');
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, body, 'utf8');
  return { name, path: file };
}

function lessonAction(board, args, sessionId, now) {
  const action = textOf(args && args.action) || 'list';
  const lessons = normalizeLessons(board.lessons);
  if (action === 'list') return { ok: true, text: lessonListText(board, args) };
  if (action === 'add') {
    const title = textOf(args.title);
    if (!title) return { ok: false, text: 'add 需要 title（一句话说清这条经验）。' };
    // 同一个坑再出现：不建第二条，给旧条目记 repeated + 把新证据补进 notes。
    // 判据是「标题归一后相等 / 互相包含」（samePit），不是前 N 个字相同 —— 后者会把
    // 「自检：f-108…」和「自检：f-171…」判成一条，历史上真发生过。
    const samePitLesson = lessons.find((lesson) => lesson.status === 'active' && samePit(lesson.title, title));
    if (samePitLesson) {
      samePitLesson.repeated = Number(samePitLesson.repeated || 0) + 1;
      samePitLesson.updatedAt = now;
      samePitLesson.notes = Array.isArray(samePitLesson.notes) ? samePitLesson.notes : [];
      const extra = [
        textOf(args.body) ? `再次遇到：${textOf(args.body).slice(0, 300)}` : '',
        textOf(args.evidence) ? `证据：${textOf(args.evidence).slice(0, 300)}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      if (extra) samePitLesson.notes.push({ at: now, text: extra });
      board.lessons = lessons;
      return {
        ok: true,
        id: samePitLesson.id,
        text: `同一个坑第 ${samePitLesson.repeated + 1} 次：并入 ${samePitLesson.id}「${samePitLesson.title}」，repeated=${samePitLesson.repeated}，没有重复建条目。repeated ≥2 会被 autoMaintain 自动标成「该升级成机制」。`,
      };
    }
    const duplicate = lessons.find((lesson) => lesson.status === 'active' && lesson.title === title);
    if (duplicate) return { ok: true, id: duplicate.id, text: `已有同名经验 ${duplicate.id}，没重复建。用 lesson update 补正文。` };
    board.lessonSeq = Number(board.lessonSeq || 0) + 1;
    const lesson = normalizeLesson({
      id: `l-${board.lessonSeq}`,
      title,
      body: textOf(args.body),
      tags: args.tags,
      evidence: textOf(args.evidence),
      sourceItemId: textOf(args.source),
      sessionId,
      createdAt: now,
      updatedAt: now,
      status: 'active',
    });
    lessons.push(lesson);
    const trimmed = trimLessons(lessons, LESSON_MAX, { protectId: lesson.id });
    board.lessons = trimmed.kept;
    // f-488：淘汰必须留痕，不许静默丢 —— 否则「哪条经验被挤掉了」永远查不出来。
    if (trimmed.evicted.length) {
      logAction(board, 'lesson', 'lesson-evicted', {
        entered: lesson.id,
        count: trimmed.evicted.length,
        evicted: trimmed.evicted.map((row) => ({
          id: textOf(row.id),
          title: textOf(row.title).slice(0, 40),
          score: lessonValueScore(row),
          status: textOf(row.status),
        })),
        why: '按价值淘汰（f-570 口径）：刚写入的这条受保护 → 其余先挑噪声（retired → 自检链式 → 从未引用 → hits+injected×2 升序）→ 更老先走',
      });
    }
    return {
      ok: true,
      id: lesson.id,
      text: `已沉淀经验 ${lesson.id}：${lesson.title}${trimmed.evicted.length ? `（库满，按价值淘汰了 ${trimmed.evicted.map((row) => textOf(row.id)).join('/')}，已留痕 lesson-evicted）` : ''}`,
    };
  }
  const lesson = lessons.find((entry) => entry.id === textOf(args.id));
  if (!lesson) return { ok: false, text: `找不到经验 ${textOf(args.id)}，先用 lesson list 看现有 id。` };
  if (action === 'update') {
    if (args.title !== undefined) lesson.title = textOf(args.title).slice(0, 120) || lesson.title;
    if (args.body !== undefined) lesson.body = textOf(args.body).slice(0, 4000);
    if (args.tags !== undefined) lesson.tags = shortList(args.tags).slice(0, 8);
    if (args.evidence !== undefined) lesson.evidence = textOf(args.evidence).slice(0, 400);
    if (args.status !== undefined && LESSON_STATUS.has(textOf(args.status))) lesson.status = textOf(args.status);
    lesson.updatedAt = now;
    board.lessons = lessons;
    return { ok: true, id: lesson.id, text: `已更新经验 ${lessonLine(lesson)}` };
  }
  if (action === 'retire' || action === 'drop') {
    lesson.status = 'retired';
    lesson.updatedAt = now;
    board.lessons = lessons;
    return { ok: true, id: lesson.id, text: `经验 ${lesson.id} 已退役（还查得到，不再注入）。` };
  }
  if (action === 'promote') {
    if (lesson.status !== 'active') return { ok: false, text: '退役的经验不升级成 skill，先 lesson update 改回 active。' };
    const written = promoteLesson(lesson, args.name);
    lesson.promoted = { at: now, name: written.name, path: written.path };
    lesson.updatedAt = now;
    board.lessons = lessons;
    return {
      ok: true,
      id: lesson.id,
      text: `经验 ${lesson.id} 已升级成 skill「${written.name}」，写在 ${written.path}（下次会话的技能目录里会出现）。`,
    };
  }
  return { ok: false, text: `未知动作 ${action}：add / list / update / retire / promote。` };
}

function lessonRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') {
    const board = loadBoard();
    return sendJson(res, 200, { lessons: normalizeLessons(board.lessons) });
  }
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  return (async () => {
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
    }
    const board = loadBoard();
    const result = lessonAction(board, body, '', Date.now());
    if (result.ok) {
      if (textOf(body.action) !== 'list') {
        logAction(board, 'human', `lesson-${textOf(body.action) || 'list'}`, { lessonId: textOf(result.id) || '' });
      }
      saveBoard(board);
    }
    return sendJson(res, result.ok ? 200 : 400, { ...result, lessons: normalizeLessons(board.lessons) });
  })();
}

/* ------------------------------------------------------------------ */
/* 工具（v0.66）：CLI / MCP / 可执行代码 / 插件自带能力的留档。          */
/* 只登记「怎么用」，不负责执行 —— 真正跑还是要走 ops shell 与授权。      */
/* ------------------------------------------------------------------ */

const TOOLBOX_MAX = 300;
const TOOLBOX_DIGEST = 8;
const TOOLBOX_KINDS = new Set(['cli', 'mcp', 'script', 'internal', 'http']);
const TOOLBOX_STATUS = new Set(['active', 'retired']);
// 每天自动探一次的本机命令：只收「确实在 PATH 上」的，不用人填。
const TOOLBOX_PROBE = [
  'git',
  'node',
  'npm',
  'pnpm',
  'python',
  'python3',
  'psql',
  'ssh',
  'scp',
  'curl',
  'wget',
  'docker',
  'ffmpeg',
  'rg',
  'jq',
  'tar',
  'unzip',
  'make',
  'pwsh',
];
const AUTO_TOOL_PER_RUN = 8;

function normalizeToolEntry(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    id: textOf(src.id),
    name: textOf(src.name).slice(0, 80),
    kind: TOOLBOX_KINDS.has(textOf(src.kind)) ? textOf(src.kind) : 'cli',
    command: textOf(src.command).slice(0, 2000),
    cwd: textOf(src.cwd).slice(0, 300),
    purpose: textOf(src.purpose).slice(0, 600),
    example: textOf(src.example).slice(0, 1000),
    tags: shortList(src.tags).slice(0, 8),
    status: TOOLBOX_STATUS.has(textOf(src.status)) ? textOf(src.status) : 'active',
    source: textOf(src.source).slice(0, 20) || 'human',
    hits: Number(src.hits || 0),
    missing: Number(src.missing || 0),
    verifiedAt: Number(src.verifiedAt || 0),
    lastResult: textOf(src.lastResult).slice(0, 200),
    createdAt: Number(src.createdAt || 0),
    updatedAt: Number(src.updatedAt || 0),
  };
}

function normalizeTools(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry) => entry && typeof entry.id === 'string').slice(-TOOLBOX_MAX).map(normalizeToolEntry);
}

/** 插件自带的四个工具 + 本地命令，装好就有一份可用清单，不用人先手填。 */
function seedTools(now) {
  const builtin = [
    ['focus', 'internal', '焦点账本：open / update / close / drop / list / review / decide / auto / brief', 'focus list', '所有跨会话待办与结论都记在这，不要在聊天里许愿。'],
    ['grant', 'internal', '授权台账：list / check / upsert / remove，回答「这类操作是否已授权」', "grant check category='deploy'", '动手前先查，allow 直接做、ask 才问人。'],
    ['lesson', 'internal', '经验库：add / list / update / retire / promote（可升级成真正的 skill）', 'lesson list', '同一个坑第二次出现就来这留一条，别靠记性。'],
    ['toolbox', 'internal', '本页：CLI / MCP / 可执行代码的留档。add / list / update / retire / check', 'toolbox list', '要用外部命令前先查这里，别凭记忆拼参数。'],
    ['git', 'cli', '版本控制：本阵列 8 个仓都在 C:\\Users\\tieshou\\supertrend_array\\array 下', 'git status --porcelain', '提交前先看 status；禁止 git add -A。'],
    ['node', 'cli', "Node.js 运行时（本机 v24）；插件自检用 node --check <file>", 'node --check index.js', '改完 js 先跑一遍语法检查，再谈功能。'],
    ['curl', 'cli', '探本机 HTTP 路由（焦点台路由前缀 /focus-board 或 /api/focus-board）', 'curl -s http://127.0.0.1:59492/focus-board/board', '宿主重载后用它确认新路由 200。'],
    ['pwsh', 'cli', 'Windows PowerShell：注册表 / 服务 / 系统级操作（bash 工具优先，这里只放必要的）', 'pwsh -Command "Get-Service"', '能用 bash 就别切，两种语法混用是事故源。'],
  ];
  return builtin.map(([name, kind, purpose, example, note], index) => ({
    id: `t-${index + 1}`,
    name,
    kind,
    command: '',
    cwd: '',
    purpose: `${purpose}${note ? `　${note}` : ''}`,
    example,
    tags: kind === 'internal' ? ['focus-board'] : ['local'],
    status: 'active',
    source: 'builtin',
    verifiedAt: 0,
    lastResult: '',
    createdAt: now,
    updatedAt: now,
  }));
}

function toolDigest(board) {
  const rows = normalizeTools(board && board.tools).filter((entry) => entry.status === 'active');
  if (!rows.length) return '';
  // 用得多的、最近查过还活着的排前面：机器每次先看到最可能用得上的那几个。
  const ranked = rows
    .slice()
    .sort(
      (a, b) =>
        Number(b.hits || 0) - Number(a.hits || 0) ||
        Number(b.verifiedAt || 0) - Number(a.verifiedAt || 0) ||
        Number(a.missing || 0) - Number(b.missing || 0),
    );
  const shown = ranked.slice(0, TOOLBOX_DIGEST);
  const lines = shown.map((entry) => `- ${entry.id} ${entry.name}（${entry.kind}）${entry.purpose.slice(0, 60)}`);
  const more = rows.length > shown.length ? `\n- …另有 ${rows.length - shown.length} 个，用 toolbox list 查` : '';
  return `[工具] 留档 ${rows.length} 个（自动收的，不用你维护）。要用前先查，别凭记忆拼参数；新接上的用 toolbox add，用完发现不对就 update/retire。\n${lines.join('\n')}${more}`;
}

function toolLine(entry) {
  return `${entry.id} [${entry.kind}/${entry.status}] ${entry.name}${entry.command ? ` — ${entry.command.slice(0, 60)}` : ''}`;
}

function toolboxListText(board, args) {
  const query = textOf(args && args.query).toLowerCase();
  const kind = textOf(args && args.kind);
  const includeRetired = Boolean(args && args.all);
  const limit = Math.max(1, Math.min(50, Number((args && args.limit) || 12)));
  const all = normalizeTools(board.tools);
  let rows = all;
  if (!includeRetired) rows = rows.filter((entry) => entry.status === 'active');
  if (kind) rows = rows.filter((entry) => entry.kind === kind);
  if (query) {
    rows = rows.filter((entry) =>
      `${entry.name}\n${entry.purpose}\n${entry.command}\n${entry.example}\n${entry.tags.join(' ')}`
        .toLowerCase()
        .includes(query),
    );
  }
  const shown = rows.slice(0, limit);
  if (!shown.length) return '工具台账里没有匹配的条目。';
  // 查过 = 用过：命中次数累加，用来排序注入（也用来判断哪些其实没人用）。
  for (const entry of shown) entry.hits = Number(entry.hits || 0) + 1;
  board.tools = all;
  const lines = shown.map((entry) =>
    [
      toolLine(entry),
      entry.purpose ? `  用途：${entry.purpose}` : '',
      entry.example ? `  例：${entry.example}` : '',
      entry.cwd ? `  目录：${entry.cwd}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
  return `工具 ${rows.length} 个（显示 ${shown.length}）：\n${lines.join('\n')}`;
}

/** 只做「这个命令在不在」的只读探测，不执行参数。 */
function whichCommand(name) {
  const cmd = textOf(name).split(/\s+/)[0];
  if (!cmd) return { ok: false, text: '没有命令名可查' };
  try {
    const finder = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(finder, [cmd], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return { ok: true, text: textOf(out.split(/\r?\n/)[0]).slice(0, 200) };
  } catch {
    return { ok: false, text: `没找到 ${cmd}` };
  }
}

function toolboxAction(board, args, now) {
  const action = textOf(args && args.action) || 'list';
  const entries = normalizeTools(board.tools);
  if (action === 'list') return { ok: true, text: toolboxListText(board, args) };
  if (action === 'add') {
    const name = textOf(args.name);
    if (!name) return { ok: false, text: 'add 需要 name（工具名，比如 psql / mcp:github）。' };
    if (entries.some((entry) => entry.status === 'active' && entry.name === name)) {
      return { ok: false, text: `已有同名工具 ${name}，用 toolbox update 改它。` };
    }
    board.toolSeq = Number(board.toolSeq || 0) + 1;
    const entry = normalizeToolEntry({
      id: `t-${board.toolSeq}`,
      name,
      kind: textOf(args.kind) || 'cli',
      command: textOf(args.command),
      cwd: textOf(args.cwd),
      purpose: textOf(args.purpose),
      example: textOf(args.example),
      tags: args.tags,
      source: 'ai',
      createdAt: now,
      updatedAt: now,
    });
    entries.push(entry);
    board.tools = entries;
    return { ok: true, id: entry.id, text: `已留档工具 ${entry.id}：${entry.name}` };
  }
  const entry = entries.find((row) => row.id === textOf(args.id) || row.name === textOf(args.id));
  if (!entry) return { ok: false, text: `找不到工具 ${textOf(args.id)}，先用 toolbox list 看现有 id。` };
  if (action === 'update') {
    if (args.name !== undefined) entry.name = textOf(args.name).slice(0, 80) || entry.name;
    if (args.kind !== undefined && TOOLBOX_KINDS.has(textOf(args.kind))) entry.kind = textOf(args.kind);
    if (args.command !== undefined) entry.command = textOf(args.command).slice(0, 2000);
    if (args.cwd !== undefined) entry.cwd = textOf(args.cwd).slice(0, 300);
    if (args.purpose !== undefined) entry.purpose = textOf(args.purpose).slice(0, 600);
    if (args.example !== undefined) entry.example = textOf(args.example).slice(0, 1000);
    if (args.tags !== undefined) entry.tags = shortList(args.tags).slice(0, 8);
    if (args.status !== undefined && TOOLBOX_STATUS.has(textOf(args.status))) entry.status = textOf(args.status);
    entry.updatedAt = now;
    board.tools = entries;
    return { ok: true, id: entry.id, text: `已更新 ${toolLine(entry)}` };
  }
  if (action === 'retire') {
    entry.status = 'retired';
    entry.updatedAt = now;
    board.tools = entries;
    return { ok: true, id: entry.id, text: `工具 ${entry.name} 已退役（还查得到，不再注入）。` };
  }
  if (action === 'check') {
    const probe = whichCommand(entry.name);
    entry.verifiedAt = now;
    entry.lastResult = probe.text;
    entry.updatedAt = now;
    board.tools = entries;
    return { ok: true, id: entry.id, text: probe.ok ? `${entry.name} 在：${probe.text}` : `${entry.name} 不在本机 PATH 上` };
  }
  if (action === 'scan') {
    // 手动触发一次全量自动维护（工具 / 经验 / 授权 / 凭证）。
    const report = autoMaintain(board, now);
    return {
      ok: true,
      text: `自动维护完成：工具 +${report.tools}、经验草稿 +${report.lessons}、授权 +${report.grants}、凭证名 +${report.secrets}`,
    };
  }
  return { ok: false, text: `未知动作 ${action}：add / list / update / retire / check / scan。` };
}

function toolboxRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') {
    const board = loadBoard();
    return sendJson(res, 200, { tools: normalizeTools(board.tools) });
  }
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  return (async () => {
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
    }
    const board = loadBoard();
    const result = toolboxAction(board, body, Date.now());
    if (result.ok) {
      if (textOf(body.action) !== 'list') {
        logAction(board, 'human', `toolbox-${textOf(body.action)}`, { toolId: textOf(result.id) || '' });
      }
      saveBoard(board);
    }
    return sendJson(res, result.ok ? 200 : 400, { ...result, tools: normalizeTools(board.tools) });
  })();
}

/* ------------------------------------------------------------------ */
/* 自动维护（v0.67）：工具 / 经验 / 授权 / 凭证四个台账自己长。          */
/* 原则：只从「已经发生的事实」里登记，不猜、不编；凭证只记名字不记值。    */
/* ------------------------------------------------------------------ */

const AUTO_SCAN_MAX = 200;
// 经验草稿：自动收的只保留最近这么多个，超出的自动退役（还查得到，不删）。
const AUTO_LESSON_KEEP = 12;
const AUTO_LESSON_PER_RUN = 8;

/** 只登记环境变量名：从焦点台自己的 env 与工作区 .env* 里读 KEY=，值一律丢弃。 */
function scanSecretNames() {
  const out = [];
  const seen = new Set();
  const files = [];
  const secretsDir = path.dirname(SECRET_FILE);
  try {
    for (const name of fs.readdirSync(secretsDir)) {
      if (/\.env$/i.test(name)) files.push(path.join(secretsDir, name));
    }
  } catch {
    /* 目录不在就算了 */
  }
  const root = configText('arrayRoot') || process.cwd();
  for (const name of ['.env', '.env.local', '.env.dev']) {
    const file = path.join(root, name);
    if (fs.existsSync(file)) files.push(file);
  }
  for (const file of files) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const matched = line.match(/^\s*([A-Z][A-Z0-9_]{1,60})\s*=/);
      if (!matched) continue;
      const key = matched[1];
      if (seen.has(key)) continue;
      seen.add(key);
      const short = file.startsWith(secretsDir)
        ? `~/.dsh/secrets/${path.basename(file)}`
        : path.relative(root, file) || path.basename(file);
      out.push({ key, source: `file:${short}`, present: true, at: Date.now() });
      if (out.length >= AUTO_SCAN_MAX) return out;
    }
  }
  return out;
}

/** DSH 里装了哪些插件：读 profile 的 package.json 依赖，作为「工具台账」的自动底料。 */
function scanInstalledPlugins() {
  const out = [];
  const bases = [];
  const profilesRoot = path.join(homeDir(), 'profiles');
  try {
    for (const name of fs.readdirSync(profilesRoot)) {
      const file = path.join(profilesRoot, name, 'package.json');
      if (fs.existsSync(file)) bases.push(file);
    }
  } catch {
    /* 没有 profiles 目录 */
  }
  for (const file of bases.slice(0, 3)) {
    let pkg = null;
    try {
      pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    const deps = Object.keys((pkg && pkg.dependencies) || {});
    for (const dep of deps) {
      let desc = '';
      try {
        const depPkg = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'node_modules', dep, 'package.json'), 'utf8'));
        desc = textOf(depPkg.description);
      } catch {
        desc = '';
      }
      out.push({
        name: dep,
        kind: 'internal',
        purpose: (desc || '已安装的 DSH 插件').slice(0, 160),
        tags: ['dsh-plugin'],
      });
      if (out.length >= 60) return out;
    }
  }
  return out;
}

/**
 * 自检 + 自修（f-345）——「BE WATER」的可执行那一半。
 *
 * 信条 15 说：规则只定边界不定形状，容器不合适就换容器。这句话落到代码上就是这个函数：
 * 账本每隔几小时量一次自己的形状（引用还成不成立、卡点还成不成立、方向的「说」和「做」对得上吗），
 * 形状对了就什么都不做；不对就**当场改形状**（能安全修的修），改不了的落成一条机器待办。
 *
 * 为什么需要它：此前已有零散自愈（代码新鲜度 f-203、依据指纹、等重载复活 f-256、经验自动收），
 * 但都是各管一段且**只报不做** —— 大方向日报里的「矛盾点」列出来没人处置，悬空引用越积越多，
 * 人得自己盯着看。自检把「发现 → 分类 → 处置 → 留痕」收成一条链：
 *   · fix：不改业务判断的（悬空方向/悬空关联/卡点已满足）—— 直接修；
 *   · item：需要判断或动手的（方向自相矛盾、说好要跑没跑、收尾无产物）—— 落成机机条目，去重 3 天。
 */
const DOCTOR_DEDUP_MS = 3 * 86400000;
const DOCTOR_TITLE_PREFIX = '自检：';

/**
 * f-711：这条是「自检/doctor 自己开的条目」吗？—— 判定只写一份，别到处复制条件。
 * 为什么重要：自检条目常常在标题里带「部署/迁移/上线」字样（因为它在检查那些动作），
 * 于是会被「高风险」正则误算进分母，把覆盖率指标长期压红（实测 52 条里 19 条是自检）。
 */
function isSelfCheckItem(item) {
  return String((item && item.source) || '') === 'doctor' || textOf(item && item.title).startsWith(DOCTOR_TITLE_PREFIX);
}
const DOCTOR_MAX_PER_KIND = 5;
// f-686：`DOCTOR_MAX_PER_KIND` 是**每个判据类别**各 5 条，类别一多就会一轮灌进来十几条模板活
// （实测 03:58 一轮补了 13 条「自检：…」，车道从可推进 0 跳到 14，每条都是「核一下/补一句」）。
// 所以再加两道总量闸：单轮最多新建 3 条、在办自检条目总数不超过 8 条。
const DOCTOR_OPEN_PER_ROUND_MAX = 3;
const DOCTOR_OPEN_TOTAL_MAX = 8;

function doctorDayStart(now) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** 卡点里写的是哪一类授权（只认能落到授权台账 category 的那几种；认不出就不动）。 */
function doctorGrantCategory(note) {
  const text = textOf(note);
  if (/git-push|\bpush\b/.test(text)) return 'git-push';
  if (/合并|merge/.test(text)) return 'merge';
  if (/生产库写|db-write-prod/.test(text)) return 'db-write-prod';
  if (/部署|deploy/.test(text)) return 'deploy';
  if (/花钱|api-spend/.test(text)) return 'api-spend';
  return '';
}

/**
 * f-414：这条 blocked 是不是「合法等待态」——在等外部条件、且已经写清在等什么。
 *
 * 判成等待态的两类：
 *   · 等宿主重载（`RELOAD_STALL_RE` 命中 stall.note / next；代码已提交，重载后由
 *     reviveReloadBlocked 自动复活）；
 *   · 等授权 / 等人回填（stall.owner = authorization | human）。
 * 这两类与同方向里 done 的条目**不是同一件事**，不该被判成「对完成的判断不一致」。
 */
function isWaitingOnExternal(item) {
  const stall = item && item.stall && typeof item.stall === 'object' ? item.stall : {};
  const owner = textOf(stall.owner);
  if (owner === 'authorization' || owner === 'human') return true;
  const blob = `${textOf(stall.note)} ${textOf(item && item.next)}`;
  return RELOAD_STALL_RE.test(blob);
}

/**
 * f-535：七品质注册表 —— 让「判据本身也能被 doctor 检查」这句不再是空话。
 * 每条品质配一个**当场可算**的 probe，返回 { state: 'ok' | 'gap' | 'no-data', detail }。
 * 三态是刻意的：没有样本（no-data）不等于机制坏了（gap），别把「还没数据」当红灯报出来。
 */
function qualitySnapshot(board, now = Date.now()) {
  const items = Array.isArray(board.items) ? board.items : [];
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const waste = sched.waste && typeof sched.waste === 'object' ? sched.waste : null;
  const out = [];
  const add = (id, name, state, detail) => out.push({ id, name, state, detail });

  // 1 懂人类：同类题按题类计票（≥3 票）**且**「改口径只改一处」成立
  {
    // f-746：四条守则摘要的唯一出处是插件自带的 `docs/守则-摘要.md`（不是人的 outline.md）。
    // 这里把它当懂人类的子判据：「改口径只改一处」只有在摘要真有出处时才算成立。
    const missingRules = compactRuleLines()
      .filter((line) => /⚠/.test(line))
      .map((line) => line.slice(0, 2));
    const log = Array.isArray(board.choiceLog) ? board.choiceLog : [];
    // f-731：老记录里没有 choiceClass，但 `choiceClassOfEntry` 能按 itemId 回算 ——
    // 以前探针直接按 row.choiceClass 过滤，把 3 条老记录全丢了，于是永远 no-data。
    // 同一事实只留一个算法：这里只调那个函数，不再自己写一套。
    const withClass = log
      .map((row) => ({ row, cls: choiceClassOfEntry(board, row) }))
      .filter((entry) => textOf(entry.cls));
    const recentAuto = log.filter((row) => row && row.auto === true && now - Number(row.at || 0) <= 86400000);
    if (missingRules.length) {
      add(
        'know-human',
        '懂人类',
        'gap',
        `注入摘要里有 ${missingRules.length} 条守则在 outline.md 找不到出处：${missingRules.join('、')}（违反「改口径只改一处」）`,
      );
    } else if (!log.length) add('know-human', '懂人类', 'no-data', 'choiceLog 还是空的（没有同类选择题样本）');
    else if (!withClass.length) add('know-human', '懂人类', 'no-data', `${log.length} 条记录回算不出题类（题目已被删/无 itemId）`);
    else {
      const tally = new Map();
      for (const entry of withClass) tally.set(entry.cls, (tally.get(entry.cls) || 0) + 1);
      const ranked = [...tally.entries()].sort((a, b) => b[1] - a[1]);
      const best = ranked.length ? ranked[0][1] : 0;
      const top3 = ranked.slice(0, 3).map(([cls, n]) => `${cls}×${n}`).join(' / ');
      const autoWithoutClass = recentAuto.length && !recentAuto.some((row) => textOf(choiceClassOfEntry(board, row)));
      if (autoWithoutClass) add('know-human', '懂人类', 'gap', `24 小时内 ${recentAuto.length} 条自动拍板都回算不出题类（没按题类计票）`);
      else if (best >= 3) add('know-human', '懂人类', 'ok', `最大同类票数 ${best}（已够自动拍板）· ${top3}`);
      else add('know-human', '懂人类', 'no-data', `最大同类票数 ${best}，还差 ${3 - best} 票才够自动拍板 · ${top3}`);
    }
  }

  // 2 主动：机器轮次在转，且最近 2 小时内有派发
  {
    const rounds = Number((waste && waste.rounds) || 0);
    // f-601：判断「主动源还活着」要看**每 tick 都写**的信号（lastTick / 最近一次空转记账），
    // 不要读 autoAt —— 那是 1 小时一次的节流标记，被旧快照抹掉时会把「刚跑过」误报成「几小时没跑」。
    const last = Math.max(
      Number(sched.lastTick || 0),
      Number((waste && waste.lastNoopAt) || 0),
      Number(sched.autoAt || 0),
    );
    if (!rounds) add('proactive', '主动', 'gap', 'waste.rounds=0（机机轮次一次都没记）');
    else if (last && now - last <= 2 * 3600000) add('proactive', '主动', 'ok', `${rounds} 轮，最近派发 ${Math.round((now - last) / 60000)} 分钟前`);
    else add('proactive', '主动', 'gap', `${rounds} 轮，但最近派发在 ${last ? Math.round((now - last) / 3600000) + ' 小时前' : '从没记过'}`);
  }

  // 3 干活利索：空转率 ≤ 50%
  // f-720：以前探针用累计计数器（86%，含全部历史），报告用 effectiveRate（近样本 + 状态分桶）；
  // 同一时刻两个相反结论。现在探针**照抄 effectiveRate 的口径**（同分桶、同 rate=null 规则），
  // 由 `test/waste-metric-parity.mjs` 在两份实现上逐字段比对，分叉即红。
  // （不能直接 import：98 个单测会把 index.js 复制到 test/.tmp/ 再 import，相对子模块解析失败。）
  {
    const w = (board.sched && board.sched.waste) || {};
    const rounds = Number(w.rounds || 0);
    const noop = Number(w.noop || 0);
    const itemsAll = Array.isArray(board.items) ? board.items : [];
    const statusOf = new Map(itemsAll.filter((it) => it && it.id).map((it) => [String(it.id), String(it.status || '')]));
    const perItem = new Map();
    for (const row of Array.isArray(w.recent) ? w.recent : []) {
      const id = String((row && row.itemId) || '');
      if (!id) continue;
      perItem.set(id, (perItem.get(id) || 0) + 1);
    }
    let included = 0;
    let excludedClosed = 0;
    for (const [id, count] of perItem) {
      const st = statusOf.get(id);
      if (st === 'open' || st === 'doing') included += count;
      else if (st === 'done' || st === 'blocked' || st === 'dropped') excludedClosed += count;
    }
    const total = included + excludedClosed;
    const advanceable = itemsAll.filter((it) => isMachineLane(it) && (it.status === 'open' || it.status === 'doing')).length;
    const rate = advanceable > 0 && total > 0 ? included / total : null;
    const cumRate = rounds > 0 ? noop / rounds : 0;
    const cumText = `${Math.round(cumRate * 100)}%（${noop}/${rounds}，累计含历史，仅供参考）`;
    if (!rounds) add('efficient', '干活利索', 'no-data', '还没有空转统计');
    else if (rate === null || included === 0) {
      // 近样本全落在已收尾/已停条目上时不能判 ok —— 那等于「没有证据也说好」。
      add('efficient', '干活利索', 'no-data', `当前效率 N/A（近 ${total} 条空转样本全在已收尾/已停条目上，可推进 ${advanceable} 条） · ${cumText}`);
    } else {
      add('efficient', '干活利索', rate <= 0.5 ? 'ok' : 'gap', `当前口径 ${Math.round(rate * 100)}%（近 ${total} 条样本里仍在办 ${included} 条，已收尾/已停 ${excludedClosed} 条不计，上限 50%） · ${cumText}`);
    }
  }

  // 4 留痕：**近 7 天**新增的 done 条目里「没 artifact 也没证据结论」的比例 ≤ 5%
  // f-600：判据不能永远红 —— 存量几十条历史条目永远补不回来，混在一起算会让这条指标失去信号。
  // 口径改成「新账按新规」：达标看近 7 天，存量债单独报数（不隐藏，但它不再是「永远异常」）。
  {
    const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
    const dones = items.filter((item) => item && item.status === 'done');
    const isBare = (item) => {
      const hasArtifact = (Array.isArray(item.artifacts) && item.artifacts.length > 0) || textOf(item.artifact);
      return !hasArtifact && !conclusionHasEvidence(item);
    };
    const recent = dones.filter((item) => Number(item.updatedAt || 0) >= now - RECENT_MS);
    const scope = recent.length >= 20 ? recent : dones;
    const scopeName = scope === recent ? '近 7 天' : '全场（近 7 天样本不足 20）';
    if (!dones.length) add('trace', '留痕', 'no-data', '还没有收尾条目');
    else {
      const bare = scope.filter(isBare);
      const debt = dones.filter(isBare);
      const rate = bare.length / scope.length;
      add(
        'trace',
        '留痕',
        rate <= 0.05 ? 'ok' : 'gap',
        `${scopeName}无产物且无证据 ${bare.length}/${scope.length}（${Math.round(rate * 100)}%，上限 5%）· 存量债 ${debt.length}/${dones.length}`,
      );
    }
  }

  // 5 不怕犯错：**近 7 天**高风险 done 的 rollback 覆盖率 ≥ 80%（存量债单独报数，口径理由同第 4 条）
  {
    const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
    const riskyAll = items.filter(
      (item) =>
        item &&
        item.status === 'done' &&
        (HIGH_RISK_GRANTS.has(textOf(item.grantCategory)) || HIGH_RISK_TEXT.test(textOf(item.title))),
    );
    // f-711：**自检条目不算高风险动作** —— 它们的标题里常带「部署/迁移/上线」（因为检查的就是这些），
    // 被正则命中后一直充在分母里，把覆盖率长期压红（实测全量 52 = 自检 19 + 真实 33）。
    const riskyReal = riskyAll.filter((item) => !isSelfCheckItem(item));
    const excludedSelf = riskyAll.length - riskyReal.length;
    if (!riskyAll.length) add('safe', '不怕犯错', 'no-data', '没有高风险收尾条目');
    else if (!riskyReal.length) add('safe', '不怕犯错', 'no-data', `只有自检条目被认成高风险（${excludedSelf} 条），没有真实的高风险收尾动作`);
    else {
      const recent = riskyReal.filter((item) => Number(item.updatedAt || 0) >= now - RECENT_MS);
      const scope = recent.length >= 10 ? recent : riskyReal;
      const scopeName = scope === recent ? '近 7 天' : '全场（近 7 天样本不足 10）';
      const covered = scope.filter((item) => textOf(item.rollback)).length;
      const debt = riskyReal.filter((item) => !textOf(item.rollback)).length;
      const rate = covered / scope.length;
      add(
        'safe',
        '不怕犯错',
        rate >= 0.8 ? 'ok' : 'gap',
        `${scopeName} rollback 覆盖 ${covered}/${scope.length}（${Math.round(rate * 100)}%，下限 80%）· 真实缺 rollback ${debt}/${riskyReal.length}` +
          (excludedSelf ? ` · 已排除自检条目 ${excludedSelf} 条` : ''),
      );
    }
  }

  // 6 知错就改：改过口的条目都得写「同类还有没有」
  // f-766：判据要量的是「改口那一刻的三样」，不是「条目最后被谁碰过」——
  // 用 updatedAt 当年龄会把 11-05 的改口算成今天（实测 f-61 的 updatedAt 是 11-08 03:57，
  // 而它的改口在 11-05）。所以年龄取「改口事件本身」的时间，7 天以前的记存量债、不回填。
  {
    const correctedAtOf = (item) => {
      const fromActions = (Array.isArray(board.actions) ? board.actions : [])
        .filter((act) => act && textOf(act.type) === 'conclusion-corrected' && textOf(act.itemId) === textOf(item.id))
        .map((act) => Number(act.at || 0));
      const fromNotes = (Array.isArray(item.notes) ? item.notes : [])
        .filter((note) => /^改口留痕：/.test(textOf(note && note.text)))
        .map((note) => Number((note && note.at) || 0));
      return Math.max(0, ...fromActions, ...fromNotes);
    };
    const corrected = items.filter(
      (item) =>
        item &&
        (correctedAtOf(item) > 0 ||
          (Array.isArray(item.notes) && item.notes.some((note) => /^改口留痕：/.test(textOf(note && note.text))))),
    );
    const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
    const lacksThird = (item) => {
      const says = (Array.isArray(item.notes) ? item.notes : []).filter(
        (note) => !textOf(note && note.text).startsWith('（还差第三样：'),
      );
      const blob = `${says.map((note) => textOf(note && note.text)).join(' ')} ${textOf(item.conclusion)} ${textOf(item.next)}`;
      // f-803：按人 2026-11-08 给的判据原话 ——「改口的条目必须补『错在哪 / 怎么不重犯』」，
      // 「怎么不重犯」可以说成同类/举一反三，也可以直接说「已沉淀成 lesson / 机制 / 单测 / 规则」。
      return !['同类', '举一反三', '还有几处', '无需沉淀', 'lesson', '机制', '单测', '规则'].some((word) =>
        blob.includes(word),
      );
    };
    const recentCorrected = corrected.filter((item) => correctedAtOf(item) >= now - RECENT_MS);
    const legacyCorrected = corrected.filter((item) => correctedAtOf(item) < now - RECENT_MS);
    const recentMissing = recentCorrected.filter(lacksThird).length;
    const legacyMissing = legacyCorrected.filter(lacksThird).length;
    const debtText = legacyCorrected.length
      ? ` · 存量债 ${legacyMissing}/${legacyCorrected.length}（7 天以前的改口，口径上线前写的，不回填）`
      : '';
    if (!corrected.length) add('self-correct', '知错就改', 'no-data', '还没有改口记录');
    else if (!recentCorrected.length) {
      add('self-correct', '知错就改', 'no-data', `近 7 天没有改口记录${debtText}`);
    } else {
      add(
        'self-correct',
        '知错就改',
        recentMissing === 0 ? 'ok' : 'gap',
        `近 7 天改口 ${recentCorrected.length} 条、缺第三样 ${recentMissing} 条${debtText}`,
      );
    }
  }

  // 7 自我进化：经验在沉淀、能算周报、升级通道有字段
  {
    const lessons = Array.isArray(board.lessons) ? board.lessons : [];
    if (!lessons.length) add('evolve', '自我进化', 'gap', '经验库是空的');
    else {
      const promoted = lessons.filter((lesson) => lesson && lesson.promoted).length;
      add('evolve', '自我进化', 'ok', `${lessons.length} 条经验，已升级成 skill ${promoted} 条，周报可算`);
    }
  }

  return out;
}

// f-535：高风险动作的判据要能被 qualitySnapshot 复用 —— 常量放在模块级，别藏在 doctorScan 里。
const HIGH_RISK_GRANTS = new Set(['deploy', 'db-write-prod', 'db-migrate-prod', 'merge', 'release-tag', 'git-push']);
// f-776：只认「标题以动作词开头」或 grantCategory 命中 —— 纯文本包含会误伤描述性句子。
// 实测误报：f-766「知错就改被 3 条**口径上线**前的改口老账压着」只是描述，「口径上线前」不是一次部署；
// 这类句子被判成高风险收尾，然后被 doctor 追着要 rollback。
const HIGH_RISK_TEXT = /^(部署|上线|迁移|合并|发版|打\s*tag|生产库写|生产写)/;

function doctorScan(board, now = Date.now()) {
  const items = Array.isArray(board.items) ? board.items : [];
  const dirs = normalizeDirections(board.directions);
  const dirIds = new Set(dirs.map((dir) => dir.id));
  const itemIds = new Set(items.map((item) => item.id));
  const findings = [];
  let grantsStore = null;
  const grantStore = () => {
    if (!grantsStore) {
      try {
        grantsStore = loadGrants();
      } catch {
        grantsStore = { grants: [] };
      }
    }
    return grantsStore;
  };

  // ① 悬空引用：能安全修的，直接归类为 fix
  for (const item of items) {
    if (item.directionId && !dirIds.has(item.directionId)) {
      findings.push({
        kind: 'orphan-direction',
        severity: 'fix',
        id: item.id,
        detail: `指向已不存在的大方向 ${item.directionId}`,
      });
    }
    const deadLinks = (Array.isArray(item.links) ? item.links : []).filter(
      (link) => link && link.to && !itemIds.has(link.to),
    );
    if (deadLinks.length) {
      findings.push({
        kind: 'orphan-link',
        severity: 'fix',
        id: item.id,
        detail: `关联到不存在的条目 ${deadLinks.map((link) => link.to).join('、')}`,
        drop: deadLinks.map((link) => link.to),
      });
    }
  }

  // ② 机机条目卡在「等授权」，但授权台账早就 allow 了（2026-11-06 踩过：可执行的活被挂成等人）
  for (const item of items) {
    if (item.lane !== 'auto' || item.status !== 'blocked') continue;
    const note = `${(item.stall && item.stall.note) || ''} ${textOf(item.next)}`;
    const category = doctorGrantCategory(note);
    if (!category) continue;
    const decision = checkGrant(grantStore(), { category }, now);
    if (decision.decision === 'allow') {
      findings.push({
        kind: 'blocked-satisfied',
        severity: 'fix',
        id: item.id,
        detail: `卡在「等 ${category}」，但台账已 ${decision.why} —— 该自己继续`,
      });
    }
  }

  // ②b 机机条目没有大方向 = 没人派活：派发只挑 `item.directionId === dir.id`（见 scheduler），
  //     空方向的条目会静默挂死（f-355~f-359 从 11:26 挂到 13:00 没人动，2026-11-07 f-372）。
  //     有兜底方向就直接补挂（fix）；没有兜底不报 —— 报了也修不了，只会每轮刷屏。
  const fallbackDir = textOf((board.sched && board.sched.doctorDirectionId) || 'd-2');
  if (dirIds.has(fallbackDir)) {
    for (const item of items) {
      if (item.lane !== 'auto' || !OPEN_STATUSES.has(item.status)) continue;
      if (textOf(item.directionId)) continue;
      findings.push({
        kind: 'auto-item-orphan',
        severity: 'fix',
        id: item.id,
        directionId: fallbackDir,
        detail: `${item.id} 没有大方向，没人会派活 —— 补挂到 ${fallbackDir}`,
      });
    }
  }

  // ④ 截流在丢人话（f-734）：24h 内「没被任何条目接住」的人话超过阈值 —— 说明「未命中方向的
  //    诉求」已经积到人看不见的程度。判据只读 sched.unmatched，不靠人报 bug
  //    （2026-11-08：品牌费用那句 6 段丢了 5 段，是人事后发现的）。
  //    按天分桶：同一份积压同一天只开一条（不刷屏），跨天仍会再报。
  (() => {
    const openRows = unmatchedPool(board, now).filter((row) => !row.carried);
    if (openRows.length <= UNCLAIMED_ALERT_COUNT) return;
    const latest = openRows[openRows.length - 1];
    findings.push({
      kind: 'intake-dropping',
      severity: 'item',
      sourceItemId: `intake.unclaimed:${localDayKey(now)}`,
      detail: `截流在丢人话：24h 内 ${openRows.length} 段没进任何条目（最近一句「${textOf(latest.text).slice(0, 40)}」）`,
      next: '看 /focus-board/sched 的 unclaimed 段：① 反复出现的同一类诉求 → focus direction mode=propose 建候选方向（tags 写人真会说的词）；② 一次性但真要做 → 按原话 focus open；③ 确认只是对话铺垫 → 不用管，24h 后自动掉出窗口。',
    });
  })();

  // ③ 飞书的「说」和「做」对不上（与日报同口径，但这里要处置而不只是列出来）
  const dayStart = doctorDayStart(now);
  const hour = new Date(now).getHours();
  const perKind = new Map();
  const pushItem = (kind, severity, payload) => {
    const n = perKind.get(kind) || 0;
    if (n >= DOCTOR_MAX_PER_KIND) return;
    perKind.set(kind, n + 1);
    findings.push({ kind, severity, ...payload });
  };
  for (const dir of dirs) {
    if (!dir.enabled) continue;
    const mine = items.filter((item) => item.lane === 'auto' && item.directionId === dir.id);
    const runsToday = (Array.isArray(dir.runs) ? dir.runs : []).filter((run) => Number(run.at || 0) >= dayStart);
    const createdToday = mine.filter((item) => Number(item.createdAt || 0) >= dayStart).length;
    const touchedToday = mine.filter((item) => Number(item.updatedAt || 0) >= dayStart).length;
    const done = mine.filter((item) => item.status === 'done').length;
    const blockedItems = mine.filter((item) => item.status === 'blocked');
    // f-414：done + blocked 不等于「对完成判断不一致」—— 有一类是**合法的等待态**：
    //   · 等宿主重载（代码已落地、生效待重载，且有自动复活路径 reviveReloadBlocked）；
    //   · 等授权 / 等人回填（stall.owner=authorization|human）。
    // 这两种 blocked 与 done 描述的是不同的事，按「矛盾」报只会每个方向天天刷一条自检
    // （f-391/d-1、f-413/d-18、f-414/d-19 三连都是这么来的）。只有「机器还在推、却停住
    // 又没写清等什么」的 blocked 才算自相矛盾。
    const unresolved = blockedItems.filter((item) => !isWaitingOnExternal(item));
    if (done > 0 && unresolved.length > 0) {
      pushItem('direction-mixed', 'item', {
        directionId: dir.id,
        detail: `${dir.id}「${textOf(dir.title).slice(0, 30)}」里既有已收尾又有受阻（${unresolved.map((item) => item.id).slice(0, 3).join('/')} 没写清在等什么）：对「完成」的判断不一致`,
        next: `把 ${dir.id} 里已收尾的条目与受阻的条目逐对核：是「一部分真做完、另一部分真卡住」（那就把 done 的结论写清、blocked 的卡点写实），还是「同一件事两边说法矛盾」（那就以代码/日志为准改写其中一条）。核完把这条自检收尾。`,
      });
    }
    if (hour >= 10 && runsToday.length === 0) {
      // 「没跑」不能只看 dir.runs：宿主原生任务（fireViaSchedule）在有些路径上只写
      // nativeDeliveredAt / lastRunAt，不写 runs；条目被这轮动过也算跑过。
      // 三者都空、且排期时间已过，才算真没跑 —— 否则自检会天天喊狼来了。
      const activityAt = Math.max(
        Number(dir.lastRunAt || 0),
        Number(dir.nativeDeliveredAt || 0),
        ...mine.map((item) => Math.max(Number(item.createdAt || 0), Number(item.updatedAt || 0))),
      );
      const clock = dir.schedule && dir.schedule.type === 'interval' ? 0 : clockMinutes((dir.schedule || {}).time);
      // 方向自己的出生时间也要减掉：刚建 22 秒的方向必然「零活动」，12:00 建的 d-18
      // 就被 12:00:40 的自检判成「今天到 12 点一次都没跑」（2026-11-07 f-365 实测）。
      // 间隔型：至少过两个节奏窗才算该跑过；定点型：建立时刻必须早于今天的时点。
      // 没写 createdAt 的老方向按「早就有」处理（oldEnough=true），保持原判定不变。
      const created = Number(dir.createdAt || 0);
      const intervalMin = dir.schedule && dir.schedule.type === 'interval' ? Math.max(1, Number(dir.schedule.intervalMin || 60)) : 0;
      const oldEnough = !created || (intervalMin ? now - created >= 2 * intervalMin * 60000 : created <= dayStart + clock * 60000);
      if (activityAt < dayStart && hour * 60 >= clock && oldEnough) {
        pushItem('direction-silent', 'item', {
          directionId: dir.id,
          detail: `${dir.id} 说好要到点跑，今天到 ${hour} 点一次都没跑起来`,
          next: `查 ${dir.id} 的排期与实际派发：/focus-board/sched 的 directions[x].scheduleText 与 nativeScheduleId 是否还在、宿主原生任务是否被删（sched-report 的「原生对账」段）—— 不在就重新注册，注册了不跑就查宿主任务列表。`,
        });
      }
    }
    if (hour >= 10 && runsToday.length > 0 && createdToday === 0 && touchedToday === 0) {
      pushItem('direction-spinning', 'item', {
        directionId: dir.id,
        detail: `${dir.id} 今天跑了 ${runsToday.length} 轮，但既没派新活也没动过任何条目（空转）`,
        next: `看 ${dir.id} 最近的轮次结果是否都是 'done' 但没落条目：如果活已经做完，把方向的 cadence 调慢或停用；如果没做完，把「下一轮该查什么」写进方向 prompt，别让它每轮重新摸索。`,
      });
    }
  }

  // ⑥ 机器条目 blocked 太久没动（f-403）：卡住不换路子 = 原地重试。
  //    判据看「停住的时刻」（stall.at，f-333 已单独记），没有就退回 updatedAt；
  //    只抓 owner=machine 的（等人 / 等外部条件的停滞是设计如此，不该报）。
  const stalled = [];
  for (const item of items) {
    if (item.status !== 'blocked') continue;
    const stall = item.stall && typeof item.stall === 'object' ? item.stall : {};
    const owner = textOf(stall.owner);
    if (owner !== 'machine' && !(!owner && item.lane === 'auto')) continue;
    const since = Number(stall.at || 0) || Number(item.updatedAt || 0);
    if (!since) continue;
    if (now - since < 24 * 3600000) continue;
    stalled.push({ item, since, hours: Math.round((now - since) / 3600000) });
  }
  // 停得越久越先报（先救最老的）。
  stalled.sort((a, b) => a.since - b.since);
  for (const row of stalled.slice(0, DOCTOR_MAX_PER_KIND)) {
    pushItem('stalled-too-long', 'item', {
      id: row.item.id,
      itemId: row.item.id,
      directionId: textOf(row.item.directionId) || '',
      detail: `${row.item.id}「${textOf(row.item.title).slice(0, 30)}」机器卡了 ${row.hours} 小时没换路子`,
      next: `换一条验证路子（换通道 / 换参数 / 临时账本复现），或者把结论写成「已验证到此为止 + 剩余风险」后收尾——不要继续在原条件上等（原卡点：${textOf((row.item.stall && row.item.stall.note) || row.item.next).slice(0, 80)}）。`,
    });
  }


  //    判据是「出事时能不能一条命令退回」，所以只看 `rollback` 字段，不看 conclusion 散文里有没有
  //    写「可回滚」—— 那正是这条要治的毛病。确实不可回滚的，也要显式写「不可回滚 + 为什么 + 备份在哪」。
  // ⑤ 高风险动作收尾了却没有结构化回滚口径（f-402）：
  //    判据是「出事时能不能一条命令退回」，所以只看 `rollback` 字段，不看 conclusion 散文里有没有
  //    写「可回滚」—— 那正是这条要治的毛病。确实不可回滚的，也要显式写「不可回滚 + 为什么 + 备份在哪」。
  const riskCandidates = [];
  for (const item of items) {
    if (item.status !== 'done') continue;
    if (textOf(item.rollback)) continue;
    // 自检条目本身不是生产动作：它们的标题里常带「上线/迁移/发版」（抄的是被抓的那条），
    // 不排除会永远在「补 rollback」上打转（2026-11-07 实测 f-428/f-440/f-443 连成一条链）。
    if (isSelfCheckItem(item)) continue;
    if (now - Number(item.updatedAt || 0) > 14 * 86400000) continue;
    // 只认「显式高风险」：grantCategory 命中，或标题里就写了部署/迁移/上线/合并/发版。
    // 不拿 conclusion 正文匹配 —— 那会把「结论文里提了一句部署」的普通条目也当成高风险（实测会刷出 f-370 这类）。
    const risky = HIGH_RISK_GRANTS.has(textOf(item.grantCategory)) || HIGH_RISK_TEXT.test(textOf(item.title));
    if (!risky) continue;
    riskCandidates.push(item);
  }
  // 只报最近 5 条：pushItem 的每类上限是 5，若按 items 原序取，最早的几条会一直占满名额，
  // 最近刚发生的高风险动作反而永远轮不到（2026-11-07 实测：先报出 f-2/f-3/f-5/f-12/f-13）。
  riskCandidates.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  for (const item of riskCandidates.slice(0, DOCTOR_MAX_PER_KIND)) {
    pushItem('high-risk-done-no-rollback', 'item', {
      id: item.id,
      itemId: item.id,
      directionId: textOf(item.directionId) || '',
      detail: `${item.id}「${textOf(item.title).slice(0, 30)}」是高风险收尾，但没有结构化回滚口径`,
      next: `给 ${item.id} 补 rollback（一条能直接执行的命令，如 \`git revert -m 1 <sha>\` / \`DROP TABLE backup.x\`）；确实不可一条命令回滚，就写「不可回滚：原因 + 备份在哪 + 恢复步骤」，不要只在 conclusion 里写「可回滚」。`,
    });
  }


  for (const item of items) {
    if (item.status !== 'done' || item.lane !== 'auto') continue;
    // f-487：自检条目不是生产动作，它的「产物」就是它对主体条目做了什么（改动/结论/回填）。
    // 不排除会变成「给自检条目补 artifact → 又生成自检条目」的套娃链（实测 24 条未收尾里约 20 条）。
    if (isSelfCheckItem(item)) continue;
    if ((Array.isArray(item.artifacts) && item.artifacts.length > 0) || textOf(item.artifact)) continue;
    if (now - Number(item.updatedAt || 0) > 7 * 86400000) continue;
    // f-380：结论里带了 commit / 文件 / 明确「无需产物」的，算有证据，不再开自检条目。
    if (conclusionHasEvidence(item)) continue;
    pushItem('done-no-artifact', 'item', {
      id: item.id,
      // 被指条目自己的方向要带出来：落出的自检条目要跟着它走，否则没人派活（f-372）。
      itemId: item.id,
      directionId: textOf(item.directionId) || '',
      detail: `${item.id}「${textOf(item.title).slice(0, 30)}」已收尾但没登记产物`,
      next: `给 ${item.id} 补 artifact（改了哪个文件 / 哪份报告 / 哪条命令输出）：有产物就 focus update 补上；确实没有可交付物就把它改回 done 并在 conclusion 里写清「无需产物」的理由。`,
    });
  }

  // ⑤ f-350：机机条目 done 了、plan 却还有 todo/doing —— 有产物也逃不掉
  for (const item of items) {
    if (item.status !== 'done' || item.lane !== 'auto') continue;
    // f-487：同 done-no-artifact —— 自检条目的 plan 是「怎么去验」，不是「还没干完的活」，
    // 不该反过来给它自己再开一条「把 plan 收干净」的条目。
    if (isSelfCheckItem(item)) continue;
    const plan = Array.isArray(item.plan) ? item.plan : [];
    const open = plan.filter((step) => step && (step.state === 'todo' || step.state === 'doing'));
    if (!open.length) continue;
    if (now - Number(item.updatedAt || 0) > 7 * 86400000) continue;
    pushItem('done-with-open-plan', 'item', {
      id: item.id,
      itemId: item.id,
      directionId: textOf(item.directionId) || '',
      detail: `${item.id}「${textOf(item.title).slice(0, 30)}」已收尾，但 plan 还有 ${open.length} 步没做完`,
      next: `回到 ${item.id}：把 plan 里剩下那几步做完并补证据（测试 / 回读 / artifact），再重新收尾；确实不做了就把那几步标 dropped 并在 conclusion 里写清为什么。`,
    });
  }

  // ⑥ f-499：知错就改的第三样（同类还有没有）—— 改口留痕有了，但没有「举一反三」的判断。
  // 第 6 条的判据是「说错了之后账本里能找到三样：错在哪 / 改成什么 / 同类还有没有」，
  // 现在 recordCorrection 只保证前两样，第三样没人问也没人查。
  // f-803：与 qualitySnapshot 的 self-correct 用同一份词表（人给的判据是「怎么不重犯」，不止「同类」）。
  const CORRECTION_SAID = ['同类', '举一反三', '还有几处', '无需沉淀', 'lesson', '机制', '单测', '规则'];
  const correctedIds = new Set();
  for (const act of Array.isArray(board.actions) ? board.actions : []) {
    if (act && textOf(act.type) === 'conclusion-corrected' && textOf(act.itemId)) correctedIds.add(textOf(act.itemId));
  }
  // f-726：这一类缺口**聚合成一条**，不再逐条开单。
  // 现场：9 条改口缺第三样 → doctor 开 9 张单 → 9 轮上下文/9 次收尾，只为 9 句话（d-19 判据①最典型的浪费）。
  const legacyThird = [];
  for (const item of items) {
    const notes = Array.isArray(item.notes) ? item.notes : [];
    const correctionNotes = notes.filter((note) => /^改口留痕：/.test(textOf(note && note.text)));
    if (!correctionNotes.length && !correctedIds.has(textOf(item.id))) continue;
    const says = notes.filter((note) => {
      const t = textOf(note && note.text);
      // 自动加的那句提示不算「说了」——否则 recordCorrection 一写提示，判据就自动通过了。
      return !t.startsWith('（还差第三样：');
    });
    const blob = `${says.map((note) => textOf(note && note.text)).join(' ')} ${textOf(item.conclusion)} ${textOf(item.next)}`;
    if (CORRECTION_SAID.some((word) => blob.includes(word))) continue;
    legacyThird.push(item);
  }
  if (legacyThird.length) {
    const ids = legacyThird.map((x) => textOf(x.id));
    pushItem('correction-half-done-batch', 'board', {
      id: 'correction-half-done',
      detail: `${ids.length} 条改口缺「同类还有没有」：${ids.slice(0, 8).join('、')}${ids.length > 8 ? '…' : ''}`,
      next: `一条活处理全部 ${ids.length} 条（不要逐条开单）：${ids.join('、')}。逐条按族归并（sched 白名单 / close 丢 plan / 自检噪声 / 真业务缺陷），给每条 conclusion 补一句「同类：……（已收尾 N 处）」或「无需沉淀：原因」，然后 close 本条。`,
    });
  }

  // ⑤ 回滚口径写着 revert 却给了 tag / 分支名：真出事时执行不了（f-511）
  for (const item of items) {
    if (item.status !== 'done') continue;
    const bad = rollbackShaProblem(item.rollback);
    if (!bad) continue;
    pushItem('rollback-not-sha', 'item', {
      id: item.id,
      itemId: item.id,
      directionId: textOf(item.directionId) || '',
      detail: `${item.id} 的回滚写着 revert ${bad}，那不是 commit sha`,
      next: '把 rollback 里的 revert 参数换成真正新增这些产物的 commit sha（用 git log --diff-filter=A --oneline -1 -- <文件> 查），或改写成「删文件 + 说明」。',
    });
  }

  // ⑧ f-536：idle 到 3 轮就该换路子 —— 别等 auto-idle-stop 到 5 轮才强制打停。
  // 分工写清：3 轮 = 提醒换路（本条），5 轮 = auto-idle-stop 强制停。两个阈值别打架。
  for (const item of items) {
    // blocked 的不算：它已经在等人/等条件，不是「被反复派却没产出」。
    if (!item || (item.status !== 'open' && item.status !== 'doing')) continue;
    // 真实代次在 sched.runs[itemId].autoIdle（实测最高到 143），不是 item.idleRounds
    // （那个字段几乎没人写，第一版按它写等于判据永不触发）。
    const runs = board.sched && typeof board.sched === 'object' && board.sched.runs && typeof board.sched.runs === 'object' ? board.sched.runs : {};
    const runRow = runs[item.id] && typeof runs[item.id] === 'object' ? runs[item.id] : {};
    const idle = Number(runRow.autoIdle || item.idleRounds || 0);
    if (idle < 3) continue;
    pushItem('idle-hot', 'item', {
      id: item.id,
      itemId: item.id,
      directionId: textOf(item.directionId) || '',
      detail: `${item.id}「${textOf(item.title).slice(0, 30)}」连续 ${idle} 轮没产出，还在被派`,
      next: `这一条已经连续 ${idle} 轮没产出：换一条验证路子（换通道 / 换参数 / 临时账本复现），或转 blocked 并把绕不过什么写进 stallNote；不要第 ${idle + 1} 次再写一条 note（到 5 轮会被 auto-idle-stop 强制停）。`,
    });
  }

  // ⑦ f-535：七品质的判据本身能不能被检查 —— 汇总成一条 finding，别一条品质一条噪声。
  {
    const snap = qualitySnapshot(board, now);
    const gaps = snap.filter((row) => row.state === 'gap');
    if (gaps.length) {
      pushItem('quality-unproven', 'direction', {
        id: 'd-18',
        directionId: 'd-18',
        detail: `七品质里有 ${gaps.length} 条判据没兑现：${gaps.map((row) => `${row.name}「${row.detail}」`).join('；')}`,
        next: `按 ${gaps.map((row) => row.name).join(' / ')} 的判据把机制补齐，或把阈值/口径改成真实的（探针在 index.js 的 qualitySnapshot，sched-report 会打一行「七品质」）；只改说明不算。`,
      });
    }
  }

  return findings;
}

/**
 * 自检落条目时必须带一个真实存在的大方向：finding 自带的 → 被指条目的 → 兜底方向。
 * 空缺会让条目没人派活（派发只挑 directionId === dir.id，见 f-372）。
 */
/**
 * f-380：收尾条目「没登记产物」不等于「没有证据」。
 *
 * 实测：doctor 一次落下 f-378/f-380/f-381/f-382/f-383 五条「已收尾但没登记产物」，
 * 其中多数是「回答/评估类」条目——结论里已经写明落点（commit sha、改了哪个文件），
 * 只是没填 artifact 字段；再为每条开一个自检条目，等于用条目治条目。
 * 判据：结论里出现 commit sha、文件名或明确的「无需产物」声明，就算有证据，不再报。
 */
const CONCLUSION_EVIDENCE_RE = /\b[0-9a-f]{7,40}\b|\b[\w./-]+\.(?:py|js|mjs|cjs|ts|vue|sql|md|json|ya?ml|sh|toml|css|html)\b|无需产物|没有可交付物/;

function conclusionHasEvidence(item) {
  const text = textOf(item && item.conclusion);
  if (!text) return false;
  return CONCLUSION_EVIDENCE_RE.test(text);
}

/**
 * f-511：回滚口径要能直接执行，不能只「看着像」。
 *
 * 实测：f-182 的 rollback 写的是 `git -C superassets revert --no-edit v2026.11.06.9` ——
 * 拿一个**tag 名**当 revert 参数（真正该 revert 的是新增脚本那个 commit `a2e8015`）；
 * 这种文本填进去，doctor 的「有 rollback」判据就放行了，真出事时才发现执行不了。
 * 判据（只查能机械判定的那类错）：出现 `revert <token>` 时，token 必须是 7–40 位十六进制 sha。
 */
const REVERT_SHA_RE = /revert\s+(?:-\S+\s+)*([^\s;&|]+)/g;
const SHA_RE = /^[0-9a-f]{7,40}$/i;

function rollbackShaProblem(rollbackText) {
  const text = textOf(rollbackText);
  if (!text) return '';
  // 只看 `revert` 后面的**第一个目标**：先吃掉选项（-m 1 / --no-edit），
  // 遇到第一个非选项 token 就判定并停止 —— 否则会把后面正文里的词（如 "commit"）当成目标误报
  // （f-595~f-599 就是这么被误报出来的）。
  for (const m of text.matchAll(/revert\s+([^;&|\n]+)/g)) {
    const tokens = m[1].split(/\s+/).filter(Boolean);
    let i = 0;
    let target = '';
    while (i < tokens.length) {
      const token = tokens[i];
      if (token === '-m' || token === '--mainline') {
        i += 2; // 跳过 -m <n>
        continue;
      }
      if (token.startsWith('-')) {
        i += 1; // 其它选项
        continue;
      }
      target = token;
      break;
    }
    if (!target) continue;
    // 中文标点常和 sha 粘在一起（`a2e8015（若冲突…`）：先截出纯 ASCII 标识符再判
    const bare = (target.match(/^[A-Za-z0-9._-]+/) || [''])[0];
    if (!bare) continue;
    if (SHA_RE.test(bare)) continue; // 合法 sha
    if (!/[a-z]/i.test(bare)) continue; // 纯数字/符号不管
    return bare; // 形如 v2026.11.06.9 / main → 报
  }
  return '';
}

function doctorDirectionFor(board, finding) {
  const dirIds = new Set(normalizeDirections(board.directions).map((dir) => dir.id));
  const pick = (id) => (id && dirIds.has(textOf(id)) ? textOf(id) : '');
  const explicit = pick(finding.directionId);
  if (explicit) return explicit;
  const referrer = finding.itemId
    ? (Array.isArray(board.items) ? board.items : []).find((item) => item.id === finding.itemId)
    : null;
  const inherited = referrer ? pick(referrer.directionId) : '';
  if (inherited) return inherited;
  return pick((board.sched && board.sched.doctorDirectionId) || 'd-2');
}

/**
 * 把自检结论落下去：fix 类直接改，item 类落成机机条目（按标题前缀 + 3 天去重）。
 * 返回 { fixed, opened, skipped }，由调用方决定是否 saveBoard/logAction。
 */
function doctorApply(board, findings, now = Date.now(), opts = {}) {
  const apply = opts.apply === true;
  const result = { fixed: [], opened: [], skipped: [], closed: [] };
  const items = Array.isArray(board.items) ? board.items : [];
  const findItemById = (id) => items.find((item) => item.id === id);

  // f-404：主体修好后，之前为它开的自检条目要自己收尾 —— 否则条目只增不减，
  // 人看到的是「一堆已收尾条目的自检还挂着」。判据：它的 (sourceItemId, checkKind)
  // 这一轮已经不在 findings 里了。
  const liveKeys = new Set(
    findings
      .filter((finding) => finding.severity === 'item')
      .map((finding) => `${textOf(finding.sourceItemId || finding.itemId || finding.id)}\u0000${textOf(finding.kind)}`),
  );
  for (const item of items) {
    if (textOf(item.source) !== 'doctor') continue;
    if (!OPEN_STATUSES.has(item.status)) continue;
    const owner = textOf(item.sourceItemId);
    if (!owner) continue;
    if (liveKeys.has(`${owner}\u0000${textOf(item.checkKind)}`)) continue;
    if (apply) {
      item.status = 'done';
      item.next = '';
      item.conclusion = `主体已修好，自动收尾：自检不再报 ${textOf(item.checkKind)}（f-404）`.slice(0, 800);
      item.updatedAt = now;
    }
    result.closed.push({ id: item.id, sourceItemId: owner, checkKind: textOf(item.checkKind) });
  }

  for (const finding of findings) {
    if (finding.severity === 'fix') {
      const item = finding.id ? findItemById(finding.id) : null;
      if (!item) {
        result.skipped.push({ ...finding, why: '条目已不在' });
        continue;
      }
      if (!apply) {
        result.fixed.push({ ...finding, dryRun: true });
        continue;
      }
      if (finding.kind === 'orphan-direction') {
        delete item.directionId;
        item.updatedAt = now;
      } else if (finding.kind === 'orphan-link') {
        const drop = new Set(finding.drop || []);
        item.links = (Array.isArray(item.links) ? item.links : []).filter((link) => !drop.has(link.to));
        item.updatedAt = now;
      } else if (finding.kind === 'auto-item-orphan') {
        // 补挂方向，并在条目上留痕：为什么会被补、补到哪条（不删历史，下次仍查得到）。
        item.directionId = textOf(finding.directionId);
        item.notes = Array.isArray(item.notes) ? item.notes : [];
        item.notes.push({ at: now, text: `自检补挂方向 ${item.directionId}：原方向为空，doctor 落条目时没带 directionId（f-372）` });
        item.updatedAt = now;
      } else if (finding.kind === 'blocked-satisfied') {
        item.status = 'open';
        item.stall = { ...(item.stall && typeof item.stall === 'object' ? item.stall : {}), note: '' };
        item.updatedAt = now;
        rearmMachineRun(board, item, now, { reason: 'doctor-unblocked', from: 'blocked' });
      }
      result.fixed.push(finding);
      continue;
    }

    // item 类：落成一条机机待办（同题不重复开）
    const key = `${DOCTOR_TITLE_PREFIX}${textOf(finding.detail).slice(0, 40)}`;
    // f-404：判重必须按「被检查条目 + 判据」而不是标题 —— 标题截断到 40 字后，同一条目同一条
    // 判据每轮都能拼出略不同的标题（详情里带「还剩 N 步」这类数字），于是 f-54 连开 5 条、
    // f-55 连开 3 条，越治越多。有主体时只认 (sourceItemId, kind)，不设时间窗。
    const sourceItemId = textOf(finding.sourceItemId || finding.itemId || finding.id);
    // f-418：同题「3 天内已处置过」也算重复 —— 只看 OPEN 状态会变成「关一条、下一轮又开一条」的
    // 死循环（实测 f-413 → f-416 → f-418 三连开，间隔都是 0 秒到几分钟，条件本身没变）。
    const recent = items.filter(
      (item) =>
        textOf(item.title).startsWith(DOCTOR_TITLE_PREFIX) &&
        (sourceItemId
          ? textOf(item.sourceItemId) === sourceItemId && textOf(item.checkKind) === textOf(finding.kind)
          : Number(item.createdAt || 0) > now - DOCTOR_DEDUP_MS &&
            textOf(item.title).slice(0, 40) === key.slice(0, 40)),
    );
    const dup = recent.find((item) => OPEN_STATUSES.has(item.status)) || recent[0];
    if (dup) {
      // 已在办就只更新 note（留「又出现了」的证据），不新建。
      if (apply && OPEN_STATUSES.has(dup.status)) {
        dup.notes = Array.isArray(dup.notes) ? dup.notes : [];
        dup.notes.push({ at: now, text: `自检又报同一问题（${textOf(finding.kind)}）：${textOf(finding.detail).slice(0, 120)}` });
        dup.updatedAt = now;
      }
      result.skipped.push({
        ...finding,
        why: OPEN_STATUSES.has(dup.status) ? `${dup.id} 已在办` : `${dup.id} 3 天内已处置过（收尾也不重开）`,
      });
      continue;
    }
    if (!apply) {
      result.opened.push({ ...finding, dryRun: true });
      continue;
    }
    // f-686：两道总量闸 —— 单轮与在办总数（同类去重上面已经做过）。
    // 理由：每类各 5 条的上限挡不住「类别多」，一轮能灌进十几条模板活，车道看着满、其实全是低价值。
    const openDoctorNow = items.filter(
      (item) => textOf(item.source) === 'doctor' && OPEN_STATUSES.has(item.status),
    ).length;
    if (openDoctorNow >= DOCTOR_OPEN_TOTAL_MAX) {
      result.skipped.push({ ...finding, why: `在办自检条目已达上限 ${DOCTOR_OPEN_TOTAL_MAX} 条` });
      continue;
    }
    if (result.opened.length >= DOCTOR_OPEN_PER_ROUND_MAX) {
      result.skipped.push({ ...finding, why: `本轮自检条目配额已满（${DOCTOR_OPEN_PER_ROUND_MAX} 条/轮）` });
      continue;
    }
    board.seq = Number(board.seq || 0) + 1;
    const created = {
      id: `f-${board.seq}`,
      title: key.slice(0, 120),
      intent: `焦点台自检发现：${finding.detail}。`,
      status: 'open',
      createdAt: now,
      updatedAt: now,
      notes: [],
      next: textOf(finding.next) || '核一次这条自检指出的问题，给出结论并按需修复。',
      artifacts: [],
      plan: [
        { title: '核对自检指出的问题', state: 'todo' },
        { title: '修 / 或写清为什么不用修', state: 'todo' },
        { title: '收尾（conclusion + artifact）', state: 'todo' },
      ],
      links: [],
      kind: 'task',
      options: [],
      issues: [],
      lane: 'auto',
      directionId: doctorDirectionFor(board, finding),
      origin: 'machine',
      stall: { owner: 'machine', note: '' },
      verify: { mode: 'machine', checklist: [], result: null },
      decision: null,
      conclusion: '',
      source: 'doctor',
      // f-404：自检条目记「被检查的是谁 + 哪条判据」，判重与自动收尾都靠它（标题不可靠）。
      sourceItemId,
      checkKind: textOf(finding.kind),
    };
    items.push(created);
    items[items.length - 1] = created;
    board.items = items;
    result.opened.push({ ...finding, id: created.id });
  }
  return result;
}

function doctorAction(board, args, now = Date.now()) {
  const apply = args && args.apply === true;
  const findings = doctorScan(board, now);
  const result = doctorApply(board, findings, now, { apply });
  if (apply && (result.fixed.length || result.opened.length)) {
    // f-345：原来先 saveBoard 再 logAction —— 动作只写进内存，没落盘，
    // 账本上「谁一次开了 6 条自检」查不到。顺序反了才是真因。
    logAction(board, 'scheduler', 'doctor', {
      fixed: result.fixed.map((row) => `${row.kind}:${row.id}`).slice(0, 10),
      opened: result.opened.map((row) => `${row.kind}:${row.id}`).slice(0, 10),
      skipped: result.skipped.length,
    });
    saveBoard(board);
  }
  const lines = [`自检：发现问题 ${findings.length} 条（${apply ? '已处置' : 'dry-run，未处置'}）`];
  for (const row of result.fixed) lines.push(`  ✓ 修：${row.kind} ${row.id} —— ${row.detail}`);
  for (const row of result.opened) lines.push(`  ＋ 条目：${row.kind}${row.id ? ` → ${row.id}` : ''} —— ${row.detail}`);
  for (const row of result.skipped) lines.push(`  · 跳过：${row.kind} —— ${row.detail}（${row.why}）`);
  if (!findings.length) lines.push('  ✓ 没有任何问题（引用/卡点/方向说做/产物都对得上）');
  return { ok: true, text: lines.join('\n'), findings };
}

/** 自检节奏：每 6 小时一次，落进 sched 里免得每分钟都跑。 */
const DOCTOR_INTERVAL_MS = 6 * 60 * 60 * 1000;
function doctorTick(board, now = Date.now()) {
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : (board.sched = {});
  const last = Number(sched.doctorAt || 0);
  if (last && now - last < DOCTOR_INTERVAL_MS) return null;
  // f-606：先记「尝试过」再跑探针 —— 以前异常会被宿主 setInterval 的 `catch {}` 静默吞掉，
  // 于是 sched-report 永远显示「等一次自检 tick」，分不清「真没到 6 小时」与「每次都失败」。
  // 口径：失败不推进 6 小时窗口（下一 tick 可重试），但留下 doctorErr 供报告判读。
  sched.doctorTriedAt = now;
  sched.doctorErr = '';
  try {
    // f-535：把七品质探针结果落进账本，sched-report 直接读它 —— 单一来源，不在报告里另算一遍。
    sched.quality = qualitySnapshot(board, now);
    sched.qualityAt = now;
    const findings = doctorScan(board, now);
    sched.doctorAt = now;
    if (!findings.length) return null;
    const result = doctorApply(board, findings, now, { apply: true });
    if (result.fixed.length || result.opened.length) {
      logAction(board, 'scheduler', 'doctor', {
        fixed: result.fixed.map((row) => `${row.kind}:${row.id}`).slice(0, 10),
        opened: result.opened.map((row) => `${row.kind}:${row.id}`).slice(0, 10),
        skipped: result.skipped.length,
      });
      saveBoard(board);
    }
    return result;
  } catch (error) {
    sched.doctorAt = last;
    sched.doctorErr = String((error && (error.message || error.stack)) || error).slice(0, 300);
    logAction(board, 'scheduler', 'doctor-error', { error: sched.doctorErr });
    return null;
  }
}

/**
 * 一轮自动维护。返回改了哪些台账（只用于日志与面板展示）。
 * 经验只自动生成「草稿」：不进注入、不进摘要，采纳后才生效 —— 自动生成的东西不该直接当事实。
 */
function autoMaintain(board, now = Date.now()) {
  const report = { secrets: 0, lessons: 0, grants: 0, tools: 0, changed: false };

  // 1) 凭证：只补名字
  const found = scanSecretNames();
  if (found.length) {
    const prev = Array.isArray(board.secretIndex) ? board.secretIndex : [];
    const map = new Map(prev.map((row) => [row.key, row]));
    for (const row of found) {
      const old = map.get(row.key);
      if (!old) {
        map.set(row.key, row);
        report.secrets += 1;
      } else if (old.source !== row.source) {
        map.set(row.key, { ...old, source: row.source });
      }
    }
    board.secretIndex = [...map.values()].slice(-AUTO_SCAN_MAX);
    if (report.secrets) report.changed = true;
  }

  // 2) 经验：自动收、自动采纳、用多了自动升级。人只看，不需要点任何东西。
  const lessons = normalizeLessons(board.lessons);
  const harvested = new Set(lessons.map((lesson) => lesson.sourceItemId).filter(Boolean));
  const titleKey = (value) => textOf(value).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, '').slice(0, 12);
  const seenTitles = new Set(
    lessons.filter((lesson) => lesson.status !== 'retired').map((lesson) => titleKey(lesson.title)),
  );
  for (const item of board.items) {
    if (item.status !== 'done' && item.status !== 'dropped') continue;
    if (item.lessonAt) continue;
    if (now - Number(item.updatedAt || 0) > 7 * 24 * 60 * 60 * 1000) continue;
    const conclusion = textOf(item.conclusion);
    if (conclusion.length < 30) continue;
    item.lessonAt = now;
    report.changed = true;
    if (harvested.has(item.id)) continue;
    const key = titleKey(item.title);
    // 同一个坑不留两份：标题前 12 个字撞了就跳过（历史上曾一次收出 30 条近似条目）。
    if (key && seenTitles.has(key)) continue;
    board.lessonSeq = Number(board.lessonSeq || 0) + 1;
    lessons.push(
      normalizeLesson({
        id: `l-${board.lessonSeq}`,
        title: item.title.slice(0, 110),
        body: [
          `结论：${conclusion.slice(0, 1500)}`,
          Array.isArray(item.artifacts) && item.artifacts.length
            ? `产物：${item.artifacts.slice(0, 3).join('、')}`
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
        tags: ['auto-harvest'],
        evidence: `${item.id} 的收尾结论`,
        sourceItemId: item.id,
            // 结论够长、标题够具体 → 直接算数（进注入）；短的就留草稿，等它被用到或退役。
        status: conclusion.length >= 40 && textOf(item.title).length >= 6 ? 'active' : 'draft',
        source: 'auto',
        createdAt: now,
        updatedAt: now,
      }),
    );
    harvested.add(item.id);
    if (key) seenTitles.add(key);
    report.lessons += 1;
    if (report.lessons >= AUTO_LESSON_PER_RUN) break;
  }
  // 2a) 注入计数：每小时记一次「这次注入排到了谁」。它跟 hits（真被读）是两件事：
  //     没有它，300 条里永远只有最新的 12 条被注入，其余从没露过面（f-371 实测 hits 全 0）。
  const digestRanked = lessons
    .filter((lesson) => lesson.status === 'active')
    .sort(
      (a, b) =>
        Number(b.hits || 0) - Number(a.hits || 0) ||
        Number(a.injected || 0) - Number(b.injected || 0) ||
        Number(b.updatedAt || 0) - Number(a.updatedAt || 0),
    )
    .slice(0, LESSON_DIGEST);
  for (const lesson of digestRanked) lesson.injected = Number(lesson.injected || 0) + 1;
  if (digestRanked.length) report.changed = true;

  // 2b) 同一个坑重复 ≥2 次 = 这条经验没止住它 → 落一条「该升级成机制」的自检条目
  //     （doctorApply 自带 3 天去重，同一坑不会每轮刷一条）。
  const repeats = [];
  for (const lesson of lessons) {
    if (lesson.status !== 'active') continue;
    if (Number(lesson.repeated || 0) < 2) continue;
    if (Number(lesson.escalatedAt || 0) && now - Number(lesson.escalatedAt) < 3 * 86400000) continue;
    lesson.escalatedAt = now;
    lesson.updatedAt = now;
    repeats.push({
      kind: 'lesson-repeat',
      severity: 'item',
      detail: `经验 ${lesson.id}「${textOf(lesson.title).slice(0, 30)}」同一个坑重复了 ${Number(lesson.repeated) + 1} 次`,
      next: `把 ${lesson.id} 的坑升级成机制（不是再解释一次）：在对应的代码/门禁/单测里加一道「再犯就会被测试或自检抓住」的判据，然后把 ${lesson.id} 标成 promoted 或并入已有 skill。`,
    });
  }
  if (repeats.length) {
    const applied = doctorApply(board, repeats, now, { apply: true });
    report.repeatedItems = Number(applied.opened.length || 0);
    report.changed = true;
  }

  // 2b) 用得多就自动升级成 skill：被 lesson list 查过 ≥3 次、正文够长、还没升级过的。
  for (const lesson of lessons) {
    if (lesson.status !== 'active' || lesson.promoted) continue;
    if (Number(lesson.hits || 0) < 3) continue;
    if (textOf(lesson.body).length < 40) continue;
    try {
      const written = promoteLesson(lesson, '');
      lesson.promoted = { at: now, name: written.name, path: written.path };
      lesson.updatedAt = now;
      report.promoted = Number(report.promoted || 0) + 1;
      report.changed = true;
    } catch {
      /* 写 skill 失败不影响别的 */
    }
  }
  // 2c-1) 老草稿也按同一把尺子重新过一遍：够扎实的直接进注入（不需要人点采纳）。
  for (const lesson of lessons) {
    if (lesson.status !== 'draft' || lesson.source !== 'auto') continue;
    if (textOf(lesson.title).length < 6 || textOf(lesson.body).length < 40) continue;
    lesson.status = 'active';
    lesson.updatedAt = now;
    report.changed = true;
  }
  // 草稿不能无限涨：只留最近 AUTO_LESSON_KEEP 个自动草稿，多出来的自动退役（保留可查）。
  // 这一段每次维护都跑，不只在有新增时跑 —— 否则历史上堆下的草稿永远收不口。
  const autoDrafts = lessons
    .filter((lesson) => lesson.status === 'draft')
    .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
  const overflow = autoDrafts.length - AUTO_LESSON_KEEP;
  if (overflow > 0) {
    for (const old of autoDrafts.slice(0, overflow)) {
      old.status = 'retired';
      old.updatedAt = now;
    }
    report.changed = true;
  }
  // 2c) 长期没人用的自动经验退役（人写的、被用过的、已升级成 skill 的不动）。
  const staleBefore = now - 45 * 24 * 60 * 60 * 1000;
  for (const lesson of lessons) {
    if (lesson.status !== 'active' || lesson.source !== 'auto') continue;
    if (Number(lesson.hits || 0) > 0 || lesson.promoted) continue;
    if (Number(lesson.createdAt || 0) > staleBefore) continue;
    lesson.status = 'retired';
    lesson.updatedAt = now;
    report.changed = true;
  }
  if (report.lessons || report.promoted || overflow > 0 || report.changed) {
    board.lessons = lessons;
    report.changed = true;
  }

  // 3) 授权：未收尾条目要动的权限项，台账里没有就补一条 ask
  try {
    const created = ensureGrantsFor(board.items.filter((item) => isOpen(item)), now);
    if (created.length) {
      report.grants = created.length;
      report.changed = true;
    }
  } catch {
    /* 授权补登记失败不影响别的台账 */
  }

  // 4) 工具：把装了的插件收进台账（只补没有的）
  const tools = normalizeTools(board.tools);
  const known = new Set(tools.map((entry) => entry.name));
  for (const found2 of scanInstalledPlugins()) {
    if (known.has(found2.name)) continue;
    board.toolSeq = Number(board.toolSeq || 0) + 1;
    tools.push(
      normalizeToolEntry({
        id: `t-${board.toolSeq}`,
        name: found2.name,
        kind: found2.kind,
        purpose: found2.purpose,
        tags: found2.tags,
        source: 'auto',
        status: 'active',
        createdAt: now,
        updatedAt: now,
      }),
    );
    known.add(found2.name);
    report.tools += 1;
  }
  if (report.tools) {
    board.tools = tools;
    report.changed = true;
  }

  // 4b) 每天探一次本机 PATH：存在的命令自动进台账（不用人填），缺的记一次 miss。
  const probeAt = Number(board.toolsProbeAt || 0);
  if (now - probeAt > 24 * 60 * 60 * 1000) {
    board.toolsProbeAt = now;
    report.changed = true;
    const knownNames = new Set(tools.map((entry) => entry.name));
    for (const name of TOOLBOX_PROBE) {
      if (knownNames.has(name)) continue;
      const probe = whichCommand(name);
      if (!probe.ok) continue;
      board.toolSeq = Number(board.toolSeq || 0) + 1;
      tools.push(
        normalizeToolEntry({
          id: `t-${board.toolSeq}`,
          name,
          kind: 'cli',
          purpose: `本机 PATH 上探到的命令（${probe.text.slice(0, 60)}）`,
          tags: ['auto-probe'],
          source: 'auto',
          status: 'active',
          verifiedAt: now,
          lastResult: probe.text,
          createdAt: now,
          updatedAt: now,
        }),
      );
      knownNames.add(name);
      report.tools += 1;
      if (report.tools >= AUTO_TOOL_PER_RUN) break;
    }
    board.tools = tools;
  }

  // 4c) 每条 cli 每天验一次还在不在；连续 3 次不在就退役（命令被卸了就别再假装有）。
  let retiredTools = 0;
  for (const entry of tools) {
    if (entry.kind !== 'cli' || entry.status !== 'active') continue;
    if (entry.missing >= 3) {
      entry.status = 'retired';
      entry.updatedAt = now;
      retiredTools += 1;
      continue;
    }
    if (now - Number(entry.verifiedAt || 0) < 24 * 60 * 60 * 1000) continue;
    const probe = whichCommand(entry.name);
    entry.verifiedAt = now;
    entry.lastResult = probe.text.slice(0, 200);
    entry.missing = probe.ok ? 0 : Number(entry.missing || 0) + 1;
    entry.updatedAt = now;
  }
  // 4d) 60 天没人查、又不是人手工加的 → 退役（自动收的东西要能自己清出去）。
  for (const entry of tools) {
    if (entry.status !== 'active' || entry.source === 'human') continue;
    if (Number(entry.hits || 0) > 0) continue;
    if (now - Number(entry.createdAt || 0) < 60 * 24 * 60 * 60 * 1000) continue;
    entry.status = 'retired';
    entry.updatedAt = now;
    retiredTools += 1;
  }
  if (retiredTools) {
    board.tools = tools;
    report.changed = true;
    report.toolsRetired = retiredTools;
  }

  // 5) 授权：限时到期的自动退回「总是询问」（记录留着，机制不装死）。
  try {
    const store = loadGrants();
    let fixed = 0;
    for (const grant of store.grants) {
      if (grant.mode !== 'timed') continue;
      if (Number(grant.expiresAt || 0) > now) continue;
      grant.mode = 'ask';
      grant.expiresAt = 0;
      grant.note = `${textOf(grant.note) ? `${textOf(grant.note)}；` : ''}限时到期，已自动退回总是询问`;
      grant.updatedAt = now;
      fixed += 1;
    }
    if (fixed) {
      saveGrants(store);
      report.grantsExpired = fixed;
      report.changed = true;
    }
  } catch {
    /* 授权库读写失败不影响别的台账 */
  }

  // 6) 凭证只做人能做的事：把「授权在引用、但取不到值」的条目点名，
  //    值本身永远由人填（机器不猜、不写、不回显）。
  try {
    const store = loadGrants();
    const missing = [];
    for (const grant of store.grants) {
      const ref = textOf(grant.secretRef);
      if (!ref) continue;
      const parsed = parseSecretRef(ref);
      if (parsed.kind === 'note' || parsed.kind === 'none') continue;
      if (secretPresence(parsed)) continue;
      missing.push(`${grant.id}(${parsed.kind}:${parsed.target.slice(0, 40)})`);
    }
    report.secretsMissing = missing.length;
    if (missing.length) {
      const stamp = Number(board.secretsCheckAt || 0);
      if (now - stamp > 6 * 60 * 60 * 1000) {
        board.secretsCheckAt = now;
        logAction(board, 'scheduler', 'secret-missing', { refs: missing.slice(0, 6) });
        report.changed = true;
      }
    }
  } catch {
    /* 探测失败不影响别的台账 */
  }

  // f-225：每小时清一次「自动化任务」页里的历史尸体。挂在 maintain 而不是原生对账，
  // 因为对账在拿不到 schedule.catalog 时会提前 return（2026-11-06 实测：nativeCheckAt 在走、
  // nativeSweepAt 一直是空），清扫不该被那个前置条件挡住。
  // maintain 是同步函数 → 这里 fire-and-forget，闭包里自己重新 load/save，别复用外层 board。
  const sweepAt = Number((board.sched && board.sched.nativeSweepAt) || 0);
  if (Date.now() - sweepAt > 60 * 60 * 1000) {
    // f-233：闸门必须**先在盘上写死**再干活。原来只在 async 闭包里写 nativeSweepAt，
    // await 期间别的路径用旧快照 saveBoard 就把它抹回去 —— 实测同一小时的 sweep
    // 在 17:50:47 / 17:51:43 / 17:52:49 连跑三次（60 分钟闸门形同虚设）。
    try {
      const gate = loadBoard();
      gate.sched = { ...(gate.sched && typeof gate.sched === 'object' ? gate.sched : {}), nativeSweepAt: Date.now() };
      saveBoard(gate);
    } catch {
      /* 闸门写不进去也不影响这一轮 */
    }
    Promise.resolve()
      .then(async () => {
        const fresh = loadBoard();
        const swept = await sweepStaleNativeTasks(scheduleService(), fresh, Date.now());
        fresh.sched = {
          ...(fresh.sched && typeof fresh.sched === 'object' ? fresh.sched : {}),
          nativeSweepAt: Date.now(),
          nativeSweepLast: { removed: swept.removed || 0, reason: swept.reason || '' },
        };
        if (!swept.removed && swept.reason) {
          logAction(fresh, 'scheduler', 'native-sweep-unavailable', { reason: swept.reason });
        }
        saveBoard(fresh);
      })
      .catch((error) => {
        try {
          const fresh = loadBoard();
          logAction(fresh, 'scheduler', 'native-sweep-failed', { reason: errorText(error, 120) });
          saveBoard(fresh);
        } catch {
          /* 记不上就算了，下一轮再来 */
        }
      });
  }

  // 5) 大方向「评」：退役候选每小时留一次痕（10 分钟去重）；候选持续 24 小时由机器自己退役（f-528）。
  const retireLogged = logDirectionRetireCandidates(board, now);
  if (retireLogged.length) {
    report.retireCandidates = retireLogged.length;
    report.changed = true;
  }
  const autoRetired = autoRetireDirections(board, now);
  if (autoRetired.length) {
    report.autoRetired = autoRetired;
    report.changed = true;
  }

  if (report.changed) {
    logAction(board, 'scheduler', 'auto-maintain', {
      secrets: report.secrets,
      lessons: report.lessons,
      grants: report.grants,
      tools: report.tools,
    });
  }
  return report;
}

/* ------------------------------------------------------------------ */
/* 主机侧执行器（v0.69）：大方向到点后由宿主自己开会话、自己发提示词，   */
/* 不再等浏览器面板。只有 direction 这一类先走主机（一天几条，可控），    */
/* 其余（重新判断 / 发送 / 机机）仍由面板执行。                          */
/* ------------------------------------------------------------------ */

let pluginCtx = null;
let hostBusy = false;

function hostExecEnabled() {
  const raw = pluginConfig();
  // 默认开：不然「0 点自己跑」永远得有人守着页面。配置里写 hostExec:false 可关掉。
  return raw.hostExec !== false;
}

/** 给一条大方向要一个属于它自己的会话（第一次用时创建，之后一直复用）。 */
async function ensureDirectionSession(controller, board, dir, probe = sessionSandboxMode) {
  const wanted = directionWorkspace(dir);
  const existing = textOf(dir.hostSessionId);
  const mode = existing ? textOf(probe(existing)) : '';
  const bad = Boolean(existing) && isBadSandboxMode(mode);
  // 换了工作空间就不能复用旧会话：会话的 cwd 在 create 时就定死了，
  // 复用它等于继续在起不了 shell 的目录里干活（2026-11-05 就是这么卡了 4 条）。
  // 会话挂着坏沙箱预设（workspace-write）同理：复用它等于每轮都派进一个起不了 shell 的会话
  // —— f-129/f-130 就是这么被旧 d-2 会话钉住的。新会话会拿到 profile 的 defaultPreset。
  if (existing && textOf(dir.hostSessionCwd) === wanted && !bad) return existing;
  if (bad) {
    const recent =
      Number(dir.sessionRebuiltAt || 0) > Date.now() - 24 * 60 * 60 * 1000 ? Number(dir.sessionRebuilds || 0) : 0;
    // 同一天内重建两次还是坏沙箱：不是会话旧了，是默认预设没改，再建也没用 —— 停下并写清。
    if (recent >= 2) {
      throw new Error(
        `${dir.id} 的宿主会话仍是 ${mode} 沙箱（重建 ${recent} 次没用）：profile 的 defaultPreset 没落到 danger-full-access，机器会话起不了 shell`,
      );
    }
  }
  // agent preset：焦点台自身优化（调度 / 全自动化 / 灵魂与大纲）这类方向，用「创造模式」
  // （cordis preset：标准能力 + 运行时检查 + 插件实验），其余方向沿用 profile 默认。
  // 2026-11-06 望月点出「针对焦点台的优化应该在有更强自省能力的模式里跑」，这里把它落到实处。
  const wantedPreset = textOf(dir.agentPreset);
  let created;
  try {
    created = await controller.create(
      wantedPreset ? { cwd: wanted, agentPreset: wantedPreset } : { cwd: wanted },
    );
  } catch (error) {
    // preset 名字写错不该让整条方向废掉：退回默认预设，并留痕。
    logAction(loadBoard(), 'machine', 'direction-preset-fallback', {
      directionId: dir.id,
      agentPreset: wantedPreset,
      error: String((error && (error.message || error.code)) || error).slice(0, 160),
    });
    created = await controller.create({ cwd: wanted });
  }
  const sessionId = textOf(created && created.sessionId);
  if (!sessionId) throw new Error('宿主没能建出会话');
  markMachineSession(sessionId, { origin: 'direction', directionId: dir.id });
  const fresh = normalizeDirections(board.directions);
  const target = fresh.find((entry) => entry.id === dir.id);
  if (target) {
    target.hostSessionId = sessionId;
    target.hostSessionCwd = wanted;
  }
  if (bad) {
    const stamp = Date.now();
    if (target) {
      const recent =
        Number(target.sessionRebuiltAt || 0) > stamp - 24 * 60 * 60 * 1000 ? Number(target.sessionRebuilds || 0) : 0;
      target.sessionRebuilds = recent + 1;
      target.sessionRebuiltAt = stamp;
    }
    logAction(board, 'machine', 'direction-session-rebuild', {
      directionId: dir.id,
      from: existing,
      mode,
      to: sessionId,
    });
  }
  if (target) board.directions = fresh;
  saveBoard(board);
  return sessionId;
}

/**
 * f-503（望月原话）：「超级焦点所在的对话，其相关的提示词需求具备最高优先级，被提升到最优先去发送；
 * 如果与 dsh 的设定冲突、在同一个对话里无法被提升最高优先级，那么就单开一个新对话去专门做超级焦点的需求。」
 *
 * 现状（改之前）：超级焦点在队列里是 rank 0、零等待，**投递仍然走它所在的会话** ——
 * 那条会话里如果正压着人的若干轮（宿主每条会话一个队列，插件没有插队的接口），
 * 超级焦点的提示词就排在人后面，等于只在「排队顺序」上最高、不在「发送时刻」上最高。
 *
 * 所以这里给超级焦点留一条**专用会话**（第一次用时创建，之后复用）：它不和任何人抢队列，
 * 进来的提示词几乎立刻被执行。会话 id 记在 `board.sched.superSessionId`，人/机都能看见这条会话。
 */
/**
 * f-772：机机会话用哪个 agent preset —— 一条统一口径（条目 > 方向 > 空）。
 *
 * 为什么要有它：2026-11-06 望月就点过「针对焦点台的优化应该在有更强自省能力的模式里跑」，
 * 当天加了 `dir.agentPreset` 机制，但它只在 `ensureDirectionSession` 这一条建会话路径生效；
 * 另外三处（超焦专用会话 / 活方向会话重建 / 条目兜底建会话 / nudge 兜底）都静默回落标准模式。
 * 于是「焦点台自己优化自己」的活大多仍跑在标准模式里 —— 2026-11-08 望月又问了一次
 * 「会不会因为默认标准模式而非创造模式，导致一直实现困难」。
 *
 * 返回 '' 表示沿用 profile 默认（不传 agentPreset）。
 */
function machinePresetOf(board, item, dir) {
  const fromItem = textOf(item && item.agentPreset);
  if (fromItem) return fromItem;
  const fromDirArg = textOf(dir && dir.agentPreset);
  if (fromDirArg) return fromDirArg;
  const dirId = textOf(item && item.directionId);
  if (dirId) {
    const hit = normalizeDirections(board && board.directions).find((entry) => entry.id === dirId);
    if (hit && textOf(hit.agentPreset)) return textOf(hit.agentPreset);
  }
  return '';
}

async function ensureSuperSession(controller, board, item, deps = {}) {
  if (!controller || typeof controller.create !== 'function') throw new Error('宿主没有 sessionController.create');
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const bytesOf = typeof deps.sessionBytes === 'function' ? deps.sessionBytes : sessionBytesOf;
  const existing = textOf(sched.superSessionId);
  // f-616：超焦会话也要按体积轮换 —— autoTargetSession 那条路径对超焦被显式排除（`!isSuperTarget`），
  // 于是它只增不减：实测 18:00 建、22:26 已 3.13MB（阈值 2.5MB），每轮都把整份历史重发一遍。
  // 超限就新建一条接管，旧的留着只读（不删，别毁证据）。
  const existingBytes = existing ? Number(bytesOf(existing) || 0) : 0;
  const tooLong = existingBytes > SESSION_MAX_BYTES;
  if (existing && !tooLong && !isBadSandboxMode(sessionSandboxMode(existing))) return existing;
  // 工作空间：条目自己记的 cwd > 所属方向的工作空间 > 进程目录。
  // 最后一级只是兜底：进程目录是 profile 目录（没有仓库上下文），所以留痕里记一笔 workspaceFrom，
  // 事后能看出这条会话是「没方向可用」才落在那儿的（2026-11-07 实测 f-509 探针就落在 profiles\desktop）。
  const dir = normalizeDirections(board.directions).find((entry) => entry.id === textOf(item && item.directionId));
  const itemCwd = textOf(item && item.cwd);
  const dirCwd = dir ? directionWorkspace(dir) : '';
  const wanted = itemCwd || dirCwd || process.cwd();
  const workspaceFrom = itemCwd ? 'item.cwd' : dirCwd ? 'direction' : 'process.cwd';
  // f-772：超焦会话也要带 preset —— 它是「焦点台自己优化自己」最常走的那条路。
  const superPreset = machinePresetOf(board, item, dir);
  const created = await controller.create(superPreset ? { cwd: wanted, agentPreset: superPreset } : { cwd: wanted });
  const sessionId = textOf(created && created.sessionId);
  if (!sessionId) throw new Error('宿主没能建出超级焦点会话');
  markMachineSession(sessionId, { origin: 'super', directionId: textOf(item && item.directionId) });
  board.sched = {
    ...sched,
    superSessionId: sessionId,
    superSessionAt: Date.now(),
    superSessionCwd: wanted,
  };
  saveBoard(board);
  logAction(board, 'machine', 'super-session-created', { sessionId, cwd: wanted, workspaceFrom, from: existing || '' });
  // f-616：换人时把「为什么换」写清楚（旧会话多大、上限多少），事后可核对。
  if (existing && tooLong) {
    logAction(board, 'machine', 'super-session-rotated', {
      from: existing,
      to: sessionId,
      bytes: existingBytes,
      limit: SESSION_MAX_BYTES,
      fromMB: Math.round((existingBytes / 1048576) * 100) / 100,
    });
    if (board.sched && typeof board.sched === 'object') board.sched.superRetired = [...(Array.isArray(sched.superRetired) ? sched.superRetired : []), existing].slice(-5);
  }
  saveBoard(board);
  return sessionId;
}

/** 跑掉队首那条「该由主机执行」的大方向。一次只跑一条。 */
/**
 * DSH 自带「自动化任务」（宿主服务 ctx.schedule）：durable、重启不丢、有投递历史，
 * 人在「自动化任务」面板里也能看见。焦点台只借它**投递**，判断与节流仍在自己手里。
 * 契约：create(sessionId, {title, prompt, after_seconds}) —— 不可用或失败时退回原路径。
 */
function scheduleService() {
  try {
    return pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('schedule') : null;
  } catch {
    return null;
  }
}

async function fireViaSchedule(sessionId, title, prompt, afterSeconds = 5) {
  if (String(process.env.FB_USE_SCHEDULES || '') === '0') return { ok: false, reason: 'disabled-by-env' };
  const svc = scheduleService();
  if (!svc || typeof svc.create !== 'function') return { ok: false, reason: 'no-schedule-service' };
  try {
    const secs = Math.max(5, Math.round(Number(afterSeconds) || 5));
    const created = await scheduleCreateCompat(svc, {
      sessionId,
      title: String(title || '焦点台').slice(0, 80),
      prompt: String(prompt || ''),
      timing: { kind: 'after', afterSeconds: secs },
      legacy: { after_seconds: secs },
    });
    if (!created.ok) return { ok: false, reason: created.reason };
    const record = created.record || {};
    return { ok: true, via: created.via, id: record.id || '', scheduledAt: record.scheduledAt || '' };
  } catch (error) {
    const reason = String((error && (error.code || error.message)) || error).slice(0, 120);
    return { ok: false, reason };
  }
}

/**
 * f-130：会话还活着吗 —— 这条焦点在它会话里最近 6 小时有没有产出过回答（seen.at）。
 * 注意这只回答「有没有回答」，不回答「会话本身还在不在长」，后者看 sessionFresh。
 */
function sessionHealth(board, item, now = Date.now()) {
  const sid = textOf((item && (item.sessionId || item.sendSessionId)) || '');
  if (!sid) return { ok: false, why: '没有会话归属' };
  const sched = board && board.sched && typeof board.sched === 'object' ? board.sched : {};
  const mark = sched.seen && typeof sched.seen === 'object' ? sched.seen[item.id] : null;
  const seenAt = Number((mark && mark.at) || 0);
  if (!mark || !seenAt) return { ok: false, why: '这条焦点在它会话里没有任何回答记录' };
  const ageMs = now - seenAt;
  if (ageMs > 6 * 60 * 60 * 1000) {
    return { ok: false, why: `会话 ${Math.round(ageMs / 3600000)} 小时没有产出` };
  }
  return { ok: true, seq: Number(mark.seq || 0) };
}

/**
 * f-130：会话文件最近有没有在长。lookup 可注入，单测不用碰真 ~/.dsh/sessions。
 * 返回 { ok, ageMs, why }。
 */
function sessionFresh(
  sessionId,
  now = Date.now(),
  lookup = (sid) => sessionFiles().get(sid),
  maxAgeMs = 6 * 60 * 60 * 1000,
) {
  const sid = textOf(sessionId);
  if (!sid) return { ok: false, ageMs: 0, why: '空会话 id' };
  const file = typeof lookup === 'function' ? lookup(sid) : '';
  if (!file) return { ok: false, ageMs: 0, why: '本机找不到这条会话的文件' };
  try {
    const mtime = fs.statSync(file).mtimeMs;
    const ageMs = now - mtime;
    return {
      ok: ageMs <= maxAgeMs,
      ageMs,
      why: ageMs <= maxAgeMs ? '' : `会话文件 ${Math.round(ageMs / 3600000)} 小时没更新`,
    };
  } catch {
    return { ok: false, ageMs: 0, why: '读不到会话文件的时间' };
  }
}

/**
 * f-130：这一发要不要换会话？
 *
 * 为什么要两个信号一起看（2026-11-06 实测）：
 * - f-52 钉的会话文件 631 分钟没动、派进去的提示词零回答 → 死会话，换；
 * - d-2 的会话 0 分钟前还在长，只是「这条焦点还没轮到回答」→ **不能换**：
 *   换了等于把活从一条活会话里抢走，还会每轮写一条假 auto-rehomed。
 * 所以：有回答 → 不换；没回答但会话文件还在长 → 不换；既不回答、文件也不长 → 换。
 */
function shouldRehome(board, item, sessionId, now = Date.now(), lookup) {
  const health = sessionHealth(board, item, now);
  if (health.ok) return { rehome: false, health, fresh: null };
  const fresh = sessionFresh(sessionId, now, lookup);
  return { rehome: !fresh.ok, health, fresh };
}

/**
 * 把一条机机条目换到新会话：切 sessionId、把 seen 的基线归零（旧会话的序号跟新会话无关）、留痕。
 * 返回 { from, to }；账本里找不到这条时返回 null（不写日志）。
 */
function rehomeDeadSession(board, item, nextSessionId, why, now = Date.now()) {
  const target = board.items.find((entry) => entry && entry.id === item.id);
  const to = textOf(nextSessionId);
  if (!target || !to) return null;
  const from = textOf(target.sessionId);
  target.sessionId = to;
  target.updatedAt = now;
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : null;
  if (sched && sched.seen && sched.seen[item.id]) {
    // seq 归零 = 下一轮扫描按新会话重新建基线；why 写清原因，面板「看全貌」能对上。
    sched.seen[item.id] = {
      ...sched.seen[item.id],
      seq: 0,
      at: 0,
      matched: false,
      score: 0,
      hits: [],
      why: '换会话后重置基线',
    };
  }
  logAction(board, 'scheduler', 'auto-rehomed', { itemId: item.id, from, to, why: textOf(why) });
  return { from, to };
}

/**
 * f-130：要一个**活的**方向会话。现成的活着就复用；文件已经不长（死会话）就新建一条并落盘。
 * 与 ensureDirectionSession 的区别：那个只看「cwd 变没变 / 沙箱坏没坏」，不看会话是不是还在产出。
 */
async function ensureLiveDirectionSession(controller, board, dir, now = Date.now()) {
  const existing = textOf(dir.hostSessionId);
  if (existing && sessionFresh(existing, now).ok) return existing;
  const wanted = directionWorkspace(dir);
  // f-772：活方向会话重建也要带 preset（原来只有 ensureDirectionSession 带）。
  const livePreset = machinePresetOf(board, null, dir);
  const created = await controller.create(livePreset ? { cwd: wanted, agentPreset: livePreset } : { cwd: wanted });
  const sessionId = textOf(created && created.sessionId);
  if (!sessionId) throw new Error('宿主没能建出会话');
  markMachineSession(sessionId, { origin: 'direction', directionId: dir.id });
  // 写盘用刚读的账本，别拿调用方那份旧 board 整份覆盖（f-60 的教训：会把别人刚写的代次/日志盖回去）。
  const settled = loadBoard();
  const fresh = normalizeDirections(settled.directions);
  const target = fresh.find((entry) => entry.id === dir.id);
  if (target) {
    target.hostSessionId = sessionId;
    target.hostSessionCwd = wanted;
    settled.directions = fresh;
    logAction(settled, 'machine', 'direction-session-rebuild', {
      directionId: dir.id,
      from: existing,
      to: sessionId,
      reason: '方向会话文件不再更新（死会话）',
    });
    saveBoard(settled);
  }
  return sessionId;
}

/**
 * f-130：auto 派发前决定「这一发投给哪条会话」。
 *
 * 返回 { sessionId, rehome, skipped }：
 * - rehome 非空 = 换了会话（已落盘，带 from/to）；
 * - skipped 有值 = 不该硬发（调用方把 job 出队），比如会话死了又没有可换的大方向；
 * - 其余情况 sessionId 原样返回。
 * lookup 可注入（sessionFresh 的会话文件查询），单测不用碰真 ~/.dsh/sessions。
 */
async function autoTargetSession(controller, board, item, sessionId, now = Date.now(), lookup) {
  const from = textOf(sessionId);
  if (!from) return { sessionId: from, rehome: null };
  const verdict = shouldRehome(board, item, from, now, lookup);
  // f-241：会话没坏但历史太长 → 也换（不换就每轮重发一大坨上下文，token 全花在重复历史上）。
  const bytes = sessionBytesOf(from);
  const tooLong = bytes > SESSION_MAX_BYTES;
  if (!verdict.rehome && !tooLong) return { sessionId: from, rehome: null };
  const why = verdict.rehome ? verdict.health.why : `会话历史 ${(bytes / 1048576).toFixed(1)}MB 超过上限`;
  const dir = normalizeDirections(board.directions).find((entry) => entry.id === textOf(item.directionId));
  if (!dir) return { sessionId: from, rehome: null, skipped: `${why}且没有归属的大方向可换` };
  let nextSession = '';
  try {
    nextSession = await ensureLiveDirectionSession(controller, board, dir, now);
  } catch (error) {
    return {
      sessionId: from,
      rehome: null,
      skipped: `会话不健康且建不出新会话：${String((error && error.message) || error)}`,
    };
  }
  // 目标跟当前是同一条 = 不做无意义的「换」，免得每轮写一条假 auto-rehomed。
  if (!nextSession || nextSession === from) return { sessionId: from, rehome: null };
  // 用 loadBoard() 重新读一次再写：调用方那份 board 可能已经被别的写盘盖过（f-60 的教训）。
  const fresh = loadBoard();
  const moved = rehomeDeadSession(fresh, item, nextSession, why, now);
  if (!moved) return { sessionId: from, rehome: null };
  saveBoard(fresh);
  return { sessionId: moved.to, rehome: moved };
}

/**
 * 把大方向的周期唤醒交给宿主自带的「自动化任务」（ctx.schedule）。
 *
 * 为什么：焦点台自己那套 directionDue 只有「宿主进程活着 + 调度 tick 在跑」才动；
 * 原生 schedule 是 durable 的（重启不丢）、有投递历史、人在「自动化任务」面板里能看见。
 * 契约：create(sessionId, {title,prompt,daily|weekly|every_seconds}) → ScheduleRecord{id}。
 * 失败就退回焦点台自己的调度（directionDue 会为没有 nativeScheduleId 的方向继续排）。
 */
function nativeTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

/**
 * 宿主 schedule 服务的 **v2** 时间表载荷（`@deepseek-ai/dsh-schedule` README：
 * `create({ title, prompt, timing, target }, actorSessionId?)`，`timing.kind` 取
 * after / at / every / daily / weekly / cron / rrule，只认对应选择器）。
 *
 * 为什么要有这一层（2026-11-06 f-145 实盘）：插件一直用 v1 的
 * `create(sessionId, { title, prompt, daily|weekly|every_seconds })`，宿主升级到 v2 后
 * 直接报 `invalid_rule` —— 建不出原生任务，方向的周期唤醒只能退回进程内调度（应用关掉就不跑）。
 * d-8 的原生任务还在，是因为它是升级前建的（v2 兼容读 v1）。
 */
function scheduleTimingOf(schedule) {
  const s = normalizeDirectionSchedule(schedule);
  // f-198：v2 的契约是「恰好 kind + 对应的那一个选择器」（宿主的 validateTiming /
  // parseDailyInput / parseWeeklyInput 用 hasExactKeys 卡死），多一个键就 invalid_rule：
  //   every  → { kind:'every', every_seconds:<整数 ≥60> }
  //   daily  → { kind:'daily', daily:{ time:'HH:mm:ss(.SSS)', time_zone:'IANA' } }
  //   weekly → { kind:'weekly', weekly:{ time, time_zone, weekdays } }
  // 以前传的是 camelCase（everySeconds / time / timeZone 平铺），v2 与 v1 都拒 —— 于是
  // 任何方向一旦丢了原生任务就再也建不回来（2026-11-06 d-8 每 10 分钟重试失败的根因）。
  if (s.type === 'interval') return { kind: 'every', every_seconds: Math.max(60, Math.round(s.intervalMin * 60)) };
  const time = /^\d{2}:\d{2}$/.test(s.time) ? `${s.time}:00.000` : s.time;
  const zone = nativeTimeZone();
  if (s.type === 'weekly') return { kind: 'weekly', weekly: { time, time_zone: zone, weekdays: s.weekdays } };
  return { kind: 'daily', daily: { time, time_zone: zone } };
}

/**
 * 建任务：先按 v2 签名试，失败再退回 v1（老宿主）。两个都失败时把两边的错误都带出来，
 * 不再只留一个 `invalid_rule`（看不清到底是签名不对还是输入不合法）。
 */
async function scheduleCreateCompat(svc, { sessionId, title, prompt, timing, legacy }) {
  if (!svc || typeof svc.create !== 'function') return { ok: false, reason: 'no-schedule-service' };
  let v2Error = null;
  try {
    const record = await svc.create({ title, prompt, timing, target: { kind: 'session', sessionId } }, sessionId);
    return { ok: true, record, via: 'v2' };
  } catch (error) {
    v2Error = error;
  }
  try {
    const record = await svc.create(sessionId, { title, prompt, ...legacy });
    return { ok: true, record, via: 'v1' };
  } catch (error) {
    return {
      ok: false,
      reason: `v2:${errorText(v2Error, 90)} | v1:${errorText(error, 90)}`.slice(0, 220),
    };
  }
}

/** 删任务：v2 走 `edit({id, action:'delete'})`，失败再退回 v1 的 `delete({sessionId,id})`。 */
async function scheduleDeleteCompat(svc, { sessionId, id }) {
  const errors = [];
  if (svc && typeof svc.edit === 'function') {
    try {
      await svc.edit({ id, action: 'delete' }, sessionId);
      return { ok: true, via: 'v2' };
    } catch (error) {
      errors.push(errorText(error, 90));
    }
  }
  if (svc && typeof svc.delete === 'function') {
    try {
      await svc.delete({ sessionId, id });
      return { ok: true, via: 'v1' };
    } catch (error) {
      errors.push(errorText(error, 90));
    }
  }
  return { ok: false, reason: errors.filter(Boolean).join(' | ').slice(0, 220) || 'no-delete-api' };
}

function nativeTimingOf(schedule) {
  const s = normalizeDirectionSchedule(schedule);
  if (s.type === 'interval') return { every_seconds: Math.max(60, Math.round(s.intervalMin * 60)) };
  const time = /^\d{2}:\d{2}$/.test(s.time) ? `${s.time}:00` : s.time;
  if (s.type === 'weekly') return { weekly: { time, time_zone: nativeTimeZone(), weekdays: s.weekdays } };
  return { daily: { time, time_zone: nativeTimeZone() } };
}

async function ensureNativeDirection(dirId) {
  if (String(process.env.FB_USE_SCHEDULES || '') === '0') return { ok: false, reason: 'disabled-by-env' };
  const svc = scheduleService();
  if (!svc || typeof svc.create !== 'function') return { ok: false, reason: 'no-schedule-service' };
  const initial = loadBoard();
  const dir = normalizeDirections(initial.directions).find((entry) => entry.id === dirId);
  if (!dir) return { ok: false, reason: 'unknown-direction' };
  if (dir.status !== 'active' || !dir.enabled) return { ok: false, reason: 'direction-not-active' };
  // 时间表变了就得让原生任务跟着变：以前只要 nativeScheduleId 在就直接 return，
  // 于是「每天 00:30」被改成「每 90 分钟」后，面板上还是每天一次（2026-11-05 d-8 实测踩到）。
  const timingKey = JSON.stringify(nativeTimingOf(dir.schedule));
  // f-277：原生任务一律用 compact 版（它是重复轮）；保存上下文供下面的新建分支复用。
  const wantPrompt = composeDirectionPrompt(dir, Date.now(), { compact: true });
  if (dir.nativeScheduleId && textOf(dir.nativeTiming) === timingKey) {
    // f-277：节奏没变也要看 prompt 有没有过期 —— 以前这里直接 return，于是 prompt 冻结在
    // 「创建那一刻」，改守则 / 改文案都不会刷新（2026-11-06 实测 d-13 / d-14 仍是 15 条全文）。
    let refreshed = { ok: true, skipped: 'same', chars: wantPrompt.length };
    try {
      refreshed = await refreshNativePrompt(svc, dir, wantPrompt);
    } catch (error) {
      refreshed = { ok: false, reason: errorText(error, 120) };
    }
    if (refreshed && refreshed.refreshed) {
      const board0 = loadBoard();
      const fresh0 = normalizeDirections(board0.directions);
      const target0 = fresh0.find((entry) => entry.id === dirId);
      if (target0) {
        target0.nativePromptChars = refreshed.chars;
        target0.updatedAt = Date.now();
        board0.directions = fresh0;
        saveBoard(board0);
      }
      logAction(loadBoard(), 'scheduler', 'direction-native-prompt-refresh', {
        directionId: dirId,
        from: refreshed.from,
        chars: refreshed.chars,
        via: refreshed.via,
      });
    } else if (refreshed && refreshed.ok === false) {
      logAction(loadBoard(), 'scheduler', 'direction-native-prompt-refresh-failed', {
        directionId: dirId,
        reason: textOf(refreshed.reason).slice(0, 160),
      });
    }
    return { ok: true, skipped: 'already', id: dir.nativeScheduleId, prompt: refreshed };
  }
  // 旧任务先记下、**不要先删**：2026-11-06 实测「先删后建、建失败（invalid_rule）」会把方向的
  // 原生任务直接弄丢（d-9 就这么丢的），之后只能退回进程内调度 —— 应用一关就再也不跑。
  // 建成新的再删旧的，最坏只是短暂两条同时存在（同名清扫也会兜底）。
  const oldId = textOf(dir.nativeScheduleId);
  let oldOwner = textOf(dir.hostSessionId);
  if (oldId && typeof svc.catalog === 'function') {
    try {
      const rows = await svc.catalog();
      const rec = (Array.isArray(rows) ? rows : []).find((row) => textOf(row && row.id) === oldId);
      if (rec && textOf(rec.sessionId)) oldOwner = textOf(rec.sessionId);
    } catch {
      /* 拿不到就用 dir 上的 */
    }
  }
  const check = workspaceCheck(dir.cwd);
  if (!check.ok) return { ok: false, reason: `cwd:${check.reason}` };
  let sessionId = textOf(dir.hostSessionId);
  if (!sessionId) {
    const controller = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('sessionController') : null;
    if (!controller || typeof controller.create !== 'function') return { ok: false, reason: 'no-controller' };
    // f-772：方向会话的探针建会话也带 preset（与另三条建会话路径同口径）。
    const probePreset = machinePresetOf(board, null, dir);
    const created = await controller.create(probePreset ? { cwd: check.path, agentPreset: probePreset } : { cwd: check.path });
    sessionId = textOf(created && created.sessionId);
    if (!sessionId) return { ok: false, reason: 'create-failed' };
  }
  const created = await scheduleCreateCompat(svc, {
    sessionId,
    title: `方向 ${dir.id}：${dir.title}`.slice(0, 80),
    prompt: wantPrompt,
    timing: scheduleTimingOf(dir.schedule),
    legacy: nativeTimingOf(dir.schedule),
  });
  if (!created.ok) throw new Error(created.reason);
  const record = created.record;
  const board = loadBoard();
  const fresh = normalizeDirections(board.directions);
  const target = fresh.find((entry) => entry.id === dirId);
  if (target) {
    target.hostSessionId = sessionId;
    target.hostSessionCwd = check.path;
    target.nativeScheduleId = textOf(record && record.id);
    target.nativeTiming = timingKey;
    target.nativePromptChars = wantPrompt.length;
    target.updatedAt = Date.now();
    board.directions = fresh;
    saveBoard(board);
  }
  // 新任务已经建成并落盘 → 现在才删旧的（顺序反过来会在建失败时把方向的原生任务弄丢）。
  if (oldId && oldId !== textOf(record && record.id) && (typeof svc.delete === 'function' || typeof svc.edit === 'function')) {
    try {
      await scheduleDeleteCompat(svc, { sessionId: oldOwner, id: oldId });
      logAction(loadBoard(), 'machine', 'direction-native-reschedule', {
        directionId: dirId,
        oldScheduleId: oldId,
        reason: '时间表变了（建成新的再删旧的）',
      });
    } catch {
      /* 删不掉就留给下面的同名清扫 */
    }
  }
  // 扫一遍同名任务：历史上改时间表会留下「幽灵」（旧节奏继续按时触发）。
  // 只保留刚建的那条，其余按 title 前缀 `方向 d-X：` 全删掉。
  try {
    if (typeof svc.catalog === 'function' && (typeof svc.delete === 'function' || typeof svc.edit === 'function')) {
      const rows = await svc.catalog();
      const prefix = `方向 ${dir.id}：`;
      for (const row of Array.isArray(rows) ? rows : []) {
        const rowId = textOf(row && row.id);
        if (!rowId || rowId === textOf(record && record.id)) continue;
        if (!textOf(row.title).startsWith(prefix)) continue;
        try {
          await scheduleDeleteCompat(svc, { sessionId: textOf(row.sessionId), id: rowId });
          logAction(loadBoard(), 'machine', 'direction-native-sweep', { directionId: dirId, removed: rowId });
        } catch {
          /* 单条删不掉不影响主流程 */
        }
      }
    }
  } catch {
    /* catalog 不可用就算了 */
  }
  logAction(board, 'machine', 'direction-native-schedule', {
    directionId: dirId,
    scheduleId: textOf(record && record.id),
    sessionId,
  });
  return { ok: true, id: textOf(record && record.id) };
}

/** 后台建原生任务，不阻塞工具调用；失败只记录，方向仍由 directionDue 兜底。 */
function syncDirectionNative(dirId) {
  Promise.resolve()
    .then(() => ensureNativeDirection(dirId))
    .catch((error) => {
      const reason = errorText(error, 200);
      const board = loadBoard();
      const fresh = normalizeDirections(board.directions);
      const target = fresh.find((entry) => entry.id === dirId);
      if (target) {
        target.lastResult = `原生任务没建成：${reason}`;
        board.directions = fresh;
        saveBoard(board);
      }
      logAction(board, 'machine', 'direction-native-failed', { directionId: dirId, reason });
    });
}

/**
 * 错误对象 → 「code: message」一行。
 * 别只取 code（`error.code || error.message`）：`invalid_rule` 单看没有信息量，
 * 真正的原因（例如 rrule 哪个字段不合法）只在 message 里。2026-11-06 f-145 踩到。
 */
function errorText(error, max = 200) {
  if (!error) return 'unknown';
  const code = String(error.code || '').trim();
  const message = String(error.message || '').trim();
  const line = [code, message].filter(Boolean).join(': ') || String(error);
  return line.slice(0, max);
}

/**
 * 「原生任务的节奏」和「方向自己的时间表」是不是一致（f-145，2026-11-06）。
 *
 * 为什么需要：原生任务建好就固定节奏。方向后来改了时间表（或历史数据根本没有
 * nativeTiming）时，`ensureNativeDirection` 不会自己跑 —— 只有「人保存一次时间表」
 * 才会重排。于是 d-9 的原生任务停在「每天 00:30」，而方向写的是「每 60 分钟」，
 * 一天只被叫醒一次（望月原话：「花儿都谢啦」）。
 *
 * 判据：active + enabled + 原生任务还在，但 `nativeTiming` 与当前 schedule 算出来的
 * 节奏不一致 → 需要重排。纯函数（timingOf 可注入）便于单测。
 */
function nativeCadenceDrift(dirs, aliveIds, timingOf = nativeTimingOf) {
  const alive = aliveIds instanceof Set ? aliveIds : new Set(Array.isArray(aliveIds) ? aliveIds : []);
  const out = [];
  for (const dir of Array.isArray(dirs) ? dirs : []) {
    if (!dir || !dir.nativeScheduleId) continue;
    if (!alive.has(dir.nativeScheduleId)) continue; // 任务已不在：走 gone 分支，不在这里重排
    if (dir.status !== 'active' || !dir.enabled) continue;
    const want = JSON.stringify(timingOf(dir.schedule));
    if (textOf(dir.nativeTiming) === want) continue;
    out.push({ id: dir.id, from: textOf(dir.nativeTiming) || '(空)', want });
  }
  return out;
}

/**
 * 对账（每 10 分钟一次，读宿主那边的 schedule catalog）：
 *   1) 人可能在「自动化任务」面板里把这条方向的原生任务删了 → 清掉 nativeScheduleId、
 *      回退到焦点台自己的调度，否则那条方向会静默地再也不跑（比报错更糟）；
 *   2) 「原生任务的节奏」和「方向自己的时间表」不一致 → 重排（见 nativeCadenceDrift）。
 */
/**
 * f-180：原生任务的「投递快照」——把 catalog 行里可能出现的几种字段名统一成
 * { deliveredAt, nextAt, sessionId }。
 *
 * 为什么要兼容多字段：schedule 服务的 catalog 行到底带不带 lastDelivery/nextRunAt
 * 没有公开契约（2026-11-06 实测：durable 存储里有 lastDelivery.scheduledAt，但 catalog
 * 返回什么没人写过）。宁可多认几个字段名，也不要因为字段名猜错就整条链路静默失效。
 * 纯函数，便于单测注入各种形状。
 */

/**
 * f-180：时间字段一律走这里 —— durable 存储里是 ISO 字符串（`2026-11-06T05:31:28.064Z`），
 * catalog 行的形态未知（可能数字、也可能字符串）。只认 number 会把真实数据全判成 0
 * （2026-11-06 实测踩到：store 明明有 lastDelivery，回退读出来却是 0）。
 */
function epochOf(value) {
  if (value === null || value === undefined || value === '') return 0;
  const n = typeof value === 'string' ? Date.parse(value) : Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function nativeDeliverySnapshot(row) {
  if (!row || typeof row !== 'object') return { deliveredAt: 0, nextAt: 0, sessionId: '' };
  const last = row.lastDelivery && typeof row.lastDelivery === 'object' ? row.lastDelivery : {};
  const deliveredAt =
    epochOf(last.scheduledAt) ||
    epochOf(last.deliveredAt) ||
    epochOf(row.lastDeliveredAt) ||
    epochOf(row.deliveredAt) ||
    epochOf(row.lastDeliveryAt);
  const nextAt =
    epochOf(row.nextRunAt) ||
    epochOf(row.scheduledAt) ||
    epochOf(row.nextAt) ||
    epochOf(row.next && row.next.scheduledAt);
  const sessionId = textOf(row.sessionId) || textOf(row.target && row.target.sessionId);
  return { deliveredAt, nextAt, sessionId };
}

/**
 * f-180：把一次「原生投递」写回方向（幂等：同一次投递只记一次）。
 * 返回 { changed, deliveredAt, nextAt }，不写盘（调用方决定落盘时机）。
 */
function applyNativeDelivery(dir, row) {
  if (!dir || typeof dir !== 'object') return { changed: false, deliveredAt: 0, nextAt: 0 };
  const snap = nativeDeliverySnapshot(row);
  if (!snap.deliveredAt) return { changed: false, deliveredAt: 0, nextAt: 0 };
  const before = Number(dir.nativeDeliveredAt || 0);
  if (before >= snap.deliveredAt) return { changed: false, deliveredAt: before, nextAt: Number(dir.nativeNextAt || 0) };
  dir.nativeDeliveredAt = snap.deliveredAt;
  if (snap.nextAt) dir.nativeNextAt = snap.nextAt;
  return { changed: true, deliveredAt: snap.deliveredAt, nextAt: Number(dir.nativeNextAt || 0) };
}

/**
 * f-180 回退数据源：DSH 的 durable 存储在 `<DSH_HOME>/storages/schedule.json` 的
 * `tables.tasks[scheduleId]` 里（2026-11-06 实测：`record.kind/everySeconds/scheduledAt`
 * 与 `lastDelivery.scheduledAt/deliveredAt` 都在那里），而 `catalog()` 返回的行**不带**这些字段
 * （实测 d-8：catalog 有这一行、nativeDeliveredAt 永远是 0）。
 * 纯函数：单测直接喂真实 store 的片段，不碰文件。
 */
function deliveryFromStore(storeJson, scheduleId) {
  const sid = textOf(scheduleId);
  if (!sid || !storeJson || typeof storeJson !== 'object') return { deliveredAt: 0, nextAt: 0 };
  const tasks = storeJson.tables && typeof storeJson.tables === 'object' ? storeJson.tables.tasks : null;
  const entry = tasks && typeof tasks === 'object' ? tasks[sid] : null;
  if (!entry || typeof entry !== 'object') return { deliveredAt: 0, nextAt: 0 };
  const last = entry.lastDelivery && typeof entry.lastDelivery === 'object' ? entry.lastDelivery : {};
  const rec = entry.record && typeof entry.record === 'object' ? entry.record : {};
  return {
    deliveredAt: epochOf(last.scheduledAt) || epochOf(last.deliveredAt),
    nextAt: epochOf(rec.scheduledAt) || epochOf(entry.nextRunAt),
  };
}

/** 只读一次 durable 存储；读不到就返回 null（调用方跳过，不影响对账主流程）。 */
function readScheduleStore() {
  try {
    return JSON.parse(fs.readFileSync(path.join(homeDir(), 'storages', 'schedule.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 历史遗留的机机自动化任务清理（f-225）。
 *
 * 背景：2026-11-06 实测宿主的「自动化任务」页有 81 条，只有 1 条 active —— 其余 80 条是
 * 早期「一条焦点建一个 after 任务」留下的尸体（标题 `焦点 f-129：…` 之类），从不清理。
 * 人不该在一屏尸体里找活的定时任务，所以由插件自己定期扫掉「自己命名的、已 inactive 的」。
 *
 * 只认四种插件命名 + 只删 inactive + 单轮限量，删不掉就下一轮再来：
 *   - `焦点 f-N：…`（早期逐条焦点任务）
 *   - `方向 d-N：…`（每轮方向派活的临时任务；漏掉这一种，方向每跑一轮就多一条尸体）
 *   - `大方向发现：…`（发现轮任务）
 *   - `焦点台·…`（更早的临时任务）
 * 人自己建的任务（任何别的标题）永远不碰。
 */
const STALE_TASK_PREFIX = /^(焦点 f-\d+|方向 d-\d+|大方向发现|焦点台·)/;

/** 纯函数：从 durable 存储里挑出该删的任务（便于单测，不碰 IO）。 */
function selectStaleItemTasks(store, now, opts = {}) {
  const tasks = store && store.tables && store.tables.tasks;
  if (!tasks || typeof tasks !== "object") return [];
  const maxAgeMs = Number(opts.maxAgeMs || 6 * 60 * 60 * 1000);
  const limit = Math.max(1, Number(opts.limit || 20));
  const out = [];
  for (const [id, entry] of Object.entries(tasks)) {
    if (!entry || typeof entry !== "object") continue;
    if (textOf(entry.status) !== "inactive") continue;
    const rec = entry.record && typeof entry.record === "object" ? entry.record : {};
    const title = textOf(rec.title || entry.title);
    if (!STALE_TASK_PREFIX.test(title)) continue;
    const last = entry.lastDelivery && typeof entry.lastDelivery === "object" ? entry.lastDelivery : {};
    const at = epochOf(last.scheduledAt) || epochOf(rec.scheduledAt) || 0;
    // 刚被停掉的任务可能还要留一会儿给人看结果；只清「停了 6 小时以上/没有时间戳」的
    if (at && now - at < maxAgeMs) continue;
    out.push({ id, title, sessionId: textOf(entry.sessionId || rec.sessionId), at });
    if (out.length >= limit) break;
  }
  return out;
}

/** 真删：拿 durable 存储选出候选，逐条 delete，最多 20 条/轮。 */
async function sweepStaleNativeTasks(svc, board, now) {
  if (!svc || (typeof svc.edit !== "function" && typeof svc.delete !== "function")) {
    return { removed: 0, reason: "no-schedule-service" };
  }
  const store = readScheduleStore();
  const stale = selectStaleItemTasks(store, now, { limit: 20 });
  if (!stale.length) return { removed: 0 };
  const removed = [];
  for (const row of stale) {
    try {
      await scheduleDeleteCompat(svc, { sessionId: row.sessionId, id: row.id });
      removed.push(row.id);
    } catch {
      /* 单条删不掉不影响别的 */
    }
  }
  if (removed.length) {
    logAction(board, "scheduler", "native-stale-swept", {
      removed: removed.length,
      sample: removed.slice(0, 3),
    });
  }
  return { removed: removed.length, total: stale.length };
}

/**
 * f-233：对账的留痕条目（成功也要留一条，否则「跑过没有」只能靠 nativeCheckAt 猜）。
 * 纯函数：单测直接喂 result / error，不碰盘。
 */
function reconcileLogEntry(result, startedAt, now, error) {
  const ms = Math.max(0, Number(now || 0) - Number(startedAt || 0));
  if (error) {
    return { type: 'direction-native-reconcile-failed', payload: { reason: errorText(error, 160), ms } };
  }
  return {
    type: 'direction-native-reconciled',
    payload: {
      ok: Boolean(result && result.ok),
      reason: textOf(result && result.reason).slice(0, 120),
      gone: result && Array.isArray(result.gone) ? result.gone.length : 0,
      drift: result && Array.isArray(result.drift) ? result.drift.length : 0,
      // f-490：prompt 刷新那一支也要能看见 —— 否则「刷新停在 06:11」只能靠翻历史动作发现。
      promptStale: Number((result && result.prompt && result.prompt.stale) || 0),
      promptSkipped: result && result.prompt && Array.isArray(result.prompt.skipped)
        ? result.prompt.skipped.slice(0, 4).map((row) => `${row.id}:${row.why}`)
        : [],
      catalog: Number((result && result.prompt && result.prompt.catalog) || 0),
      catalogIds: result && result.prompt && Array.isArray(result.prompt.catalogIds) ? result.prompt.catalogIds : [],
      ms,
    },
  };
}

/**
 * 同一个错误 10 分钟内只记一条：对账每 10 分钟一次，失败原因不变时不该把日志刷满。
 * 纯函数，便于单测。
 */
const RECONCILE_FAIL_DEDUPE_MS = 10 * 60 * 1000;
function shouldLogReconcileFailure(board, reason, now, windowMs = RECONCILE_FAIL_DEDUPE_MS) {
  const rows = ((board && board.actions) || []).filter((e) => e && e.type === 'direction-native-reconcile-failed');
  const last = rows[rows.length - 1];
  if (!last) return true;
  if (textOf(last.reason) !== textOf(reason)) return true;
  return Number(now || 0) - Number(last.at || 0) >= windowMs;
}

async function reconcileNativeSchedules() {
  const svc = scheduleService();
  if (!svc || typeof svc.catalog !== 'function') return { ok: false, reason: 'no-schedule-service' };
  const rows = await svc.catalog();
  const alive = new Set((Array.isArray(rows) ? rows : []).map((row) => textOf(row && row.id)).filter(Boolean));
  const board = loadBoard();
  const now = Date.now();
  const dirs = normalizeDirections(board.directions);
  const gone = [];
  for (const dir of dirs) {
    if (!dir.nativeScheduleId) continue;
    if (alive.has(dir.nativeScheduleId)) continue;
    gone.push(dir.id);
    dir.nativeScheduleId = '';
    dir.lastResult = '原生任务已不在（多半是人在面板里删了），回退到焦点台自己的调度';
  }
  if (gone.length) {
    board.directions = dirs;
    saveBoard(board);
    logAction(board, 'scheduler', 'native-schedule-gone', { directions: gone });
    // f-337：logAction 在 saveBoard 之后 —— 不补这一句，动作只活在内存里，下一轮读盘就没了。
    saveBoard(board);
  }

  // f-180：把「原生任务投递了没有」写回方向 —— 否则靠原生任务驱动的方向（d-8）看板上
  // 永远显示「没跑过」，机器分不清「没投递」和「投递了但没干活」。
  const delivered = [];
  for (const dir of dirs) {
    if (!dir.nativeScheduleId || !alive.has(dir.nativeScheduleId)) continue;
    const row = (Array.isArray(rows) ? rows : []).find((entry) => textOf(entry && entry.id) === dir.nativeScheduleId);
    if (!row) continue;
    const move = applyNativeDelivery(dir, row);
    if (!move.changed) continue;
    delivered.push({ id: dir.id, at: move.deliveredAt, next: move.nextAt });
  }
  if (delivered.length) {
    board.directions = dirs;
    saveBoard(board);
    for (const one of delivered) {
      logAction(board, 'scheduler', 'direction-native-delivered', {
        directionId: one.id,
        at: one.at,
        nextAt: one.next,
      });
    }
    saveBoard(board);
  }
  // f-180 回退：catalog 行不带投递字段（2026-11-06 实测 d-8）→ 读 durable 存储补上。
  // 只在「有方向还缺投递记录」时才碰这个文件，别每 10 分钟白读一次。
  if (dirs.some((dir) => dir.nativeScheduleId && alive.has(dir.nativeScheduleId) && !Number(dir.nativeDeliveredAt || 0))) {
    const store = readScheduleStore();
    const fromStore = [];
    if (store) {
      for (const dir of dirs) {
        if (!dir.nativeScheduleId || !alive.has(dir.nativeScheduleId)) continue;
        if (Number(dir.nativeDeliveredAt || 0) > 0) continue;
        const snap = deliveryFromStore(store, dir.nativeScheduleId);
        if (!snap.deliveredAt) continue;
        const move = applyNativeDelivery(dir, { deliveredAt: snap.deliveredAt, nextAt: snap.nextAt });
        if (!move.changed) continue;
        fromStore.push({ id: dir.id, at: move.deliveredAt, next: move.nextAt });
      }
    }
    if (fromStore.length) {
      board.directions = dirs;
      saveBoard(board);
      for (const one of fromStore) {
        logAction(board, 'scheduler', 'direction-native-delivered', {
          directionId: one.id,
          at: one.at,
          nextAt: one.next,
          source: 'store',
        });
      }
      saveBoard(board);
    }
  }
  // f-277：prompt 也会过期（信条/步骤/方向原话变了），对账时顺带刷 —— 一次只刷一条，
  // 别在同一轮里打爆 schedule 服务（与节奏重排同一个节奏）。刷成功才记 nativePromptChars。
  // f-490：被跳过的三种原因各记一笔 —— 2026-11-07 实测「对账跑了 118 次、刷新停在 06:11」，
  // 而 payload 里只有 gone/drift/ms，分不清是「id 对不上」还是「needsRefresh 判成 false」。
  const promptStale = [];
  const promptSkipped = [];
  for (const dir of dirs) {
    if (dir.status !== 'active' || !dir.enabled) continue;
    if (!dir.nativeScheduleId) {
      promptSkipped.push({ id: dir.id, why: 'no-native-id' });
      continue;
    }
    if (!alive.has(dir.nativeScheduleId)) {
      promptSkipped.push({ id: dir.id, why: 'not-in-catalog' });
      continue;
    }
    const row = (Array.isArray(rows) ? rows : []).find((entry) => textOf(entry && entry.id) === dir.nativeScheduleId);
    if (!row) {
      promptSkipped.push({ id: dir.id, why: 'row-missing' });
      continue;
    }
    const want = composeDirectionPrompt(dir, now, { compact: true });
    if (nativePromptNeedsRefresh(dir, row, want)) promptStale.push({ dir, want });
  }
  if (promptStale.length) {
    const target = promptStale[0];
    let result = null;
    try {
      result = await refreshNativePrompt(svc, target.dir, target.want);
    } catch (error) {
      result = { ok: false, reason: errorText(error, 160) };
    }
    const after = loadBoard();
    const fresh = normalizeDirections(after.directions);
    const one = fresh.find((entry) => entry.id === target.dir.id);
    if (one && result && result.ok && result.refreshed) {
      one.nativePromptChars = result.chars;
      one.updatedAt = Date.now();
      after.directions = fresh;
    }
    logAction(after, 'scheduler', 'direction-native-prompt-refresh', {
      directionId: target.dir.id,
      ok: Boolean(result && result.ok),
      from: result && result.from,
      chars: result && result.chars,
      via: result && result.via,
      skipped: textOf(result && result.skipped).slice(0, 40),
      reason: textOf(result && result.reason).slice(0, 160),
      pending: Math.max(0, promptStale.length - 1),
    });
    saveBoard(after);
  }
  // 节奏对账：一次只重排一条，别在同一轮里打爆 schedule 服务；剩下的下一轮继续。
  const drift = nativeCadenceDrift(dirs, alive);
  if (drift.length) {
    const target = drift[0];
    let result = null;
    try {
      result = await ensureNativeDirection(target.id);
    } catch (error) {
      result = { ok: false, reason: errorText(error, 200) };
    }
    const after = loadBoard();
    logAction(after, 'scheduler', 'direction-native-reschedule', {
      directionId: target.id,
      reason: '原生任务节奏与方向时间表不一致',
      from: target.from,
      want: target.want,
      ok: Boolean(result && result.ok),
      detail: textOf(result && (result.skipped || result.reason)).slice(0, 120),
      pending: Math.max(0, drift.length - 1),
    });
    saveBoard(after);
  }
  return {
    ok: true,
    gone,
    drift,
    // f-490：把「为什么没刷」带出去（payload 里就这几行，读一次就能判因）。
    prompt: {
      stale: promptStale.length,
      skipped: promptSkipped,
      catalog: alive.size,
      catalogIds: [...alive].slice(0, 5),
    },
  };
}

/**
 * 方向停用 / 删除时，把宿主那边对应的「自动化任务」也撤掉 —— 否则人关了方向，
 * 原生任务仍会按点把它叫起来（比不跑更糟：人会以为已经关掉了）。
 */
async function dropNativeDirection(dir) {
  const svc = scheduleService();
  if (!svc || !dir || !textOf(dir.nativeScheduleId)) return { ok: false, reason: 'nothing-to-drop' };
  const request = { sessionId: textOf(dir.hostSessionId), id: dir.nativeScheduleId };
  if (!request.sessionId) return { ok: false, reason: 'no-session' };
  try {
    await scheduleDeleteCompat(svc, request);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: String((error && (error.code || error.message)) || error).slice(0, 120) };
  }
}

/**
 * 按标题前缀清扫一条方向名下的所有原生任务。
 *
 * 为什么不用 nativeScheduleId：那个指向可能已经丢了（先清字段再异步删、历史数据、人手动改过），
 * 只认它就会留下一条「无主的定时任务」，继续按点唤醒一个已经停用/删除的方向。
 * 标题是我们自己写的（`方向 d-7：…`），它比字段更耐丢。
 */
async function dropNativeSchedulesOfDirection(dir) {
  const directionId = textOf(dir && dir.id);
  if (!directionId) return { ok: false, reason: 'no-direction-id' };
  const svc = scheduleService();
  if (!svc || typeof svc.catalog !== 'function') {
    return { ok: false, reason: 'no-schedule-service' };
  }
  const prefix = `方向 ${directionId}：`;
  let rows = [];
  try {
    rows = await svc.catalog();
  } catch (error) {
    return { ok: false, reason: String((error && (error.code || error.message)) || error).slice(0, 120) };
  }
  const hits = (Array.isArray(rows) ? rows : []).filter((row) => row && textOf(row.title).startsWith(prefix));
  let deleted = 0;
  for (const row of hits) {
    try {
      await scheduleDeleteCompat(svc, { sessionId: textOf(row.sessionId), id: textOf(row.id) });
      deleted += 1;
    } catch {
      /* 下一条 */
    }
  }
  return { ok: true, deleted, found: hits.length };
}

/**
 * 机机会话也要在「对话」里看得见（2026-11-06 望月：后台运作缺乏监控，最想看到对话里的动态）。
 *
 * 做法：机器每条会话第一次开跑前，把它**重命名**成一眼能认出来的名字
 * （`🤖 机机 · d-9 焦点台灵魂与大纲自治`）。之后机器每一轮的提示词都发进这条会话，
 * 望月在会话列表里点开就能看到它这一轮干了什么 —— 和人的对话长得一样，只是标题带前缀。
 *
 * 只命名一次（sched.sessionLabels 记着），避免每轮改名把列表刷成噪音；
 * 想改名字就改这里的前缀规则，旧条目重新命名需要清掉 sessionLabels 里对应键。
 */
function machineSessionTitle(board, job) {
  const dirs = normalizeDirections(board && board.directions);
  const dir = dirs.find((entry) => entry.id === textOf(job && job.directionId));
  if (dir) return `🤖 机机 · ${dir.id} ${textOf(dir.title)}`.slice(0, 80);
  const item = (board && board.items ? board.items : []).find((entry) => entry.id === textOf(job && job.itemId));
  if (item) return `🤖 机机 · ${item.id} ${textOf(item.title)}`.slice(0, 80);
  return '';
}

async function labelMachineSession(controller, sessionId, title) {
  if (!controller || typeof controller.rename !== 'function') {
    logAction(loadBoard(), 'machine', 'machine-session-label-skipped', {
      reason: controller ? 'no-rename' : 'no-controller',
      keys: controller ? Object.keys(controller).slice(0, 12).join(',') : '',
      sessionId,
    });
    return false;
  }
  if (!textOf(sessionId) || !textOf(title)) return false;
  // 人开的对话不改名：这条会话要先是「插件 create 出来的」才轮得到焦点台命名。
  if (!isMachineSession(sessionId)) {
    logAction(loadBoard(), 'machine', 'machine-session-label-skipped', {
      reason: 'human-session',
      sessionId,
      title,
    });
    return false;
  }
  const board = loadBoard();
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const labels = sched.sessionLabels && typeof sched.sessionLabels === 'object' ? sched.sessionLabels : {};
  if (textOf(labels[sessionId]) === title) return false;
  try {
    await controller.rename({ sessionId, title });
  } catch (error) {
    // 失败要留痕：静默吞掉会让人以为「名字没生效」是玄学（rename 要求会话能被 resume）。
    logAction(loadBoard(), 'machine', 'machine-session-label-failed', {
      sessionId,
      title,
      error: String((error && (error.message || error.code)) || error).slice(0, 160),
    });
    return false;
  }
  labels[sessionId] = title;
  board.sched = { ...sched, sessionLabels: labels };
  saveBoard(board);
  logAction(loadBoard(), 'machine', 'machine-session-labeled', { sessionId, title });
  return true;
}

/**
 * 把「不是插件建的」会话从命名表里摘掉，并尽力把标题退回人自己的话。
 * 可以显式调用（`POST /focus-board/sched {"releaseHumanSessions":true}`），
 * 自测与运维都走这个入口，不依赖 tick 有没有跑到。
 */
async function releaseHumanSessions(controller) {
  const board = loadBoard();
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const labels = { ...(sched.sessionLabels && typeof sched.sessionLabels === 'object' ? sched.sessionLabels : {}) };
  const machine = sched.machineSessions && typeof sched.machineSessions === 'object' ? sched.machineSessions : {};
  const byItem = new Map(
    (board.items || [])
      .filter((item) => textOf(item.sessionId) && labels[textOf(item.sessionId)])
      .map((item) => [textOf(item.sessionId), item]),
  );
  const restored = [];
  const failed = [];
  const releasedIds = [];
  for (const sid of Object.keys(labels)) {
    if (machine[sid]) continue;
    releasedIds.push(sid);
    const item = byItem.get(sid);
    const title = textOf(item && (item.intent || item.title)).slice(0, 80);
    if (controller && typeof controller.rename === 'function' && title) {
      try {
        await controller.rename({ sessionId: sid, title });
        restored.push({ sessionId: sid, title });
      } catch (error) {
        failed.push({ sessionId: sid, error: String((error && (error.message || error.code)) || error).slice(0, 120) });
      }
    }
    delete labels[sid];
  }
  // 墓碑只能记「被摘掉的」，不能记「还在表里的」—— 反过来会把机器会话也钉死（2026-11-06 踩到）。
  const tombstones = [...new Set([...(Array.isArray(sched.labelTombstones) ? sched.labelTombstones : []), ...releasedIds])];
  board.sched = { ...sched, sessionLabels: labels, labelTombstones: tombstones, humanSessionsRestored: true };
  saveBoard(board);
  if (restored.length) {
    logAction(loadBoard(), 'machine', 'human-session-title-restored', {
      count: restored.length,
      sample: restored.slice(0, 3),
    });
  }
  if (failed.length) logAction(loadBoard(), 'machine', 'human-session-title-restore-failed', { count: failed.length });
  return { released: restored.length + failed.length, restored: restored.length, failed: failed.length };
}

/**
 * 给「机器自己建的」会话补回标题（只认 sched.machineSessions）。
 * 人的对话永远不会进这个集合，所以这条路径不可能改到人的名字。
 */
async function relabelMachineSessions(controller) {
  const board = loadBoard();
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const machine = sched.machineSessions && typeof sched.machineSessions === 'object' ? sched.machineSessions : {};
  const dirs = new Map(normalizeDirections(board.directions).map((dir) => [dir.id, dir]));
  // 机器会话不该被当成墓碑（墓碑只记人的对话）
  const tombstones = (Array.isArray(sched.labelTombstones) ? sched.labelTombstones : []).filter((sid) => !machine[sid]);
  board.sched = { ...sched, labelTombstones: tombstones };
  saveBoard(board);
  const labels = {};
  const skipped = [];
  for (const [sid, meta] of Object.entries(machine)) {
    const dir = dirs.get(textOf(meta.directionId));
    const title = dir
      ? `🤖 机机 · ${dir.id} ${textOf(dir.title)}`.slice(0, 80)
      : textOf(meta.title).slice(0, 80);
    if (!title) {
      skipped.push(sid);
      continue;
    }
    if (controller && typeof controller.rename === 'function') {
      try {
        await controller.rename({ sessionId: sid, title });
        labels[sid] = title;
      } catch {
        skipped.push(sid);
      }
    }
  }
  const fresh = loadBoard();
  fresh.sched = {
    ...(fresh.sched && typeof fresh.sched === 'object' ? fresh.sched : {}),
    sessionLabels: { ...((fresh.sched && fresh.sched.sessionLabels) || {}), ...labels },
  };
  saveBoard(fresh);
  logAction(loadBoard(), 'machine', 'machine-sessions-relabeled', {
    labeled: Object.keys(labels).length,
    skipped: skipped.length,
  });
  return { labeled: Object.keys(labels).length, skipped: skipped.length };
}

async function hostDispatch() {
  if (!pluginCtx || hostBusy) return { ok: false, reason: 'busy' };
  const controller = pluginCtx.get('sessionController');
  if (!controller || typeof controller.prompt !== 'function' || typeof controller.create !== 'function') {
    return { ok: false, reason: '宿主没有 sessionController' };
  }
  hostBusy = true;
  try {
    const board = loadBoard();
    const cfg = schedCfg(board);
    // 先跑大方向那一轮（它负责派活），再跑机机（它负责把派出来的活推下去）。
    // rejudge 也归宿主：以前只有客户端执行器认它，浏览器不在线时它会一直躺在队列里（f-6 的 j-126 就是这样）。
    // f-503：超级焦点的 job 抢在所有人前面 —— 大方向轮、其它机机活都得给它让路。
    // 以前这里按 kind 取（direction → auto → rejudge），于是一条 rank=0 的超焦 job
    // 会被排在后面的大方向 job 直接跳过；现在先认超焦，再走原来的顺序。
    // f-537：取「生效中的」超焦（normalize + 落盘），别读 raw —— 条目收尾后 raw 会停在它身上。
    const superState = effectiveSuperFocus(board, Date.now());
    const superFocusId = textOf(superState && superState.id);
    const superJob = superFocusId
      ? cfg.jobs.find(
          (entry) =>
            textOf(entry.itemId) === superFocusId &&
            (entry.kind === 'auto' || entry.kind === 'rejudge' || entry.kind === 'send') &&
            (!entry.executor || entry.executor === 'host'),
        )
      : null;
    const job =
      superJob ||
      cfg.jobs.find((entry) => entry.kind === 'direction' && entry.executor === 'host') ||
      cfg.jobs.find((entry) => entry.kind === 'auto' && (!entry.executor || entry.executor === 'host')) ||
      cfg.jobs.find((entry) => entry.kind === 'rejudge' && (!entry.executor || entry.executor === 'host')) ||
      cfg.jobs.find((entry) => entry.kind === 'discover' && entry.executor === 'host');
    if (!job) return { ok: true, ran: false };
    if (job.kind === 'rejudge') {
      const item = board.items.find((entry) => entry.id === job.itemId);
      if (!item) {
        schedReport(job.id, 'dropped', '账本里没有这条了');
        return { ok: true, ran: false };
      }
      const sessionId = textOf(item.sessionId) || textOf(item.fromSessionId);
      await labelMachineSession(controller, sessionId, machineSessionTitle(loadBoard(), job));
      if (!sessionId) {
        schedReport(job.id, 'skipped', '没有会话归属');
        return { ok: true, ran: false };
      }
      // followUp：上一次重判它回了话，但账本一个字没动 —— 这次只追问「落账」。
      const text = job.followUp
        ? `【重新判断】${item.id}「${item.title}」：你上一次已经回过一次判断，但账本上这一条没有任何变化（updatedAt 没动）。请二选一，别只在聊天里说：\n  ① 用 focus update 改 next/plan/note（或 focus close 收尾）；\n  ② 明确回一句「无需改动」并说明理由。\n现在账本上的下一步：${String(item.next || '（空）').slice(0, 400)}`
        : safeRejudgePrompt(item, board);
      const viaSchedule = await fireViaSchedule(
        sessionId,
        `焦点 ${item.id}：重新判断`,
        text,
        5,
      );
      if (viaSchedule.ok) {
        schedReport(job.id, 'scheduled', `schedule:${viaSchedule.id}`);
        logAction(loadBoard(), 'scheduler', 'host-rejudge-scheduled', { itemId: item.id, sessionId, scheduleId: viaSchedule.id });
        return { ok: true, ran: true, itemId: item.id, sessionId, viaSchedule: viaSchedule.id };
      }
      try {
        const accepted = await controller.prompt(
          { requestId: `fb-${job.id}-${Date.now()}`, sessionId, mode: 'queue', content: [{ type: 'text', text }] },
          new AbortController().signal,
        );
        if (!accepted || accepted.accepted !== true) throw new Error('会话没有接收');
        schedReport(job.id, 'done', `host-rejudge:${sessionId}`);
        logAction(loadBoard(), 'scheduler', 'host-rejudge', { itemId: item.id, sessionId });
        return { ok: true, ran: true, itemId: item.id, sessionId };
      } catch (error) {
        schedReport(job.id, 'failed', `宿主重判推不动：${String((error && error.message) || error)}`);
        return { ok: false, reason: 'rejudge-prompt-failed' };
      }
    }
    if (job.kind === 'auto') {
      const item = board.items.find((entry) => entry.id === job.itemId);
      if (!item) {
        schedReport(job.id, 'dropped', '账本里没有这条了');
        return { ok: true, ran: false };
      }

      // 派发子代理（fanout）：**只认条目上明写的 fanout 列表**，不猜。
      // 机器（或人）在条目里写 `fanout: [{kind, task}, …]` 就等于把这条活拆成了几路；
      // 这里派出去之后本轮直接结束，父会话不再重复干一遍。
      if (Array.isArray(item.fanout) && item.fanout.length) {
        const fanout = await dispatchItemFanout(board, item);
        if (fanout.okCount) {
          schedReport(job.id, 'fanout', `派出 ${fanout.okCount} 个子代理`);
          return { ok: true, ran: true, fanout: fanout.dispatched };
        }
        schedReport(job.id, 'skipped', `子代理没派出去：${(fanout.dispatched[0] && fanout.dispatched[0].reason) || fanout.reason || 'unknown'}`);
        return { ok: true, ran: false, fanout: fanout.dispatched };
      }

      const sessionId0 = textOf(item.sessionId);
      // 条目自己钉着的会话也可能挂着旧预设（上一轮从坏会话派过活）：先判一下，
      // 坏了就当没有会话归属，重新落到大方向当前健康的宿主会话上（f-129/f-130 的根因）。
      const staleSession = Boolean(sessionId0) && isBadSandboxMode(sessionSandboxMode(sessionId0));
      let sessionId = staleSession ? '' : sessionId0;
      await labelMachineSession(controller, sessionId, machineSessionTitle(loadBoard(), job));
      if (!sessionId) {
        // 没有会话归属：优先落到「这条大方向自己的会话」——那是机器车道，不是人的对话。
        const dirs0 = normalizeDirections(board.directions);
        const dir0 = dirs0.find((entry) => entry.id === textOf(item.directionId));
        if (!dir0) {
          schedReport(job.id, 'skipped', staleSession ? '会话沙箱是 workspace-write，且没有归属的大方向可换' : '没有会话归属，也没有归属的大方向');
          return { ok: true, ran: false };
        }
        try {
          sessionId = await ensureDirectionSession(controller, board, dir0);
        } catch (error) {
          schedReport(job.id, 'failed', `建会话失败：${String((error && error.message) || error)}`);
          return { ok: false, reason: 'create-failed' };
        }
        if (staleSession) {
          logAction(board, 'machine', 'item-session-rehome', { itemId: item.id, from: sessionId0, to: sessionId });
        }
        item.sessionId = sessionId;
        item.updatedAt = Date.now();
        saveBoard(board);
      }
      // 发车前再读一次盘：这一 tick 里人可能刚好把条目收尾/删了。
      // 只靠 tick 开头那次清扫不够（那是上一拍的快照），否则就会出现
      // 「条目已经 close，隔一会儿又收到它的『继续推进』」——l-299 记的就是这个现象。
      const freshItem = findItem(loadBoard(), job.itemId);
      if (!freshItem || !isOpen(freshItem)) {
        schedReport(job.id, 'dropped', '发车前发现条目已收尾或不存在');
        return { ok: true, ran: false };
      }
      // f-335：排队期间条目被改过（updatedAt 变大）也不发 —— 过期货到货即作废，别等人来跳。
      if (autoRoundStale(job, freshItem)) {
        schedReport(job.id, 'dropped', '排队期间条目被改过（updatedAt 变大）');
        return { ok: true, ran: false };
      }
      const text = resumePromptOf(freshItem);
      // f-503：超级焦点不跟人的会话排队 —— 直接投到专用会话（第一次用时创建）。
      // 先判它，再决定要不要走「会话健康检查换会话」，否则刚换到的专用会话会被换回去。
      // f-537：用本函数开头算好的「生效中的」超焦（同一个出口），别再读一次 raw。
      const superId = superFocusId;
      const isSuperTarget = Boolean(superId) && freshItem.id === superId;
      if (isSuperTarget) {
        try {
          const superSid = await ensureSuperSession(controller, loadBoard(), freshItem);
          if (superSid && superSid !== sessionId) {
            logAction(loadBoard(), 'scheduler', 'super-session-routed', {
              itemId: freshItem.id,
              from: sessionId,
              to: superSid,
            });
            sessionId = superSid;
          }
        } catch (error) {
          logAction(loadBoard(), 'scheduler', 'super-session-fallback', {
            itemId: freshItem.id,
            reason: String((error && (error.message || error.code)) || error).slice(0, 160),
          });
        }
      }
      // f-130：投递只认 sessionId，不认它还能不能产出回答。派之前先判一次会话健康：
      // 真死会话（6 小时没回答 + 文件也不长）才换到这条大方向自己的活会话，其余照发。
      if (sessionId && !isSuperTarget) {
        const plan = await autoTargetSession(controller, board, item, sessionId);
        if (plan.skipped) {
          schedReport(job.id, 'skipped', plan.skipped);
          return { ok: true, ran: false };
        }
        sessionId = plan.sessionId;
      }
      // 先用宿主自带的「自动化任务」投递（durable、重启不丢、面板可见）。
      const viaSchedule = await fireViaSchedule(
        sessionId,
        `焦点 ${item.id}：${String(item.title || '').slice(0, 50)}`,
        text,
        5,
      );
      if (viaSchedule.ok) {
        schedReport(job.id, 'scheduled', `schedule:${viaSchedule.id}`);
        logAction(loadBoard(), 'scheduler', 'host-auto-scheduled', {
          itemId: item.id,
          sessionId,
          scheduleId: viaSchedule.id,
          scheduledAt: viaSchedule.scheduledAt,
        });
        return { ok: true, ran: true, itemId: item.id, sessionId, viaSchedule: viaSchedule.id };
      }
      logAction(loadBoard(), 'scheduler', 'host-auto-fallback-prompt', { itemId: item.id, reason: viaSchedule.reason });
      try {
        const signal = new AbortController().signal;
        const result = await controller.prompt(
          {
            requestId: `fb-${job.id}-${Date.now()}`,
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text }],
          },
          signal,
        );
        if (!result || result.accepted !== true) throw new Error('会话没有接收');
        schedReport(job.id, 'done', `host-auto:${sessionId}`);
        logAction(loadBoard(), 'scheduler', 'host-auto', { itemId: item.id, sessionId });
        return { ok: true, ran: true, itemId: item.id, sessionId };
      } catch (error) {
        schedReport(job.id, 'failed', `宿主推不动：${String((error && error.message) || error)}`);
        return { ok: false, reason: 'auto-prompt-failed' };
      }
    }
    if (job.kind === 'discover') {
      const discoverSessionId = textOf(job.sessionId);
      if (!discoverSessionId) {
        schedReport(job.id, 'skipped', '没有会话归属');
        return { ok: true, ran: false };
      }
      const discoverText = textOf(job.prompt);
      if (!discoverText) {
        schedReport(job.id, 'skipped', '没有归纳素材');
        return { ok: true, ran: false };
      }
      const viaDiscover = await fireViaSchedule(discoverSessionId, '大方向发现：归纳最近的提示词', discoverText, 5);
      if (viaDiscover.ok) {
        schedReport(job.id, 'scheduled', `schedule:${viaDiscover.id}`);
        logAction(loadBoard(), 'scheduler', 'discover-scheduled', { sessionId: discoverSessionId, scheduleId: viaDiscover.id });
        return { ok: true, ran: true, sessionId: discoverSessionId, viaSchedule: viaDiscover.id };
      }
      try {
        const result = await controller.prompt(
          {
            requestId: `fb-${job.id}-${Date.now()}`,
            sessionId: discoverSessionId,
            mode: 'queue',
            content: [{ type: 'text', text: discoverText }],
          },
          new AbortController().signal,
        );
        if (!result || result.accepted !== true) throw new Error('会话没有接收');
        schedReport(job.id, 'done', `discover:${discoverSessionId}`);
        logAction(loadBoard(), 'scheduler', 'discover', { sessionId: discoverSessionId });
        return { ok: true, ran: true, sessionId: discoverSessionId };
      } catch (error) {
        schedReport(job.id, 'failed', `发现轮推不动：${String((error && error.message) || error)}`);
        return { ok: false, reason: 'discover-prompt-failed' };
      }
    }
    const dirs = normalizeDirections(board.directions);
    const dir = dirs.find((entry) => entry.id === job.directionId);
    if (!dir) {
      schedReport(job.id, 'dropped', '这条大方向已经不在了');
      return { ok: true, ran: false };
    }
    let sessionId = '';
    try {
      sessionId = await ensureDirectionSession(controller, board, dir);
    } catch (error) {
      schedReport(job.id, 'failed', `建会话失败：${String((error && error.message) || error)}`);
      return { ok: false, reason: 'create-failed' };
    }
    const text = directionPromptFor(job, dir, Date.now()).text;
    await labelMachineSession(controller, sessionId, `🤖 机机 · ${dir.id} ${textOf(dir.title)}`.slice(0, 80));
    // 与 auto / rejudge 同一条路：投递优先走宿主自带「自动化任务」（durable、重启不丢、面板可见）。
    const viaSchedule = await fireViaSchedule(sessionId, `方向 ${dir.id}：${String(dir.title || '').slice(0, 50)}`, text, 5);
    if (viaSchedule.ok) {
      schedReport(job.id, 'scheduled', `schedule:${viaSchedule.id}`);
      logAction(loadBoard(), 'scheduler', 'host-direction-scheduled', {
        directionId: dir.id,
        sessionId,
        scheduleId: viaSchedule.id,
      });
      return { ok: true, ran: true, directionId: dir.id, sessionId, viaSchedule: viaSchedule.id };
    }
    logAction(loadBoard(), 'scheduler', 'host-direction-fallback', { directionId: dir.id, reason: viaSchedule.reason });
    try {
      // prompt 的第二个参数是必填的 AbortSignal：宿主这一发不设超时，给个不会中断的信号。
      const signal = new AbortController().signal;
      const result = await controller.prompt(
        {
          requestId: `fb-${job.id}-${Date.now()}`,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        },
        signal,
      );
      if (!result || result.accepted !== true) throw new Error('会话没有接收');
      // 自愈：万一这一跳的 tick 抢在 create 之后把旧 board 写回去，这里补一次 hostSessionId。
      const settled = loadBoard();
      const settledDirs = normalizeDirections(settled.directions);
      const settledDir = settledDirs.find((entry) => entry.id === dir.id);
      if (settledDir && !settledDir.hostSessionId) {
        settledDir.hostSessionId = sessionId;
        settled.directions = settledDirs;
        saveBoard(settled);
      }
      schedReport(job.id, 'done', `host:${sessionId}`);
      logAction(loadBoard(), 'scheduler', 'host-prompt', { directionId: dir.id, sessionId });
      return { ok: true, ran: true, directionId: dir.id, sessionId };
    } catch (error) {
      schedReport(job.id, 'failed', `宿主发不出去：${String((error && error.message) || error)}`);
      return { ok: false, reason: 'prompt-failed' };
    }
  } finally {
    hostBusy = false;
  }
}

/**
 * f-695：方向的「最近一次产出」——只在条目被创建 / 收尾 / 搁置时推进。
 * 不能拿 item.updatedAt 当产出：doctor 修悬空引用、清理也会写条目（03:57:43 的
 * orphan-link 修复把 f-333/334/485 的 updatedAt 刷成当前，方向被当成刚干完活）。
 */
function markDirectionProduced(board, directionId, now = Date.now()) {
  const id = textOf(directionId);
  if (!id) return;
  const raw = (board.directions || []).find((entry) => textOf(entry && entry.id) === id);
  if (!raw) return;
  raw.producedAt = Number(now) || Date.now();
}

function openAction(board, args, sessionId, now) {
  const title = textOf(args.title);
  if (!title) return { ok: false, text: 'open 需要 title（一句话任务名）。' };
  const duplicate = board.items.find((item) => isOpen(item) && item.title === title);
  if (duplicate) {
    return {
      ok: true,
      id: duplicate.id,
      text: `已有同名未收尾条目 ${duplicate.id}，未重复创建。用 focus update 推进它。\n${oneLine(duplicate)}`,
    };
  }
  board.seq += 1;
  const item = {
    id: `f-${board.seq}`,
    title: title.slice(0, 160),
    intent: textOf(args.intent).slice(0, 500) || title,
    status: 'open',
    sessionId: sessionId || '',
    createdAt: now,
    updatedAt: now,
    notes: [],
    next: textOf(args.next).slice(0, 400),
    artifacts: [],
    // 回滚口径（f-402）：一条能直接执行的命令/口径。高风险动作收尾必须有它，
    // 没有就明确写「不可回滚 + 为什么」—— 不许只在 conclusion 散文里提一句「可回滚」。
    rollback: textOf(args.rollback).slice(0, 300),
    plan: normalizePlan(args.plan),
    links: [],
    kind: normalizeKind(args.kind),
    options: normalizeOptions(args.options),
    // 澄清题：指意不明 / 前后矛盾 / 撞规则 / 撞代码，逐条写清冲突点。
    issues: normalizeIssues(args.issues),
    stall: normalizeStall(args.stall, args.stallNote) || null,
    verify: normalizeVerify(args.verify, args.checklist) || { mode: 'machine', checklist: [], result: null },
    decision: null,
    conclusion: '',
  };
  markStep(item, args.step);
  item.links = normalizeLinks(args.links, item.id);
  // 同一件事散在多个对话：挂在主焦点下，子条目各自保留自己的 sessionId。
  if (textOf(args.parent) && textOf(args.parent) !== '-') item.parentId = textOf(args.parent);
  if (textOf(args.grant)) item.grantCategory = textOf(args.grant).slice(0, 60);
  // 来源标志：gitee = 这条来自 Gitee/本地 git（自动盘查发现），不是对话里提出来的。
  if (textOf(args.source)) item.source = textOf(args.source).slice(0, 20);
  // 车道路径：auto = 机器自留地（大方向派出来的活），单独一页、由调度器自己推进，不占人的待办。
  if (textOf(args.lane) === 'auto') {
    item.lane = 'auto';
    // 「人提的机机活」走快节奏（3 分钟一轮）：这条是 agent 按人的要求当场建的，不是大方向扫描
    // 批量派出来的，所以给人看得见的进度。别借用 origin='human' —— 那个字段会让条目置顶进
    // 「焦点」页并每步注入，语义不同。
    item.fast = true;
    // f-757：机机条目不继承「建它那个人的会话」。实测 f-756（本会话建的 UI 巡检）一建出来就把
    // sessionId 钉在当前这条人的对话上 —— 车道的每一轮都会落进人的对话（sched-report 的
    // 「落在人的对话里」那一档就是它），既污染上下文，又和人的轮次互相等。
    // 留空 → hostDispatch 按 directionId 落到方向宿主会话（见 15555），没人建会话则现建。
    const machineSessions = (board.sched && board.sched.machineSessions) || {};
    if (item.sessionId && !machineSessions[item.sessionId]) item.sessionId = '';
  } else if (textOf(args.stall) === 'machine' && !textOf(args.lane)) {
    // f-758：写了「卡在机器」却没写 lane，就等于「机器该推」—— 这种条目以前落在人工车道，
    // 机机循环按定义只推 lane:'auto'（index.js:15247），于是它永远 open 着不动。
    // 实测 f-747（死节点清理）：04:05 建，唯一被机器碰过的一次是 04:20 的 rejudge，
    // 之后 1 小时无任何派发 —— 不是卡住，是压根不在机器车道上。
    item.lane = 'auto';
    item.fast = true;
  }
  if (textOf(args.direction)) item.directionId = textOf(args.direction).slice(0, 20);
  // 题类可以显式给（同类题跨标题时用）；不给就按标题前 12 字 + 选项 id 自动归（见 choiceClassOf）。
  if (textOf(args.choiceClass)) item.choiceClass = textOf(args.choiceClass).slice(0, 48);
  // 机机条目一建出来就按机器车道的规矩收敛（否则一个 choice 就能把整条路堵死）。
  enforceMachineLane(item);
  // f-786：机机开新条目默认挂父 —— 当前会话正在跑哪条，新条目就是它的派生项。
  // 只在「没显式给 parent」、「lane=auto」时推断；推断必留痕，能按 note 反向清理。
  if (!item.parentId && !textOf(args.parent) && item.lane === 'auto' && sessionId) {
    const inferred = inferParentFromRuns(board, sessionId, now);
    if (inferred) {
      item.parentId = inferred;
      item.notes = [{ at: now, text: `自动挂父 ${inferred}：本会话正在跑的条目（f-786 推断；不对可 focus update parent=- 清掉）` }];
    }
  }
  board.items.push(item);
  markDirectionProduced(board, item.directionId, now);
  saveBoard(board);
  if (textOf(args.grant)) {
    try {
      ensureGrantsFor([item]);
    } catch {
      /* 补登记失败不影响这次创建 */
    }
  }
  return { ok: true, id: item.id, text: `已建条目 ${item.id}：${item.title}\n${table(board, openItems(board), openItems(board).length)}` };
}

function updateAction(board, args, now) {
  const item = findItem(board, args.id);
  if (!item) return { ok: false, text: `找不到条目 ${textOf(args.id) || '（空）'}，先用 focus list 看现有 id。` };
  const prevStatus = item.status;
  const status = textOf(args.status);
  if (status) {
    if (!ALL_STATUSES.has(status) || status === 'done' || status === 'dropped') {
      return { ok: false, text: `update 只接受 open / doing / blocked / pending；收尾用 close，放弃用 drop。` };
    }
    if (status === 'pending') {
      // 与面板的「待定」按钮一致：搁置但没放弃，记下时间和原因。
      item.status = 'pending';
      item.parkedAt = now;
      item.parkReason = textOf(args.parkReason) || textOf(args.note) || '人工置为待定';
    } else {
      item.status = status;
      if (item.parkedAt) item.parkedAt = 0;
    }
  }
  const note = textOf(args.note);
  if (note) {
    item.notes = (Array.isArray(item.notes) ? item.notes : []).slice(-(MAX_NOTES - 1));
    item.notes.push({ at: now, text: note.slice(0, 800) });
  }
  const next = textOf(args.next);
  if (next) item.next = next.slice(0, 400);
  const artifact = textOf(args.artifact);
  if (artifact) addArtifact(item, artifact);
  if (Array.isArray(args.plan)) item.plan = normalizePlan(args.plan);
  if (Array.isArray(args.links)) item.links = normalizeLinks(args.links, item.id);
  // 换车道（f-101 教训：创建时漏了 lane=auto 之后没有入口能改，机机车道永远不碰它）。
  if (textOf(args.lane) === 'auto') {
    item.lane = 'auto';
    if (args.fast !== false) item.fast = true;
    enforceMachineLane(item);
  } else if (textOf(args.lane) === 'human') {
    item.lane = 'human';
    item.fast = false;
  }
  if (args.fast === true) item.fast = true;
  if (textOf(args.direction)) item.directionId = textOf(args.direction).slice(0, 20);
  // 题类可以显式给（同类题跨标题时用）；不给就按标题前 12 字 + 选项 id 自动归（见 choiceClassOf）。
  if (textOf(args.choiceClass)) item.choiceClass = textOf(args.choiceClass).slice(0, 48);
  // 回滚口径（f-402）：一条能直接执行的命令；显式传空串表示「清掉这条记录」。
  if (args.rollback !== undefined) item.rollback = textOf(args.rollback).slice(0, 300);
  if (textOf(args.kind)) item.kind = normalizeKind(args.kind);
  if (textOf(args.stall)) {
    // f-403：换 stall 文案不能把「停住的时刻」冲掉。原来 args.stall 直接整体替换 stall 对象，
    // 只要队友用 `focus update stall=machine` 补一句说明，`at` 就丢了、又被重新打成 now ——
    // 「卡了 50 小时」的条目会瞬间变成「刚卡 0.4 小时」，stalled-too-long 就永远抓不到它。
    const prevAt = item.stall && typeof item.stall === 'object' ? Number(item.stall.at || 0) : 0;
    const wasBlocked = item.status === 'blocked';
    const stall = normalizeStall(args.stall, args.stallNote);
    if (stall !== undefined) {
      item.stall = stall && typeof stall === 'object' ? stall : stall;
      if (wasBlocked && prevAt && stall && typeof stall === 'object' && !Number(stall.at || 0)) {
        item.stall = { ...stall, at: prevAt };
      }
    }
  }
  // f-333：停住的时刻单独记（`stall.at`）。不能拿 updatedAt 当代理 —— 条目停住之后
  // 任何一次 note 更新都会把它推后，于是「blockedAt < 本次启动时刻」永远不成立，
  // 重开机制对这类条目等于不存在（f-296 就是这样卡住的）。
  if (item.status === 'blocked' && item.stall && typeof item.stall === 'object') {
    if (!Number(item.stall.at || 0)) item.stall = { ...item.stall, at: now };
  } else if (item.stall && typeof item.stall === 'object' && Number(item.stall.at || 0)) {
    const { at: _drop, ...rest } = item.stall; // 复活后清掉旧的阻塞时刻，下次停住重新记
    item.stall = rest;
  }
  if (textOf(args.verify)) {
    const verify = normalizeVerify(args.verify, args.checklist);
    if (verify !== undefined) item.verify = verify;
  }
  if (Array.isArray(args.options)) {
    item.options = normalizeOptions(args.options);
    item.decision = null;
  }
  if (Array.isArray(args.issues)) item.issues = normalizeIssues(args.issues);
  if (args.parent !== undefined) {
    const parent = textOf(args.parent);
    item.parentId = parent === '-' ? '' : parent;
  }
  if (args.grant !== undefined) item.grantCategory = textOf(args.grant).slice(0, 60);
  // 客户端发过「重新判断」后回写时间戳，免得同一个变动反复触发
  if (args.lastJudgeAt !== undefined) item.lastJudgeAt = Number(args.lastJudgeAt) || Date.now();
  // 客户端把提示词发进对话时会回写 prompt：记下这一笔，作为「这条回答是插件催出来的」的时间依据。
  if (textOf(args.prompt)) item.lastPluginSendAt = Date.now();
  if (args.source !== undefined) item.source = textOf(args.source).slice(0, 20);
  markStep(item, args.step);
  touch(item);
  // 机机条目：任何一次 update 之后都按机器车道的规矩收敛（不建选择题 / 不挂等授权 / 不进待定）。
  enforceMachineLane(item);
  // f-139：把停住的机器条目重新打开时同步清 idle 代次，否则下一轮又被 auto-idle-stop 打回。
  if (
    item.lane === 'auto' &&
    (item.status === 'open' || item.status === 'doing') &&
    prevStatus !== 'open' &&
    prevStatus !== 'doing'
  ) {
    rearmMachineRun(board, item, now, { reason: 'manual-reopen' });
  }
  saveBoard(board);
  // 声明了授权项却不在台账里 → 先补一条，卡片里才有东西可改。
  if (args.grant !== undefined) {
    try {
      ensureGrantsFor([item]);
    } catch {
      /* 补登记失败不影响这次更新 */
    }
  }
  const open = openItems(board);
  return { ok: true, id: item.id, text: `已更新 ${oneLine(item)}\n${table(board, open, open.length)}` };
}

/**
 * 上游收尾 → 下游重判（2026-11-05 f-101 追问补齐）。
 * 语义：X.links 里有 { to: Y, kind: 'blocks' } 表示「X 阻塞 Y」。X 收尾/搁置后 Y 的
 * 前置没了，Y 必须重新判断一次（原来只画在拓扑图上，调度器从不看 links）。
 * 只排 rejudge job、不直接改 Y 的状态：怎么变由 Y 那一轮自己判。
 */
function enqueueDownstreamRejudge(board, upstream, now) {
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const jobs = Array.isArray(sched.jobs) ? sched.jobs : [];
  const targets = (Array.isArray(upstream.links) ? upstream.links : [])
    .filter((link) => textOf(link && link.kind) === 'blocks' && textOf(link.to))
    .map((link) => textOf(link.to));
  const queued = [];
  for (const targetId of targets) {
    const target = findItem(board, targetId);
    if (!target || !isOpen(target)) continue;
    if (jobs.some((job) => job && job.itemId === targetId && job.kind === 'rejudge')) continue;
    sched.seq = Number(sched.seq || 0) + 1;
    jobs.push({
      id: `j-${sched.seq}`,
      itemId: targetId,
      kind: 'rejudge',
      at: now,
      reason: `上游 ${upstream.id} 已收尾`,
      executor: hostExecEnabled() ? 'host' : 'client',
    });
    queued.push(targetId);
  }
  if (queued.length) {
    sched.jobs = jobs;
    board.sched = { ...(board.sched && typeof board.sched === 'object' ? board.sched : {}), jobs };
    logAction(board, 'scheduler', 'downstream-rejudge', { from: upstream.id, targets: queued });
  }
  return queued;
}

/**
 * 知错就改（d-18 第 6 条）：结论改口必须留痕。
 * 为什么：旧结论被静默覆盖是最坏的一种「假装没发生」——后人只能看到改后的版本，
 * 既不知道当初判断错过、也不知道为什么改。所以改口时把旧结论原样追加进 notes
 * （不删、不覆盖历史），并留一条 `conclusion-corrected` 动作。
 */
function recordCorrection(board, item, nextConclusion, now = Date.now()) {
  const before = textOf(item.conclusion);
  const after = textOf(nextConclusion);
  if (!before || !after || before === after) return false;
  const notes = Array.isArray(item.notes) ? item.notes : [];
  notes.push({
    at: now,
    text: `改口留痕：原结论「${before.slice(0, 300)}」→ 新结论「${after.slice(0, 300)}」`,
  });
  // f-499：第三样（同类还有没有）要当场写，别等 doctor 来问。
  notes.push({
    at: now,
    text: '（还差第三样：同类问题还有几处？没有就写「无需沉淀：原因」。只写「错在哪 + 改成什么」的话，doctor 会开一条 correction-half-done 追着问。）',
  });
  item.notes = notes.slice(-MAX_NOTES);
  logAction(board, 'scheduler', 'conclusion-corrected', {
    itemId: item.id,
    before: before.slice(0, 200),
    after: after.slice(0, 200),
  });
  return true;
}

function closeAction(board, args, now) {
  const item = findItem(board, args.id);
  if (!item) return { ok: false, text: `找不到条目 ${textOf(args.id) || '（空）'}。` };
  // f-748：人提的条目收尾，必须写清「人怎么验」。
  // 2026-11-08 望月：他从「已收尾」点『去对话』回到**提问那条会话**，那里只有一句「下一步我会做」，
  // 而结论（SQL/审计号）写在干活那条会话里 —— 人对着干不了。要求两件事同时成立：
  //   ① 结论里有「做完了」的明确特征（本来就是 conclusion 的职责，这里不重复校验）；
  //   ② 有一段「怎么验：打开 <界面> → 看 <哪一列> 应为 <期望值>」，或给了 verify.checklist。
  // 只卡 origin==='human'：机机条目没人会去点「去对话」，别让车道全卡住。
  const conclusion = textOf(args.conclusion) || textOf(args.note);
  const guideText = `${conclusion}\n${textOf(args.note)}`;
  const checklist = Array.isArray(args.checklist) ? args.checklist.filter((row) => textOf(row)) : [];
  const itemVerifyMode = typeof item.verify === 'string' ? item.verify : textOf(item.verify && item.verify.mode);
  const itemChecklist = Array.isArray(item.verify && item.verify.checklist) ? item.verify.checklist : [];
  const hasGuide =
    /(怎么验|人怎么验|如何验证|验证步骤|在哪看|哪里能看|怎么自己看|人看哪)/.test(guideText) ||
    checklist.length > 0 ||
    itemVerifyMode === 'human' ||
    itemChecklist.length > 0;
  if (textOf(item.origin) === 'human' && !hasGuide) {
    return {
      ok: false,
      id: item.id,
      text:
        `${item.id} 是人提的，收尾还差「人怎么验」—— 结论里补一段：\n` +
        `『怎么验：打开 <界面/URL> → 看 <哪一列/哪个数> 应为 <期望值>』\n` +
        `（或传 verify:'human' + checklist:['…','…']）。\n` +
        `为什么卡这一步：人是从「已收尾」点『去对话』回到**提问那条会话**的，那里没有干活会话里的 SQL 与审计号；` +
        `没有这一句，人只能回来问「到底收没收尾」。`,
    };
  }
  // f-769（望月 2026-11-08：「人类一开始的核心需求主线为什么要收尾？」）
  //
  // 病根：处理一条人提的需求时，经常会发现新问题、开成新条目（parentId / links kind=parent）。
  // 但收尾只校验「本条目自己」，从不看它派生出去的子项 —— 于是主线 close 了、子项全开着。
  // 人看到「已收尾」，以为做完了；过几天发现没做，只能自己一条条去找、去催。
  // 规则：**子项未收尾，主线不许沉默收尾**。要么把它们收完；要么在 conclusion 里逐个点名
  // （写明 id + 还没做什么 + 谁接），点不全就拒绝 —— 逼着把人话写清楚，而不是让人去猜。
  const derivedOpen = (board.items || []).filter((row) => {
    if (!row || row.id === item.id) return false;
    if (!['open', 'doing', 'blocked', 'pending'].includes(textOf(row.status))) return false;
    if (textOf(row.parentId) === item.id) return true;
    return (Array.isArray(row.links) ? row.links : []).some(
      (link) => textOf(link && link.kind) === 'parent' && textOf(link && link.to) === item.id,
    );
  });
  if (derivedOpen.length) {
    const named = derivedOpen.filter((row) => `${conclusion}\n${textOf(args.note)}`.includes(textOf(row.id)));
    if (named.length < derivedOpen.length) {
      const missing = derivedOpen.filter((row) => !named.includes(row));
      return {
        ok: false,
        id: item.id,
        text:
          `${item.id} 还有 ${derivedOpen.length} 条派生项没收尾：` +
          `${derivedOpen.slice(0, 6).map((row) => `${row.id}(${textOf(row.status)})`).join(' / ')}。\n` +
          `主线不能这样收尾 —— 人看到「已收尾」会以为全做完了。二选一：\n` +
          `  ① 先把它们收完（focus close <子项>）；\n` +
          `  ② 在 conclusion 里逐个点名还没做完的：${missing.map((row) => row.id).join(' / ')}，` +
          `写清「还没做什么 / 由谁接 / 怎么验」。`,
      };
    }
  }
  // f-748 第二刀：把下一阶段工作移交出去，必须在结论里点名**接收的那条焦点编号**。
  // 2026-11-08 望月：「如果收尾是把下一阶段转移了，那下阶段工作的编号是什么也要指出来」——
  // 否则人看到「残留：财务预测需重跑」却不知道该跟哪一条，等于把线头扔了。
  // 判据：结论出现移交语义 → 必须有一个真实存在且未收尾的 f-N；写「无需移交」可放行（避免硬凑）。
  const handoffRe = /(下一步|接棒|转交|移交|留给|后续|下一阶段|交接|接着做|残留|留待|待办|还没做|未完成)/;
  const noHandoff = /(无需移交|无移交|没有移交)/.test(guideText);
  if (textOf(item.origin) === 'human' && handoffRe.test(guideText) && !noHandoff) {
    const named = Array.from(guideText.matchAll(/\bf-(\d{1,5})\b/g)).map((row) => `f-${row[1]}`);
    const live = named.filter((id) => {
      const target = (Array.isArray(board.items) ? board.items : []).find((row) => row.id === id);
      return target && OPEN_STATUSES.has(target.status) && target.id !== item.id;
    });
    if (!live.length) {
      return {
        ok: false,
        id: item.id,
        text:
          `${item.id} 的结论里写了「下一步 / 接棒 / 后续 / 有残留」，但没点名接收它的焦点编号。\n` +
          `要么补上真实存在且未收尾的编号（如『下一步：f-742 继续冲刷财务预测』），` +
          `要么明确写『无需移交』。\n` +
          `为什么卡这一步：编号是人和机器之间唯一不会走样的指针 —— 只写「残留：财务预测需重跑」，` +
          `人得自己翻账本找那条，多半就不找了。`,
      };
    }
    // f-786：点名了还不够 —— 图里必须有那条边，否则「后续」只活在文字里。
    // 实测 f-760 结论写「后续只追 f-742」，而 f-760.links=[]、f-742.links=[]、f-742.parentId 不存在：
    // 人从「已收尾」点进去看的是因果链图，看不到任何后续，只能回来问「到哪了」。
    const unlinked = missingChainLinks(board, item, live);
    if (unlinked.length) {
      return {
        ok: false,
        id: item.id,
        text:
          `${item.id} 的结论点名了 ${unlinked.join(' / ')}，但账本里没有把它们连起来 —— 因果链会断成孤点。\n` +
          `补一条边再收尾（任一即可）：\n` +
          `  ① 本条 links 里加 {to:'<子项>', kind:'relates'}（focus update ${item.id} links=[…]）；\n` +
          `  ② 子项 parentId 指向本条（focus update <子项> parent=${item.id}）。\n` +
          `为什么卡这一步：人从「已收尾」点进去，看的是图不是结论散文；没有边就看不到后续在哪。`,
      };
    }
  }
  item.status = 'done';
  if (conclusion) {
    recordCorrection(board, item, conclusion, now);
    item.conclusion = conclusion.slice(0, 800);
  }
  // f-748：close 收 verify / checklist —— 以前只有 updateAction 收，close 传进来会被静默丢掉
  // （和 f-404 的 plan 同一个坑）。
  if (args.verify !== undefined || checklist.length) {
    const base = item.verify && typeof item.verify === 'object' ? item.verify : {};
    item.verify = {
      ...base,
      ...(args.verify !== undefined ? { mode: textOf(args.verify) || 'machine' } : {}),
      ...(checklist.length ? { checklist: checklist.map((row) => textOf(row)).slice(0, 6) } : {}),
    };
  }
  item.next = '';
  const artifact = textOf(args.artifact);
  if (artifact) addArtifact(item, artifact);
  // f-404：收尾也能落 plan —— 以前只有 updateAction 收 args.plan（:3731），close 时传进来的
  // plan 被静默丢弃，所以「收尾时把剩余步骤标 done」永远不生效，doctor 每轮都看到
  // done-with-open-plan，同一件事反复生成自检条目（f-54 五次、f-55 三次）。
  if (Array.isArray(args.plan)) item.plan = normalizePlan(args.plan);
  // 回滚口径（f-402）：收尾时可以补写；高风险动作没有就写「不可回滚 + 为什么」。
  if (args.rollback !== undefined) item.rollback = textOf(args.rollback).slice(0, 300);
  touch(item);
  markDirectionProduced(board, item.directionId, now);
  const woken = enqueueDownstreamRejudge(board, item, now);
  saveBoard(board);
  const open = openItems(board);
  return {
    ok: true,
    id: item.id,
    woke: woken,
    text: `已收尾 ${item.id}：${item.title}${item.conclusion ? `\n结论：${item.conclusion}` : ''}${
      Array.isArray(woken) && woken.length ? `\n已排下游重判：${woken.join('、')}` : ''
    }\n${table(board, open, open.length)}`,
  };
}

function dropAction(board, args, now) {
  const item = findItem(board, args.id);
  if (!item) return { ok: false, text: `找不到条目 ${textOf(args.id) || '（空）'}。` };
  item.status = 'dropped';
  item.next = '';
  const reason = textOf(args.note) || textOf(args.conclusion);
  if (reason) {
    recordCorrection(board, item, reason, now);
    item.conclusion = reason.slice(0, 800);
  }
  touch(item);
  markDirectionProduced(board, item.directionId, now);
  enqueueDownstreamRejudge(board, item, now);
  saveBoard(board);
  const open = openItems(board);
  return { ok: true, id: item.id, text: `已搁置 ${item.id}：${item.title}\n${table(board, open, open.length)}` };
}

function listAction(board, args) {
  const filter = textOf(args.filter) || 'open';
  const open = openItems(board);
  if (filter === 'all') {
    const recent = board.items.slice().sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0)).slice(0, 40);
    return { ok: true, text: `焦点台（最近 40 条，含已收尾）\n${table(board, recent, open.length)}` };
  }
  if (filter === 'session') {
    const wanted = textOf(args.session);
    const mine = open.filter((item) => !wanted || item.sessionId === wanted);
    return { ok: true, text: `焦点台（本会话未收尾 ${mine.length} 项 / 全库 ${open.length} 项）\n${table(board, mine, open.length)}` };
  }
  return { ok: true, text: `焦点台（未收尾 ${open.length} 项）\n${table(board, open, open.length)}` };
}

/* ------------------------------------------------------------------ */
/* 决策（decide / auto）：多数焦点本质是选择题。条目带 kind + options， */
/* 用户点选即决策；choiceLog 累积偏好，同类题达到置信阈值时自动决策。   */
/* ------------------------------------------------------------------ */

const KINDS = new Set(['choice', 'task', 'blocked', 'waiting', 'clarify']);
/** 卡点主体：谁在等。authorization = 机器能做但缺人类授权；policy = 被 AI 规则/禁区拦住。 */
const STALL_OWNERS = new Set(['human', 'machine', 'authorization', 'policy']);
/** 选项执行者：这个选型选完之后，活由谁干。 */
const EXECUTORS = new Set(['machine', 'human', 'both']);
/** 澄清题指出的问题类型：说不清 / 前后矛盾 / 撞项目规则 / 撞代码现状。 */
const ISSUE_KINDS = new Set(['vague', 'contradiction', 'rule', 'code']);
const ISSUE_LABEL = {
  vague: '说不清',
  contradiction: '前后矛盾',
  rule: '撞项目规则',
  code: '撞代码现状',
};
const AUTO_MIN_HITS = 3;
const AUTO_MIN_RATIO = 0.75;
const DANGER = /push|发布|部署|删除|删掉|清空|生产|花钱|付款|合并|打标签|force/i;

function normalizeKind(value) {
  const kind = textOf(value);
  return KINDS.has(kind) ? kind : 'task';
}

/** 澄清题要指出的东西：哪一句、和什么冲突、要人回答什么。最多 6 条。 */
function normalizeIssues(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (let index = 0; index < Math.min(raw.length, 6); index += 1) {
    const entry = raw[index];
    if (!entry || typeof entry !== 'object') continue;
    const point = textOf(entry.point);
    if (!point) continue;
    const given = textOf(entry.kind);
    out.push({
      kind: ISSUE_KINDS.has(given) ? given : 'vague',
      point: point.slice(0, 300),
      evidence: textOf(entry.evidence).slice(0, 300),
      ask: textOf(entry.ask).slice(0, 200),
    });
  }
  return out;
}

function normalizeOptions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (let index = 0; index < Math.min(raw.length, 6); index += 1) {
    const entry = raw[index];
    const source = typeof entry === 'string' ? { label: entry } : entry && typeof entry === 'object' ? entry : null;
    if (!source) continue;
    const label = textOf(source.label);
    if (!label) continue;
    const given = textOf(source.executor);
    out.push({
      id: (textOf(source.id) || String.fromCharCode(97 + index)).slice(0, 4),
      label: label.slice(0, 200),
      note: textOf(source.note).slice(0, 200),
      recommended: source.recommended === true,
      executor: EXECUTORS.has(given) ? given : 'machine',
    });
  }
  return out;
}

/** 卡点主体：human / machine / authorization / policy；'none' 表示已无卡点。 */
function normalizeStall(value, note) {
  const owner = textOf(value);
  if (owner === 'none') return null;
  if (!STALL_OWNERS.has(owner)) return undefined;
  return { owner, note: textOf(note).slice(0, 160) };
}

/* ------------------------------------------------------------------ */
/* 结果核验（verify）：人类执行的事里，有一类机器事后查不到结果         */
/* （改后台开关、点控制台、线下操作）。这类必须留回填位 + 自检清单，      */
/* 否则人会凭印象回一句「好了」，把错误事实写进账本。                   */
/* ------------------------------------------------------------------ */

const VERIFY_MODES = new Set(['machine', 'human', 'blind']);

function normalizeVerify(value, checklist) {
  const mode = textOf(value);
  if (!VERIFY_MODES.has(mode)) return undefined;
  if (mode === 'machine') return { mode, checklist: [] };
  const list = Array.isArray(checklist)
    ? checklist.map((entry) => textOf(entry).slice(0, 120)).filter(Boolean).slice(0, 6)
    : [];
  return { mode, checklist: list, result: null };
}

function recordFill(item, body, now) {
  const verify = item.verify && typeof item.verify === 'object' ? item.verify : { mode: 'human', checklist: [] };
  const passed = Array.isArray(body.passed) ? body.passed.map((entry) => textOf(entry)).filter(Boolean) : [];
  const status = textOf(body.result);
  verify.result = {
    at: now,
    status: status === 'fail' ? 'fail' : status === 'partial' ? 'partial' : 'ok',
    passed,
    evidence: textOf(body.evidence).slice(0, 400),
  };
  item.verify = verify;
  if (verify.result.status === 'ok' && item.stall && item.stall.owner === 'human') item.stall = null;
  touch(item);
}

/** 危险动作永远不自动决策：留给望月亲手拍板。 */
function optionIsRisky(option) {
  return DANGER.test(`${option.label} ${option.note}`);
}

function recordChoice(board, item, option, auto, now, reason) {
  const executor = EXECUTORS.has(textOf(option.executor)) ? textOf(option.executor) : 'machine';
  item.decision = {
    optionId: option.id,
    label: option.label,
    at: now,
    auto: Boolean(auto),
    executor,
    reason: textOf(reason),
  };
  if (item.status === 'open' || item.status === 'blocked') item.status = 'doing';
  // 决定一旦做了，卡点就变了：机器执行的等机器，人要执行的等望月，缺授权的等授权。
  if (executor === 'machine') {
    item.next = `按已选方案「${option.label}」推进（机器执行）`;
    item.stall = null;
  } else if (executor === 'human') {
    item.next = `执行「${option.label}」需望月操作`;
    item.stall = { owner: 'human', note: '决定已定，执行需你' };
  } else {
    item.next = `按「${option.label}」推进：机器做前置，望月做最后一步`;
    item.stall = { owner: 'human', note: '机器完成后需你收尾' };
  }
  touch(item);
  // 偏好账本只记「这道题最后的答案」：同一道题点第二次是在改主意，不是又做了一次决策。
  const log = (Array.isArray(board.choiceLog) ? board.choiceLog : []).filter((entry) => entry.itemId !== item.id);
  log.push({
    at: now,
    itemId: item.id,
    label: option.label,
    optionId: textOf(option.id),
    choiceClass: choiceClassOf(item),
    auto: Boolean(auto),
    executor,
  });
  board.choiceLog = log.slice(-200);
}

/** 同一道题只认最后一次答案：点击是交互，排到最后那一下才是决策。 */
function dedupeChoiceLog(log) {
  const lastByItem = new Map();
  for (const entry of Array.isArray(log) ? log : []) {
    const key = textOf(entry.itemId) || `anon-${entry.at}`;
    lastByItem.set(key, entry);
  }
  return [...lastByItem.values()];
}

/** 历史偏好：这组选项里，我过去最常选哪个。 */
/**
 * 题类：「同一类选择题」在账本里的身份。
 * 只看标题不够（标题是每题一句散文），只看 label 更不行（f-370 实测：永远不重复）。
 * 口径 = 显式 choiceClass 优先；否则「归一后标题前 12 字 + 选项 id 组合」。
 * 为什么带选项 id：同一个标题下换成 3 个选项和 2 个选项，不是同一道题。
 */
function choiceClassOf(item) {
  const explicit = textOf(item && item.choiceClass);
  if (explicit) return explicit.slice(0, 48);
  const base = normalizePit(item && item.title).slice(0, 12) || textOf(item && item.id) || 'anon';
  const ids = (Array.isArray(item && item.options) ? item.options : [])
    .map((option) => textOf(option && option.id))
    .filter(Boolean)
    .sort()
    .join('');
  return `${base}#${ids}`.slice(0, 60);
}

/** 老账本的 choiceLog 没有 choiceClass：按 itemId 找回那道题，现算一次题类。 */
function choiceClassOfEntry(board, entry) {
  const given = textOf(entry && entry.choiceClass);
  if (given) return given;
  const item = (Array.isArray(board.items) ? board.items : []).find((row) => row.id === textOf(entry && entry.itemId));
  return item ? choiceClassOf(item) : '';
}

/** 历史偏好：这一类题里，我过去最常选哪个选项。 */
function preference(board, item) {
  const options = item && Array.isArray(item.options) ? item.options : [];
  if (options.length === 0) return null;
  const cls = choiceClassOf(item);
  const log = dedupeChoiceLog(board.choiceLog).filter((entry) => choiceClassOfEntry(board, entry) === cls);
  if (log.length === 0) return null;
  const byId = new Map();
  const byLabel = new Map();
  for (const entry of log) {
    const id = textOf(entry.optionId);
    if (id) byId.set(id, (byId.get(id) || 0) + 1);
    const label = textOf(entry.label);
    if (label) byLabel.set(label, (byLabel.get(label) || 0) + 1);
  }
  let best = null;
  for (const option of options) {
    const hits = byId.get(textOf(option.id)) || byLabel.get(textOf(option.label)) || 0;
    if (!best || hits > best.hits) best = { option, hits };
  }
  if (!best || best.hits === 0) return null;
  // total = 这一类题一共答过几次（不是「选中过的次数之和」）—— 未选它也是这道题的答案。
  return { option: best.option, hits: best.hits, total: log.length, ratio: log.length ? best.hits / log.length : 0, cls };
}

function matchOption(options, wanted) {
  const target = textOf(wanted);
  if (!target) return undefined;
  return (
    options.find((option) => option.id === target) ||
    options.find((option) => option.label === target) ||
    options.find((option) => option.label.includes(target))
  );
}

function decideAction(board, args, now) {
  const item = findItem(board, args.id);
  if (!item) return { ok: false, text: `找不到条目 ${textOf(args.id) || '（空）'}。` };
  const options = Array.isArray(item.options) ? item.options : [];
  if (options.length === 0) {
    return { ok: false, text: `${item.id} 还没有 options。update 时传 options:[{label, note, recommended}] 再让望月选。` };
  }
  const chosen = matchOption(options, args.option);
  if (!chosen) {
    return {
      ok: false,
      text: `没匹配到选项「${textOf(args.option)}」。可选：${options.map((option) => `${option.id}=${option.label}`).join('；')}`,
    };
  }
  recordChoice(board, item, chosen, false, now, textOf(args.note) || '手动决策');
  saveBoard(board);
  return {
    ok: true,
    id: item.id,
    text: `已决策 ${item.id}：选 ${chosen.id}「${chosen.label}」\n下一步改为：${item.next}\n偏好账本 ${(board.choiceLog || []).length} 条。`,
  };
}

/** 机机交互：对安全的、历史一致的选择题自动拍板，其余列出来等望月。 */
function autoAction(board, now) {
  const waiting = openItems(board).filter(
    (item) => item.kind === 'choice' && !item.decision && Array.isArray(item.options) && item.options.length > 0,
  );
  const decided = [];
  const suspended = [];
  // 阈值不再写死：习惯面板里可调，存在账本 board.auto 上。
  const cfg = autoConfig(board);
  if (!cfg.enabled) {
    return {
      ok: true,
      text: `自动决策已在「习惯」里关掉（阈值 ${cfg.minHits} 次 / ${Math.round(cfg.ratio * 100)}%），选择题全部留给你。`,
    };
  }
  for (const item of waiting) {
    if (item.verify && item.verify.mode === 'blind') {
      suspended.push({ item, why: '结果机器查不到（blind）：必须你亲手执行并回填' });
      continue;
    }
    const pref = preference(board, item);
    if (!pref) {
      suspended.push({ item, why: `没有同类题的历史（题类 ${choiceClassOf(item)}）` });
      continue;
    }
    if (optionIsRisky(pref.option)) {
      suspended.push({ item, why: `历史倾向「${pref.option.label}」但属危险动作`, pref });
      continue;
    }
    if (pref.hits < cfg.minHits || pref.ratio < cfg.ratio) {
      const gap = Math.max(0, cfg.minHits - pref.hits);
      suspended.push({
        item,
        why: `这类题历史 ${pref.hits}/${pref.total}（${Math.round(pref.ratio * 100)}%），还差 ${gap} 次同向才到 ${cfg.minHits} 次 / ${Math.round(cfg.ratio * 100)}%`,
        pref,
      });
      continue;
    }
    recordChoice(board, item, pref.option, true, now, `历史 ${pref.hits}/${pref.total} 次选同类方案`);
    decided.push({ item, pref });
  }
  if (decided.length > 0) saveBoard(board);
  const lines = [];
  if (decided.length === 0 && suspended.length === 0) {
    return { ok: true, text: '没有待决策的选择题。' };
  }
  if (decided.length > 0) {
    lines.push(`自动决策 ${decided.length} 条（历史一致且非危险动作）：`);
    for (const row of decided) {
      const executor = textOf(row.pref.option.executor) || 'machine';
      const who =
        executor === 'human' ? '，决定已定、执行等望月' : executor === 'both' ? '，机器做完望月收尾' : '，机器直接执行';
      lines.push(
        `- ${row.item.id} 选「${row.pref.option.label}」（历史 ${row.pref.hits}/${row.pref.total}${who}）`,
      );
    }
  }
  if (suspended.length > 0) {
    lines.push(`留给望月 ${suspended.length} 条：`);
    for (const row of suspended) {
      const hint = row.pref ? `，倾向 ${row.pref.option.id}「${row.pref.option.label}」(${row.pref.hits}/${row.pref.total})` : '';
      lines.push(`- ${row.item.id} ${row.item.title}：${row.why}${hint}`);
    }
  }
  return { ok: true, text: lines.join('\n') };
}

/** 项目大纲：比条目更稳的决策依据（目标/原则/禁区/阶段）。 */
// 大纲是焦点台自己的、**跨工作空间**的：它服务整个 DSH，不属于某一个阵列。
// 所以它落在一个机器级的文件里（~/.dsh/focus-board/outline.md），
// 既不去读工作区的 docs/项目大纲.md，也不拿 AI_GUARD 顶替（2026-11-06 望月明确要脱钩）。
const OUTLINE_GLOBAL = () => path.join(homeDir(), 'focus-board', 'outline.md');
// 只在「全局大纲还没建」时，用来导入一次历史内容（读得到就导入，读不到就算了）。
const OUTLINE_LEGACY = ['docs/项目大纲.md', 'docs/project-outline.md'];
const OUTLINE_KEYS = /铁律|禁区|红线|永不|禁止|门禁|必须|DoD|约定/;

function outlineBases() {
  const bases = [];
  const env = textOf(process.env.DSH_WORKSPACE);
  if (env) bases.push(env);
  // 账本里记过复核基准目录，就是最可靠的工作区根。
  try {
    for (const item of loadBoard().items) {
      const base = textOf(item && item.review && item.review.base);
      if (base && !bases.includes(base)) bases.push(base);
    }
  } catch {
    /* ignore */
  }
  bases.push(process.cwd());
  return bases;
}

function outlineDigestOf(raw, label) {
  const headings = [];
  const keyLines = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#{1,3}\s+/.test(trimmed)) headings.push(trimmed.replace(/^#+\s+/, '').slice(0, 40));
    else if (OUTLINE_KEYS.test(trimmed) && keyLines.length < 12) keyLines.push(trimmed.replace(/^[-*>\s]+/, '').slice(0, 110));
  }
  return { path: label, base: '', chars: raw.length, headings: headings.slice(0, 16), keyLines, raw };
}

/**
 * 焦点台大纲：**机器级、跨工作空间**的一份文件（~/.dsh/focus-board/outline.md）。
 * 它服务于整个 DSH，不绑定任何阵列，也不依赖 AI_GUARD —— 换工作区照样是同一份大纲。
 * 老位置（工作区 docs/项目大纲.md）只在全局大纲不存在时导入一次，导入后不再回读。
 */
function loadOutline() {
  const globalPath = OUTLINE_GLOBAL();
  try {
    const raw = fs.readFileSync(globalPath, 'utf8');
    return outlineDigestOf(raw, '~/.dsh/focus-board/outline.md（DSH 级）');
  } catch {
    /* 还没建：下面尝试导入一次老位置 */
  }
  for (const base of outlineBases()) {
    for (const rel of OUTLINE_LEGACY) {
      let raw;
      try {
        raw = fs.readFileSync(path.join(base, rel), 'utf8');
      } catch {
        continue;
      }
      try {
        fs.mkdirSync(path.dirname(globalPath), { recursive: true });
        fs.writeFileSync(globalPath, raw, 'utf8');
        logAction(loadBoard(), 'machine', 'outline-imported-to-global', { from: rel, to: globalPath });
      } catch {
        /* 写不进去就只读展示 */
      }
      return outlineDigestOf(raw, '~/.dsh/focus-board/outline.md（从 ' + rel + ' 导入）');
    }
  }
  return null;
}

/**
 * 焦点台的「灵魂」：望月 2026-11-06 指定的三条哲理。
 * 它们不是装饰：每一轮机器推进的提示词都会带上，用来判断「这活算不算干完」。
 * 改这里等于改焦点台的价值判断，要慎重；变更须留痕（写进 docs/项目大纲.md 同名小节）。
 */
const CREED = [
  {
    name: '授人以鱼不如授人以渔',
    line: '交付不能只是这一次的结果，必须让机器下次自己会——通道、脚本、判定闭环、规则或 skill。',
    judge: '同类活要人第三次动手，说明前两次交的是鱼；允许为此先花一轮把工具做出来。',
  },
  {
    name: '磨刀不误砍柴工',
    line: '卡住先修工具再干活：缺凭据补自足取钥、缺通道补通道、节奏慢调 tick、判定漏了补闭环。',
    judge: '同一个坑第二次出现必须先升级成机制（脚本/规则/单测/lesson）；第三次靠人记着就是磨刀失败。',
  },
  {
    name: '从实践中来到实践中去',
    line: '规则、口径、方向都不许凭想象写：先有实测（命令输出/状态码/SQL 结果/文件:行），再沉淀成文档。',
    judge: '每条结论都要能回答「出自哪次实践的哪条证据」与「下次怎么用它验证」。',
  },
];

/**
 * 格言：写在 outline.md 的 `## 格言` 小节里；这里只是**兜底副本**（文件缺节时用）。
 * 改格言请改文件（面板「大纲」页或 focus outline append），别再改这里 —— 两处会漂移。
 */
const MAXIMS = [
  { name: '太阳每天都是新的', line: '昨天的失败不带进今天的判断；每天重新评估，不因旧结论放弃该做的事。' },
  { name: '路线是曲折的前途是光明的', line: '允许反复与回退，看总趋势；一次不顺不改方向，卡住只改打法。' },
  { name: '知之为知之，不知为不知，是知也', line: '不知道就说不知道，先查证再动手；不许把猜测写成结论。' },
  { name: '预则立，不预则废', line: '先有计划、契约、验收判据，再动手；没想清就开工，返工成本一定更高。' },
  { name: '亡羊补牢，为时不晚', line: '发现漏了立刻补（机制、备份、复盘），不追责、不拖延、不假装没发生。' },
  { name: '吃一堑，长一智', line: '每次踩坑必须沉淀成 lesson / 规则 / 单测；坑踩两次还靠人记，就是没长智。' },
  {
    name: '人和人之间是复杂的，人和机器之间是简单的，机器和机器之间是高效的',
    line: '（望月）不要把人际那套复杂度带进机器协作：不揣测、不寒暄、不请示；机器之间只给证据、结论和下一步，直接干。',
  },
  {
    name: '生命在于运动',
    line: '系统和机器只有持续运转才有价值：调度不停、心跳不断、每天有实测产出；停下来就是衰败，别等「有空再推」。',
  },
  { name: '时间就是生命', line: '效率就是命：机器不能等人起床、不能等下一次半夜触发；能现在跑完的别排到明天，能自动的别留给人点。慢一天，问题的代价就多一天。' },
  {
    name: 'BE WATER（李小龙）',
    line: 'Empty your mind. Be formless, shapeless, like water. You put water into a cup, it becomes the cup; into a bottle, it becomes the bottle; into a teapot, it becomes the teapot. Water can flow, or it can crash. Be water, my friend. —— 用法：节奏不定死（有活就收紧、空闲就放松）、规则只定边界不定形状、该流则流该冲击就一次啃完、容器不合适就换容器。',
  },
  { name: '举一反三', line: '修好一处，顺手问「同类问题还有几处」：一处 bug 往往是一类 bug，把同类一起修掉，别等它换个地方再冒出来。' },
  { name: '物以类聚，人以群分', line: '把同类的东西放在一起：同类条目归并、同类服务分组、同类经验归一节；分类不清就不断长重复，能分组就别摊成一排。' },
];

/**
 * 把 outline.md 的「灵魂 / 格言」两节解析成条目 —— 文件的写法就是契约：
 *   灵魂：`**名。** 说明`，下一行 `判据：…`
 *   格言：`- **名。** 说明`（前缀 - / * 都认）
 * 解析不到时由调用方回退到上面的常量，保证提示词永远不空。
 */
function parseOutlineSections(raw) {
  const out = { creed: [], maxims: [], mottos: [] };
  if (!raw || typeof raw !== 'string') return out;
  let section = '';
  let pending = null;
  let motto = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, '');
    if (/^#{1,2}\s+/.test(line)) {
      pending = null;
      motto = null;
      // 「信条」是唯一的分节名字：不再把同一批话拆成灵魂 / 格言 / 名言三档
      // （望月 2026-11-06：他加的那些话没有分级意图，分级是机器自己加的戏）。
      // 灵魂 / 格言 / 名言 留作历史别名，老文件照样能读。
      if (/信条|灵魂/.test(line)) section = 'creed';
      else if (/格言/.test(line)) section = 'maxims';
      else if (/名言/.test(line)) {
        section = 'mottos';
        motto = {
          name: line.replace(/^#+\s+/, '').replace(/^名言(大纲)?\s*[：:]\s*/, '').trim() || '名言',
          body: [],
        };
        out.mottos.push(motto);
      } else section = '';
      continue;
    }
    if (!section || !line) continue;
    if (section === 'mottos') {
      // 名言小节是整段引文 + 用法，不拆条目：原样收进来（去掉引用号），注入时整段贴出。
      if (motto) motto.body.push(rawLine.trim().replace(/^>\s?/, ''));
      continue;
    }
    const matched = line.match(/^\*\*(.+?)\*\*\s*(.*)$/);
    if (matched) {
      const name = matched[1].replace(/[。.．]+$/, '').trim();
      if (!name) continue;
      const entry = { name, line: matched[2].trim() };
      if (section === 'creed') {
        entry.judge = '';
        out.creed.push(entry);
        pending = entry;
      } else {
        out.maxims.push(entry);
        pending = null;
      }
      continue;
    }
    if (pending && /^判据[：:]/.test(line)) pending.judge = line.replace(/^判据[：:]\s*/, '').trim();
  }
  for (const entry of out.mottos) entry.body = entry.body.join('\n').trim();
  return out;
}

/** 从机器级大纲取灵魂/格言/名言：文件里真的写出来的那一段优先，缺节才回退常量。 */
function outlineSectionEntries() {
  try {
    const parsed = parseOutlineSections(fs.readFileSync(OUTLINE_GLOBAL(), 'utf8'));
    return {
      creed: parsed.creed.length ? parsed.creed : CREED,
      maxims: parsed.maxims.length ? parsed.maxims : MAXIMS,
      mottos: parsed.mottos,
      fromFile: parsed.creed.length > 0 || parsed.maxims.length > 0 || parsed.mottos.length > 0,
    };
  } catch {
    return { creed: CREED, maxims: MAXIMS, mottos: [], fromFile: false };
  }
}

/** 已有 outline 对象（loadOutline 的产物）时复用它，避免每步重复读盘。 */
function sectionsOfOutline(outline) {
  if (!outline || typeof outline.raw !== 'string') return outlineSectionEntries();
  const parsed = parseOutlineSections(outline.raw);
  return {
    creed: parsed.creed.length ? parsed.creed : CREED,
    maxims: parsed.maxims.length ? parsed.maxims : MAXIMS,
    mottos: parsed.mottos,
    fromFile: parsed.creed.length > 0 || parsed.maxims.length > 0 || parsed.mottos.length > 0,
  };
}

/**
 * 「加到大纲 / 加一句语录」的落地动作：往 outline.md 对应小节追加一条。
 * 幂等（同名归一后已存在 → existed，不重复写）、写前留 .bak、留痕到 board.actions。
 */
// 追加语录只往**同一节**里写：以前分成「灵魂 / 格言」两节，等于机器替人分了级；
// 现在两节都落到「信条」，老文件里的灵魂 / 格言节仍能被解析（向后兼容）。
const OUTLINE_SECTION_HEADINGS = {
  creed: '## 信条（不分级 · 按加入顺序，同一类东西就该放在一处）',
  maxim: '## 信条（不分级 · 按加入顺序，同一类东西就该放在一处）',
};

/** 名字比较用：去掉空白与常见标点，避免「物以类聚，人以群分」与「物以类聚人以群分」算两条。 */
function outlineNameKey(text) {
  return textOf(text).replace(/[\s，,。.、；;：:！!？?"'“”‘’「」『』（）()【】\-—_]/g, '');
}

/** 文件还没建时先落一份完整大纲（内容取当前代码里的兜底常量），再从它往后追加。 */
function outlineSeedText() {
  // 种子文件与运行时一致：只有一节「信条」（不分级）+ 一节「运作机制」。
  const all = [
    ...CREED.map((entry) => `**${entry.name}。** ${entry.line}\n判据：${entry.judge}`),
    ...MAXIMS.map((entry) => `**${entry.name}。** ${entry.line}`),
  ].map((text, index) => `${index + 1}. ${text}`);
  return [
    '# 焦点台大纲（DSH 级 · 跨工作空间）',
    '',
    '> 这份大纲服务整个 DSH，不属于任何一个阵列；换工作区也是同一份。与各仓的 AI_GUARD 无关。',
    '',
    '## 信条（不分级 · 按加入顺序，同一类东西就该放在一处）',
    '',
    '每条 = 一句原话 + 它指挥什么行为。没有「灵魂 / 格言 / 名言」的等级差别：能改变判断的就是信条。',
    '',
    all.join('\n'),
    '',
    '## 运作机制（这份大纲怎么真的起作用）',
    '',
    `1. 存哪：${OUTLINE_GLOBAL()}（机器级、跨工作空间）。改动即生效，不需要重启。`,
    '2. 怎么进判断：每步注入的「[项目大纲]」段、机机每轮与方向每轮的提示词开头都带这 N 条（sayingsBlock）。',
    '3. 会自己改自己：方向节奏由 directionAutoTune 按积压/空闲自动收紧或放松，基准只记一次。',
    '4. 怎么加/改：用 focus action=outline sub=append（写前备份、留痕、同名去重），不要手改文件；新增条目要带「用法」。',
    '5. 怎么验：看注入段里有没有它，以及对应行为有没有变。',
    '',
  ].join('\n');
}

function appendOutlineEntry(input = {}) {
  const section = textOf(input.section) === 'creed' ? 'creed' : 'maxim';
  const name = textOf(input.name).slice(0, 200);
  const line = textOf(input.line).slice(0, 4000);
  const judge = textOf(input.judge).slice(0, 4000);
  const source = textOf(input.source).slice(0, 400);
  if (!name) return { ok: false, error: '缺少 name：追加一条至少要给它一个名字' };
  const full = OUTLINE_GLOBAL();
  let original = '';
  try {
    original = fs.readFileSync(full, 'utf8');
  } catch {
    original = '';
  }
  let text = original.trim() ? original : outlineSeedText();
  const key = outlineNameKey(name);
  const parsedNow = parseOutlineSections(text);
  // 名字在整份大纲里唯一（信条不分级，不存在「同名但分属两节」的合法情形）。
  const existingRows = [...parsedNow.creed, ...parsedNow.maxims];
  if (existingRows.some((entry) => outlineNameKey(entry.name) === key)) {
    return { ok: true, existed: true, section, name, path: '~/.dsh/focus-board/outline.md' };
  }
  const lines = text.split(/\r?\n/);
  // 现役结构是一节「信条」：追加就续在它下面、按顺序编号，不再另起灵魂/格言小节。
  const sayingsAt = lines.findIndex((ln) => /^##\s*信条/.test(ln.trim()));
  let start;
  if (sayingsAt >= 0) start = sayingsAt;
  else {
    const heading = section === 'creed' ? /^##\s*灵魂/ : /^##\s*格言/;
    start = lines.findIndex((ln) => heading.test(ln.trim()));
    if (start < 0) {
      lines.push('', OUTLINE_SECTION_HEADINGS[section], '');
      start = lines.length - 2;
    }
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i].trim())) {
      end = i;
      break;
    }
  }
  // 插到该小节最后一个非空行之后：先回退掉尾部空行，避免在节尾堆出一串空白。
  let insertAt = end;
  while (insertAt > start + 1 && !lines[insertAt - 1].trim()) insertAt -= 1;
  let block;
  if (sayingsAt >= 0) {
    const used = lines.slice(start + 1, end).filter((ln) => /^\d+[.、]\s*\*\*/.test(ln.trim())).length;
    block = [`${used + 1}. **${name}。** ${line}`.trimEnd()];
    if (judge) block.push(`   用法：${judge}`);
  } else {
    block =
      section === 'creed'
        ? [`**${name}。** ${line}`.trimEnd(), `判据：${judge}`]
        : [`- **${name}。** ${line}`.trimEnd()];
  }
  const head = lines.slice(0, insertAt);
  const tail = lines.slice(end);
  const nextText = [...head, '', ...block, ...(tail.length ? ['', ...tail] : [])].join('\n');
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (original.trim()) fs.copyFileSync(full, `${full}.bak-${Date.now()}`);
    fs.writeFileSync(full, nextText.endsWith('\n') ? nextText : `${nextText}\n`, 'utf8');
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
  try {
    const board = loadBoard();
    logAction(board, 'machine', 'outline-appended', { section, name, source });
    saveBoard(board);
  } catch {
    /* 留痕失败不影响落库本身 */
  }
  return { ok: true, existed: false, section, name, path: '~/.dsh/focus-board/outline.md' };
}

/** focus action=outline：sub=append 追加一句；其余等同 brief。 */
function outlineAction(args) {
  const sub = textOf(args && (args.sub || args.mode)) || 'brief';
  if (sub !== 'append') return briefAction(args);
  const res = appendOutlineEntry(args);
  if (!res.ok) return { ok: false, text: `追加失败：${res.error}` };
  const label = res.section === 'creed' ? '灵魂' : '格言';
  if (res.existed) return { ok: true, text: `${label}里已经有「${res.name}」（归一后同名），没有重复写。` };
  return { ok: true, text: `已追加到${label}：「${res.name}」（写前留了 .bak，留痕 outline-appended）` };
}

/**
 * 文件 vs 注入的漂移：面板顶部与 focus brief 共用一份判据（f-156）。
 * - fallbackSections：这一节文件里没有，注入用的是代码兜底；
 * - missingInFile：代码兜底里有、文件里找不到（文件被删了半节时，这些条目会从注入里消失）。
 */
function outlineDriftOf(text) {
  const parsed = parseOutlineSections(text || '');
  // 结构已经统一成「信条」一节（灵魂/格言是历史别名），所以这里按**名字集合**比，
  // 不再按 creed / maxims 两段分别比 —— 否则信条-only 的文件会被误报成「整段都缺」。
  const present = [...parsed.creed, ...parsed.maxims];
  const missingInFile = [...CREED, ...MAXIMS]
    .filter((entry) => !present.some((row) => outlineNameKey(row.name) === outlineNameKey(entry.name)))
    .map((entry) => entry.name);
  const fallbackSections = [];
  if (!present.length) fallbackSections.push('creed');
  return {
    fromFile: present.length > 0 || parsed.mottos.length > 0,
    fallbackSections,
    missingInFile,
    counts: {
      creed: parsed.creed.length,
      maxims: parsed.maxims.length,
      mottos: parsed.mottos.length,
      total: present.length || CREED.length + MAXIMS.length,
    },
  };
}

/** brief 尾部的漂移提示：只有真漂移才写，正常时一个字都不加。 */
function driftNoteOf(outline) {
  if (!outline) return '';
  const drift = outlineDriftOf(outline.raw || '');
  if (drift.fromFile && !drift.missingInFile.length) return '';
  const parts = [];
  if (drift.fallbackSections.length) parts.push(`文件缺节（${drift.fallbackSections.join('/')}），注入用的是代码兜底`);
  if (drift.missingInFile.length) parts.push(`文件里找不到这些旧条目：${drift.missingInFile.slice(0, 6).join('、')}`);
  return `\n[大纲漂移] ${parts.join('；')}。改大纲请走 focus action=outline sub=append 或面板「追加一句」。`;
}

/**
 * f-746：四条守则摘要的**唯一出处** = `docs/守则-摘要.md`（插件自带，不改人的 outline.md）。
 * 以前这四句硬编码在 creedBlock 里，而抬头写着「全文见 outline.md」—— 实测那四条根本不在 outline 里，
 * 于是「改口径只改一处」永远不成立。现在：正文只在文档里，代码只留 ①②③④ 的顺序。
 * 文档缺失/缺条 → 打出 ⚠ 行，让漂移立刻可见，而不是拿旧文案顶上。
 */
function compactRuleLines() {
  const order = ['①', '②', '③', '④'];
  // 从模块目录向上找 `docs/守则-摘要.md`：生产时 index.js 在插件根（一层命中），
  // 单测把 index.js 复制到 test/.tmp/（两层）也照样能读到，不用每个测试各自拼路径。
  let docPath = '';
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 4 && dir; i += 1) {
      const candidate = path.join(dir, 'docs', '守则-摘要.md');
      if (fs.existsSync(candidate)) {
        docPath = candidate;
        break;
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch {
    docPath = '';
  }
  let raw = '';
  try {
    if (docPath) raw = fs.readFileSync(docPath, 'utf8');
  } catch {
    raw = '';
  }
  const byMark = new Map();
  const lines = String(raw || '').split(String.fromCharCode(10));
  for (const line of lines) {
    const text = line.trim();
    for (const mark of order) {
      if (text.startsWith(mark)) byMark.set(mark, text);
    }
  }
  return order.map((mark) => byMark.get(mark) || `${mark} ⚠ 缺守则摘要（看 docs/守则-摘要.md，别在代码里写死）`);
}

/** 灵魂段：贴进每一份机器提示词的开头，让它们真的驱动判断，而不是留在面板里。 */
function creedBlock(sections, opts = {}) {
  const entries = sections || outlineSectionEntries();
  // 一份扁平清单：不再有「灵魂 = 高级、格言 = 心态」这种机器自己编的等级。
  // 顺序 = 文件里的顺序 = 加入顺序，谁都能再来一条。
  // 合并且**按名字去重**：文件里已经有的那 15 条，不该再被常量兜底追加一遍
  // （2026-11-06 实测出现 27 条，1–15 是文件、16–27 是常量回退后的重复）。
  const seen = new Set();
  const all = [];
  for (const entry of [
    ...entries.creed.map((row) => ({ name: row.name, line: row.line, judge: row.judge })),
    // 格言条目的正文在 body 里（不是 line）；漏掉它会让 compact 守则只剩名字、没有正文。
    ...entries.maxims.map((row) => ({ name: row.name, line: row.line || row.body, judge: '' })),
  ]) {
    const key = outlineNameKey(entry.name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    all.push(entry);
  }
  const rows = all.map(
    (entry, index) => `${index + 1}. ${entry.name}${entry.line ? `：${entry.line}` : ''}`,
  );
  const mottos = (entries.mottos || []).map((entry) => `【${entry.name}】\n${entry.body}`).join('\n\n');
  const auth = [
    '【授权现状（2026-11-06 望月放开）】生产部署已从「必须人发话」移出：可核对、可回滚、可追责三条齐，就直接部署并自己回读结果；',
    '生产库写 / push·tag / 花钱 仍然只按授权台账走，别越界。',
  ];
  // 紧凑版（f-223）：第 2 轮以后只留「必须每次都看见的那几条」+ 授权现状，15 条全文与引文
  // 留在 outline.md 里按需查。实测：全文 1293 字，占一条机器轮次提示词 82% —— 每 3 分钟
  // 一轮、每条都带一遍，成本高而边际收益低；但授权现状与「机不找人」必须每轮可见。
  if (opts && opts.compact) {
    return [
      `【焦点台守则（共 ${all.length} 条 · 四条摘要的正文见 plugins/dsh-focus-board/docs/守则-摘要.md）】本轮只需守这几条：`,
      ...compactRuleLines(),
      ...auth,
    ].join('\n');
  }
  return [
    `【焦点台信条（共 ${all.length} 条 · 一次性全给，不分等级）】交付与收尾前逐条过；任何一条过不去就不算干完：`,
    ...rows,
    '',
    ...auth,
    ...(mottos ? ['', '【整段引文（当判断变形时看这一段）】', mottos] : []),
  ].join('\n');
}

function outlineDigest(outline) {
  if (!outline) return '';
  const head = outline.headings.length ? `目录：${outline.headings.join(' · ')}` : '';
  const keys = outline.keyLines.length ? `要点：\n${outline.keyLines.map((line) => `- ${line}`).join('\n')}` : '';
  // f-263：每步注入用紧凑守则（314 字 vs 信条全文 1470 字）；全文仍在 outline.md 里，
  // `focus brief` 与面板都能读。以前这里不带 compact，所以每步的第一段永远是 15 条信条全文。
  return `${creedBlock(sectionsOfOutline(outline), { compact: true })}\n\n[项目大纲] ${outline.path}（${outline.chars} 字）。做选择时对齐它，别凭猜测；选项差异若源于大纲，在 note 里注明依据。\n${head}${
    keys ? `\n${keys}` : ''
  }`;
}

function briefAction(args) {
  // f-263：规则全文按需取（注入的那段是 31 条各一句）。`focus brief topic=rules`。
  if (textOf(args && args.topic) === 'rules') {
    return { ok: true, text: RULES_FULL.split('望月').join(OWNER) };
  }
  const outline = loadOutline();
  if (!outline) {
    return {
      ok: false,
      text: '没有找到项目大纲。建议让望月建 docs/项目大纲.md（五段：目标 / 原则 / 禁区 / 当前阶段 / 成功标准），或直接用 AI_GUARD.md 充当；建好我再读。',
    };
  }
  return { ok: true, text: outlineDigest(outline) + driftNoteOf(outline) };
}

/** 大方向的置信度到这条线、且工作空间可用，就自动采纳（人只做刹车）。 */
const DIRECTION_CONFIDENCE_AUTO = 0.8;

function normalizeDirectionTagInput(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[,，、;；\s]+/);
  return list.map((tag) => textOf(tag).slice(0, 20)).filter(Boolean).slice(0, 20);
}

/**
 * 大方向的人工之外那条路：AI 看完人最近的提示词，把反复出现的诉求归纳成候选方向。
 *
 * 为什么不是人先建方向：方向是「机器以后自己派活」的授权状，人没提过的事不该凭空长出来；
 * 但人也确实想不起自己去建 —— 于是让 AI 从人的原话里找规律，写成候选，人只做刹车。
 * 判据：候选默认不启用（status=proposed），置信度够高且工作空间可用才自动采纳。
 */
/**
 * 大方向退役 / 恢复的唯一实现（f-332）。
 *
 * 为什么单独抽出来：工具（focus）与面板（HTTP）两条入口必须用同一套判定；
 * 各写一份的话，退化的往往不是「能不能退」，而是「退了原生任务没清、或退役状态读盘就丢」。
 * 判据：有未收尾条目不许退役（先收尾或转交）；退役时清掉原生任务，恢复时交给 syncDirectionNative 重建。
 */
function setDirectionRetired(board, dir, wantRetired, now, actor = 'machine') {
  if (wantRetired) {
    const openItems = (board.items || []).filter(
      (it) => it.directionId === dir.id && ['open', 'doing', 'blocked'].includes(it.status),
    );
    if (openItems.length) {
      // 交接清单要能直接照着做：id + 它自己写的下一步（没有就只给 id），最多列 8 条。
      const detail = openItems
        .slice(0, 8)
        .map((it) => {
          const hint = textOf(it.next);
          return hint ? `${it.id}（${hint.slice(0, 40)}）` : it.id;
        })
        .join(' / ');
      const more = openItems.length > 8 ? ` 等 ${openItems.length} 条` : '';
      return {
        ok: false,
        text: `${dir.id} 还有 ${openItems.length} 条未收尾：${detail}${more}。先 close / drop，或 focus update <id> direction=<另一条方向> 转交，再退役。`,
      };
    }
  }
  dir.status = wantRetired ? 'retired' : 'active';
  dir.enabled = !wantRetired;
  dir.retiredAt = wantRetired ? now : null;
  dir.updatedAt = now;
  if (wantRetired) {
    // 退役必须把原生定时任务也清掉，否则宿主还会按点唤起一个已经退役的方向。
    dir.nativeScheduleId = '';
    dir.nativeTiming = '';
    Promise.resolve()
      .then(() => dropNativeSchedulesOfDirection({ id: dir.id }))
      .then((result) => {
        if (!result || result.ok !== true) {
          logAction(loadBoard(), actor, 'direction-native-drop-failed', {
            directionId: dir.id,
            reason: textOf(result && result.reason).slice(0, 120),
          });
        } else if (Number(result.deleted || 0) > 0) {
          logAction(loadBoard(), actor, 'direction-native-dropped', {
            directionId: dir.id,
            deleted: Number(result.deleted || 0),
          });
        }
      })
      .catch(() => {});
  }
  logAction(board, actor, wantRetired ? 'direction-retired' : 'direction-restored', {
    directionId: dir.id,
    title: dir.title,
  });
  return {
    ok: true,
    text: wantRetired
      ? `已退役 ${dir.id}「${dir.title}」：不再派活，历史与条目保留，可在面板「已退役」里恢复。`
      : `已恢复 ${dir.id}「${dir.title}」：从下一个调度点开始重新派活。`,
  };
}

/**
 * f-783：方向没有 prompt 时，用 evidence 里的原话兜底。
 *
 * 来由（2026-11-08 实测）：d-18 / d-19 / d-26 / d-27 四条生效方向 promptlen=0，却都带
 * nativeScheduleId —— 原生定时任务每小时唤醒一次，`composeDirectionPrompt` 拼出来的
 * 「留档原话（YYYY-MM-DD）：」后面是空白，机器读不到人到底要什么（d-26 自己那一轮就是
 * 这样醒的）。evidence 里有 8 条原话，一个都没进 prompt。
 *
 * 口径：原话照录，只加一句来源说明，不改写、不概括；最多 8 条 / 2000 字。
 */
function promptFromEvidence(lines) {
  const rows = (Array.isArray(lines) ? lines : [])
    .map((line) => textOf(line).trim())
    .filter(Boolean)
    .slice(0, 8);
  if (!rows.length) return '';
  return `（自动从 evidence 原话合成，未改写）${rows.join('；')}`.slice(0, 2000);
}

function directionAction(board, args, sessionId, now) {
  const mode = textOf(args.mode) || 'list';
  const dirs = normalizeDirections(board.directions);
  if (mode === 'list') {
    if (!dirs.length) return { ok: true, text: '还没有大方向。' };
    return {
      ok: true,
      text: dirs
        .map((dir) => {
          const label =
            dir.status === 'proposed'
              ? '候选·未启用'
              : dir.status === 'retired'
                ? `已退役${dir.retiredAt ? `（${localDayKey(dir.retiredAt)}）` : ''}`
                : dir.enabled
                  ? '生效'
                  : '停用';
          // 「评」：退役候选直接写在行尾，别让人再翻一遍条目才看得出（f-333）。
          const retire = directionRetireSignal(dir, board && board.items, now);
          return `${dir.id}「${dir.title}」${label}${retire.candidate ? ` · 可退役（闲置 ${retire.idleDays} 天）` : ''}${
            dir.origin === 'ai' ? ' · AI 提议' : ''
          }${dir.tags.length ? ` · 关键词 ${dir.tags.join('、')}` : ''}`;
        })
        .join('\n'),
    };
  }
  if (mode === 'propose') {
    const title = textOf(args.title).slice(0, 120);
    // f-783：prompt 缺省时先退回 intent，再用 evidence 原话兜底 —— 空 prompt 的方向会被
    // 原生任务按点唤醒却读不到人的诉求（2026-11-08 实测 d-18/d-19/d-26/d-27 四条全空）。
    const prompt = textOf(args.prompt) || textOf(args.intent) || promptFromEvidence(args.evidence);
    if (!title || !prompt) {
      return { ok: false, text: 'propose 需要 title（一句话方向名），以及 prompt / intent / evidence 里至少一样（否则唤醒机器时「留档原话」是空白）。' };
    }
    // 去重：同一件事别开两条方向，否则机器会两路重复派活。
    const dup = dirs.find(
      (dir) =>
        textOf(dir.title) === title ||
        (title.length >= 4 && textOf(dir.title).includes(title)) ||
        (textOf(dir.title).length >= 4 && title.includes(textOf(dir.title))),
    );
    if (dup) {
      return {
        ok: true,
        id: dup.id,
        text: `已有相近的大方向 ${dup.id}「${dup.title}」，没有重复建；如果它太宽，用 direction update 补关键词更合适。`,
      };
    }
    if (dirs.length >= DIRECTION_MAX) {
      return { ok: false, text: `最多留档 ${DIRECTION_MAX} 条大方向，先收掉不跑的。` };
    }
    const cwdCheck = workspaceCheck(textOf(args.cwd));
    const cwd = cwdCheck.ok ? cwdCheck.path : textOf((candidateWorkspaces()[0] || {}).path);
    if (!cwd) return { ok: false, text: '找不到可用的工作空间：先在面板上给一条方向指定目录。' };
    board.dirSeq = Number(board.dirSeq || 0) + 1;
    const dir = {
      id: `d-${board.dirSeq}`,
      title,
      prompt: prompt.slice(0, 8000),
      status: 'proposed',
      origin: 'ai',
      confidence: Math.max(0, Math.min(1, Number(args.confidence) || 0.6)),
      evidence: (Array.isArray(args.evidence) ? args.evidence : [])
        .map((line) => textOf(line).slice(0, 240))
        .filter(Boolean)
        .slice(0, 20),
      tags: normalizeDirectionTagInput(args.tags),
      cwd,
      // 新建方向默认 interval 60：持续型方向一天只醒一次，等于机器整天在睡（2026-11-06 望月：花儿都谢啦）。
  schedule: normalizeDirectionSchedule(args.schedule || { type: 'interval', intervalMin: 60 }),
      sessionId: textOf(sessionId),
      createdAt: now,
      updatedAt: now,
      proposedAt: now,
      enabled: false,
      lastRunAt: 0,
      lastRunDay: '',
      lastResult: '',
      runs: [],
      hostSessionId: '',
      hostSessionCwd: '',
      nativeScheduleId: '',
    };
    dirs.push(dir);
    board.directions = dirs;
    // 自动采纳默认开：置信度 >= 0.8 且工作空间真的可用才放行；否则留在候选区等人扫一眼。
    // f-783：再加一道「提示词不能是空」—— 空 prompt 的方向采纳后，原生任务每小时唤醒、
    // 「留档原话」却是空白，等于把机器叫醒又不告诉它要干什么。
    const autoAccept = !(board.sched && board.sched.dirAutoAccept === false);
    const wantsAccept = autoAccept && dir.confidence >= DIRECTION_CONFIDENCE_AUTO && workspaceCheck(cwd).ok;
    if (wantsAccept && !textOf(dir.prompt)) {
      logAction(board, 'machine', 'direction-accept-blocked', { directionId: dir.id, reason: 'empty-prompt' });
    }
    const accepted = wantsAccept && Boolean(textOf(dir.prompt));
    if (accepted) {
      dir.status = 'active';
      dir.enabled = true;
      dir.acceptedAt = now;
    }
    saveBoard(board);
    logAction(board, 'machine', 'direction-propose', { directionId: dir.id, confidence: dir.confidence, accepted });
    if (accepted) syncDirectionNative(dir.id);
    return {
      ok: true,
      id: dir.id,
      text: accepted
        ? `已提议并自动采纳 ${dir.id}「${dir.title}」（置信度 ${dir.confidence}）：从下一个调度点开始由宿主原生「自动化任务」唤醒。`
        : `已提议 ${dir.id}「${dir.title}」（置信度 ${dir.confidence}，未启用）：它在面板的「AI 提议」里，等人扫一眼或下一次自动采纳。`,
    };
  }

  const id = textOf(args.id) || textOf(args.direction);
  const dir = dirs.find((entry) => entry.id === id);
  if (!dir) return { ok: false, text: `账本里没有方向 ${id || '（空）'}。先 focus direction list 看一遍。` };

  if (mode === 'accept') {
    if (!dir.prompt) return { ok: false, text: `${dir.id} 没有提示词，派不了活。` };
    const check = workspaceCheck(dir.cwd);
    if (!check.ok) return { ok: false, text: `${dir.id} 的工作空间不可用：${check.reason}` };
    dir.status = 'active';
    dir.enabled = true;
    dir.acceptedAt = now;
    dir.updatedAt = now;
    board.directions = dirs;
    saveBoard(board);
    logAction(board, 'human', 'direction-accept', { directionId: dir.id, confidence: dir.confidence });
    syncDirectionNative(dir.id);
    return { ok: true, id: dir.id, text: `已采纳 ${dir.id}「${dir.title}」：从下一个调度点开始跑。` };
  }

  if (mode === 'retire' || mode === 'restore') {
    const wantRetired = mode === 'retire';
    const result = setDirectionRetired(board, dir, wantRetired, now, 'machine');
    if (!result.ok) return result;
    board.directions = dirs;
    saveBoard(board);
    if (!wantRetired) {
      try {
        syncDirectionNative(dir.id);
      } catch {
        /* 原生任务同步失败不影响恢复本身：下一 tick 会再对账 */
      }
    }
    return { ok: true, id: dir.id, text: result.text };
  }

  if (mode === 'update' && (args.status === 'retired' || args.status === 'active')) {
    // 兼容旧调法（mode=update + status）：与 mode=retire/restore 走同一个实现，不各写一份。
    const wantRetired = args.status === 'retired';
    const result = setDirectionRetired(board, dir, wantRetired, now, 'machine');
    if (!result.ok) return result;
    board.directions = dirs;
    saveBoard(board);
    if (!wantRetired) {
      try {
        syncDirectionNative(dir.id);
      } catch {
        /* 原生任务同步失败不影响恢复本身：下一 tick 会再对账 */
      }
    }
    return { ok: true, id: dir.id, text: result.text };
  }

  if (mode === 'update') {
    // 人写的方向也允许改：方向是「望月要什么」的载体，机器代改必须留痕（actor=machine + 改了哪几项）。
    // 只有删除仍限 AI 候选（见 remove）——改标题/提示词/关键词不具破坏性，且随时可改回。
    // （2026-11-06 望月：从未定过「AI 不能改人写的方向」，那是本插件早期实现里的一道越权，已拆。）
    const changed = []
    if (args.title !== undefined && textOf(args.title).slice(0, 120)) changed.push('title')
    if (args.prompt !== undefined && textOf(args.prompt).slice(0, 8000)) changed.push('prompt')
    if (args.tags !== undefined) changed.push('tags')
    if (args.confidence !== undefined) changed.push('confidence')
    if (args.title !== undefined) dir.title = textOf(args.title).slice(0, 120) || dir.title;
    if (args.prompt !== undefined) dir.prompt = textOf(args.prompt).slice(0, 8000) || dir.prompt;
    if (args.tags !== undefined) dir.tags = normalizeDirectionTagInput(args.tags);
    if (args.confidence !== undefined) dir.confidence = Math.max(0, Math.min(1, Number(args.confidence) || 0));
    dir.lastEditBy = 'machine';
    dir.lastEditedAt = now;
    dir.updatedAt = now;
    board.directions = dirs;
    saveBoard(board);
    logAction(board, 'machine', 'direction-update', { directionId: dir.id, origin: dir.origin, changed });
    return { ok: true, id: dir.id, text: `已更新 ${dir.id}「${dir.title}」（${changed.join(' / ') || '无字段变更'}）：派活从下一个调度点按新文本执行。` };
  }

  if (mode === 'remove') {
    if (dir.origin !== 'ai' || dir.status === 'active') {
      return { ok: false, text: '只删「AI 提、且还没采纳」的候选；已生效或人写的方向要在面板上删。' };
    }
    board.directions = dirs.filter((entry) => entry.id !== dir.id);
    saveBoard(board);
    logAction(board, 'machine', 'direction-remove', { directionId: dir.id, title: dir.title });
    return { ok: true, id: dir.id, text: `已删掉候选 ${dir.id}「${dir.title}」。` };
  }

  return { ok: false, text: `direction 的 mode 不认识：${mode}。可选 list / propose / accept / retire / restore / update / remove。` };
}

function reviewAction(board, args, now) {
  const id = textOf(args.id);
  if (!id) return { ok: false, text: 'review 需要 id（形如 f-7）。先 focus list 看清单。' };
  const item = findItem(board, id);
  if (!item) return { ok: false, text: `账本里没有 ${id}。` };
  const extra = textOf(args.artifact);
  if (extra) addArtifact(item, extra);
  const { base, prints } = applyReview(item, now, args.base);
  saveBoard(board);
  const tracked = Object.keys(prints);
  const lines = tracked.map(
    (ref) => `- ${ref} ${prints[ref] ? `size ${prints[ref].size} · mtime ${new Date(prints[ref].at).toISOString()}` : '（当前不存在，只记了空基线）'}`,
  );
  return {
    ok: true,
    id,
    text: [
      `已复核 ${id}：基准 ${base}，跟踪 ${tracked.length} 个产物，过期计时重置。`,
      ...(lines.length ? lines : ['- 这条没登记产物：只重置了计时。收工 close 时用 artifact 登记产出，才能发现被间接覆盖。']),
    ].join('\n'),
  };
}

function runAction(args, sessionId) {
  const board = loadBoard();
  const now = Date.now();
  const action = textOf(args.action);
  switch (action) {
    case 'open':
      return openAction(board, args, sessionId, now);
    case 'update':
      return updateAction(board, args, now);
    case 'close':
      return closeAction(board, args, now);
    case 'drop':
      return dropAction(board, args, now);
    case 'list':
      return listAction(board, args);
    case 'review':
      return reviewAction(board, args, now);
    case 'decide':
      return decideAction(board, args, now);
    case 'auto':
      return autoAction(board, now);
    case 'brief':
      return briefAction(args);
    case 'outline':
      return outlineAction(args);
    case 'direction':
      return directionAction(board, args, sessionId, now);
    case 'doctor':
      return doctorAction(board, args, now);
    case 'super':
      return superAction(board, args, now);
    default:
      return { ok: false, text: `未知 action：${action || '（空）'}。可选 open / update / close / drop / list / review / decide / auto / brief / outline / direction / doctor / super。` };
  }
}

const TOOL = {
  name: 'focus',
  description: TOOL_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['open', 'update', 'close', 'drop', 'list', 'review', 'decide', 'auto', 'brief', 'outline', 'direction', 'doctor', 'super'],
        description:
          'open=新建；update=推进；close=收尾；drop=搁置；list=读账本；review=重建产物基线；decide=记录选择；auto=按历史偏好自动决策安全的选择题；brief=看当前读到的项目大纲（topic=rules 取规则全文）；direction=大方向（AI 归纳人类提示词规律后提议候选 / 采纳 / 改 / 删）；doctor=自检（默认只报，apply=true 才修）；super=超级焦点（id=f-N 人工指定，机器不再更换；id=- 交还机器自选）。',
      },
      mode: {
        type: 'string',
        enum: ['list', 'propose', 'accept', 'retire', 'restore', 'update', 'remove'],
        description:
          'direction 用：list=看现有方向（含已退役）；propose=把归纳出的候选方向写进账本（status=proposed，不启用）；accept=采纳候选（同时交给宿主原生「自动化任务」周期性唤醒）；retire=退役（不再派活、保留历史与条目，有未收尾会拒绝并列出）；restore=从已退役恢复；update=改候选；remove=删掉 AI 提的候选。',
      },
      topic: {
        type: 'string',
        description:
          'brief 用：缺省=看项目大纲；rules=完整规则全文（每步注入的只是 31 条各一句，理由与案例在全文里）。',
      },
      apply: {
        type: 'boolean',
        description:
          'doctor 用：缺省=false 只报不改（dry-run）；true 才真修/落条目（都是不改业务判断的安全动作，会留痕 doctor）。',
      },
      confidence: { type: 'number', description: 'direction propose：你对这条方向的置信度 0-1。>=0.8 且工作空间可用时自动采纳（可被 sched.dirAutoAccept=false 关掉）。' },
      evidence: {
        type: 'array',
        description: 'direction propose：支撑它的用户原话片段（0-20 条）。这是「为什么觉得这是一条方向」的依据，会显示在面板上。',
        items: { type: 'string' },
      },
      tags: {
        type: 'array',
        description: 'direction：关键词，人以后在对话里提到这些词时，那句话会被截流进这条方向。',
        items: { type: 'string' },
      },
      id: { type: 'string', description: 'update / close / drop / review 必填，形如 f-3。' },
      title: { type: 'string', description: 'open 必填：一句话任务名，用户原话压缩。' },
      intent: { type: 'string', description: 'open 推荐：用户的原始诉求，防止长对话丢失初衷。' },
      status: { type: 'string', enum: ['open', 'doing', 'blocked', 'pending', 'dropped'], description: 'update 用；pending=搁置但没放弃（进「待定」看板）。' },
      note: { type: 'string', description: 'update/drop：本轮进展或半成品结论。' },
      next: { type: 'string', description: 'update/open：下一步动作。' },
      artifact: { type: 'string', description: 'update/close：产出路径或 URL。' },
      conclusion: { type: 'string', description: 'close/drop：定稿结论。' },
      base: { type: 'string', description: 'review 用：产物相对路径的基准目录（绝对路径）；不传则自动推断。' },
      plan: {
        type: 'array',
        description:
          'open/update：这件事的完整步骤链（已走过的步骤也要写，别只写当前步），面板据此画流程图与进度。',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '步骤名。' },
            state: { type: 'string', enum: ['done', 'doing', 'todo', 'blocked'], description: '该步状态，默认 todo。' },
            note: { type: 'string', description: '该步的关键结果或产出（一句话）。' },
          },
          required: ['title'],
          additionalProperties: false,
        },
      },
      step: { type: 'string', description: 'open/update：当前所在步骤（按标题匹配，会把该步标成 doing）。' },
      links: {
        type: 'array',
        description: 'open/update：这件事与别的条目的关系（整条替换）；面板据此画拓扑图。',
        items: {
          type: 'object',
          properties: {
            to: { type: 'string', description: '另一条的 id，形如 f-6。' },
            kind: {
              type: 'string',
              enum: ['blocks', 'relates', 'parent'],
              description: 'blocks=本条目阻塞它；relates=相关；parent=本条目是它的上一级。默认 relates。',
            },
            note: { type: 'string', description: '为什么有这条边（一句话）。' },
          },
          required: ['to'],
          additionalProperties: false,
        },
      },
      kind: {
        type: 'string',
        enum: ['choice', 'task', 'blocked', 'waiting', 'clarify'],
        description:
          'open/update：这条属于哪类。choice=要望月拍板的选择题；task=纯执行；blocked=被卡住；waiting=等外部；clarify=他的说法不清/自相矛盾/与项目规则或代码冲突，得先澄清才敢动手。',
      },
      lane: {
        type: 'string',
        enum: ['human', 'auto'],
        description:
          'open：这条归谁跑。human=人机协作（默认，进「焦点」页）；auto=机器自留地（进「机机」页，由大方向驱动、不需要人介入）。大方向派出来的活一律填 auto。',
      },
      direction: {
        type: 'string',
        description: 'open：这条属于哪条大方向（形如 d-1）。lane=auto 时填，面板按大方向分组。',
      },
      issues: {
        type: 'array',
        description:
          'open/update：kind=clarify 时必填。逐条写明「哪句话有问题、和什么冲突、要他回答什么」，不要笼统说「需求不清」。',
        items: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['vague', 'contradiction', 'rule', 'code'],
              description: 'vague=指意不明；contradiction=前后矛盾；rule=与项目规则/AI_GUARD 冲突；code=与代码现状冲突。',
            },
            point: { type: 'string', description: '问题本身：引用原话或指出缺什么。' },
            evidence: { type: 'string', description: '依据：AI_GUARD 第几条 / 文件:行 / 他前一句原话。' },
            ask: { type: 'string', description: '需要他回答的那个具体问题（一句）。' },
          },
          required: ['kind', 'point'],
          additionalProperties: false,
        },
      },
      parent: {
        type: 'string',
        description:
          'open/update：把这条挂到某个「主焦点」下（填主焦点 id）。同一件事散在多个对话时，先建/找一条主焦点，再把各对话里的条目挂上去，子焦点各自保留出处；主焦点的「发到会话 / 持续推进」默认用最近提过它的那个会话。填 "-" 表示解除挂载。',
      },
      grant: {
        type: 'string',
        description:
          'open/update：这条卡在授权上时，填「授权台」里对应的 category（如 git-push / deploy / db-write-prod）。面板会把那条授权的四档设置直接嵌进这张卡片，望月就地改，不用跳去授权页。',
      },
      source: {
        type: 'string',
        description: 'open/update：来源标志。填 "gitee" 表示这条来自 Gitee/本地 git（盘查发现的分支、未提交改动、冲突），不是对话里提出来的；面板会打「Gitee」标记并支持筛选。',
      },
      options: {
        type: 'array',
        description:
          'open/update：选择题的候选方案（整条替换）。给了 options 就等于把这条变成选择题；推荐项放第一个并标 recommended。',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '短 id（a/b/c），不传按顺序生成。' },
            label: { type: 'string', description: '选项本身，一句话说清选它会怎样。' },
            note: { type: 'string', description: '取舍/代价（可选）。' },
            recommended: { type: 'boolean', description: '是否为我的推荐项。' },
            executor: {
              type: 'string',
              enum: ['machine', 'human', 'both'],
              description: '选它之后活由谁干：machine=我执行；human=望月执行；both=我做完他收尾。默认 machine。',
            },
          },
          required: ['label'],
          additionalProperties: false,
        },
      },
      stall: {
        type: 'string',
        enum: ['human', 'machine', 'authorization', 'policy', 'none'],
        description:
          '卡在谁身上：human=等望月；machine=等机器跑完；authorization=机器能做但缺人类授权；policy=被 AI 规则或禁区拦住；none=解除卡点。',
      },
      stallNote: { type: 'string', description: '卡点的具体说明（一句话，写清在等什么）。' },
      rollback: {
        type: 'string',
        description:
          '回滚口径（f-402）：一条能直接执行的命令（git revert -m 1 <sha> / DROP TABLE backup.x）。确实不可一条命令回滚，就写「不可回滚：原因 + 备份在哪 + 恢复步骤」。高风险动作收尾必须有。',
      },
      verify: {
        type: 'string',
        enum: ['machine', 'human', 'blind'],
        description:
          '结果谁来核验：machine=机器自己查（默认）；human=人能间接核实；blind=机器事后完全查不到（改后台/点控制台/线下操作），必须靠人回填。',
      },
      checklist: {
        type: 'array',
        description: 'verify=human/blind 时给的自检清单（3-5 条），供望月在面板上逐项确认后再回填。',
        items: { type: 'string' },
      },
      option: { type: 'string', description: 'decide 用：选项 id（a/b/c）或 label 片段。' },
      filter: { type: 'string', enum: ['open', 'session', 'all'], description: 'list 用，默认 open。' },
      session: { type: 'string', description: 'list filter=session 时按会话过滤（一般留空）。' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' }, text: { type: 'string' } } },
    render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
  },
  async execute(args, exec) {
    const input = args && typeof args === 'object' ? args : {};
    const sessionId = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : '';
    try {
      return runAction(input, sessionId);
    } catch (error) {
      return { ok: false, text: `焦点台写入失败：${error && error.message ? error.message : String(error)}` };
    }
  },
};

/* ------------------------------------------------------------------ */
/* Panel bridge: the dock strip is plain browser code; it reads the     */
/* board over a same-origin route (same pattern as dsh-switchman).      */
/* ------------------------------------------------------------------ */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function isLoopback(req) {
  const address = (req.socket && req.socket.remoteAddress) || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/**
 * 「继续这条」实际发出去的那句话：Host 生成默认稿，面板可以改，改完就按改后的发。
 * 放在 Host 这里是为了两处座位（条带 / 面板）用同一份话术，避免各写一套。
 *
 * 关键：提示词要按「这活儿归谁」写，不能一律写成机器味的长文。
 * 人在做验证/授权/拍板时，他要发出去的是一句回话，不是一份开工说明。
 */
function promptKindOf(item) {
  const owner = (item.stall && item.stall.owner) || 'machine';
  const verify = item.verify || {};
  if ((item.kind || 'task') === 'clarify') return 'clarify';
  if (item.kind === 'choice' && !item.decision) return 'decide';
  if (verify.mode && verify.mode !== 'machine' && !verify.result) return 'verify';
  if (owner === 'human') return 'verify';
  if (owner === 'authorization') return 'authorize';
  if (owner === 'policy') return 'policy';
  return 'machine';
}

/** 人做完了要回报：能删到两行就两行，只有真需要逐项目检时才列清单。 */
function verifyPrompt(item) {
  const verify = item.verify || {};
  const checklist = Array.isArray(verify.checklist) ? verify.checklist : [];
  const lines = [`【我操作完了】${item.id} ${item.title}`];
  if (checklist.length > 0) {
    lines.push('结果：成功（另两个是「部分成功」/「失败」，留一个）');
    lines.push('逐项：');
    checklist.forEach((entry, index) => lines.push(`${index + 1}) ${textOf(entry)}：OK`));
    lines.push('证据：（可留空）');
  } else {
    // 不留空占位：一句结果 + 一句备注，改差异就行，原样发出去也读得懂。
    lines.push('结果：成功（另两个是「部分成功」/「失败」，留一个）');
    lines.push('备注：（有问题才写，没问题删掉这行）');
  }
  return lines.join('\n');
}

function authorizePrompt(item) {
  return [
    `【授权】${item.id} ${item.title}`,
    '可以做，按原计划执行。',
    '（要限定范围就在这句后面补一句）',
  ].join('\n');
}

function policyPrompt(item) {
  const next = textOf(item.next);
  return [
    `【放行】${item.id} ${item.title}`,
    next ? `要动的部分是「${next}」，我看过没问题，可以走。` : '我看过没问题，可以走。',
  ].join('\n');
}

function decidePrompt(item) {
  const options = Array.isArray(item.options) ? item.options : [];
  return [
    `【选择】${item.id} ${item.title}`,
    `我选：${options.map((option) => `${option.id}「${option.label}」`).join(' / ') || '<a/b/c>'}`,
    '理由（可选）：',
  ].join('\n');
}

function clarifyPrompt(item) {
  const issues = Array.isArray(item.issues) ? item.issues : [];
  const lines = [`【澄清】${item.id} ${item.title}`];
  if (issues.length === 0) {
    lines.push('1) <把你的意思说清楚>');
    return lines.join('\n');
  }
  lines.push('逐条回答：');
  issues.forEach((issue, index) => {
    const ask = textOf(issue.ask) || textOf(issue.point);
    lines.push(`${index + 1}) ${ask}：<你的答复>`);
  });
  return lines.join('\n');
}

/** 机器干的活才需要那份说明书：现状、步骤、卡点、本轮交付要求。 */
/** 这一版代码被载入时的 index.js mtime（模块加载那一刻就算出来）。 */
const BOOT_CODE_MTIME = (() => {
  try {
    return Math.round(fs.statSync(fileURLToPath(import.meta.url)).mtimeMs);
  } catch {
    return 0;
  }
})();

/** 磁盘上的 index.js 比载入的这份新多少分钟（0 = 一致）。f-239。 */
let CODE_STALE_MIN = 0;
function refreshCodeStale() {
  try {
    const disk = Math.round(fs.statSync(fileURLToPath(import.meta.url)).mtimeMs);
    CODE_STALE_MIN = BOOT_CODE_MTIME && disk > BOOT_CODE_MTIME ? Math.max(1, Math.round((disk - BOOT_CODE_MTIME) / 60000)) : 0;
  } catch {
    CODE_STALE_MIN = 0;
  }
  return CODE_STALE_MIN;
}

function machinePrompt(item) {
  const steps = Array.isArray(item.plan) ? item.plan : [];
  const round = Number(item.rounds || 0) + 1;
  // f-263：机机每一轮都只带紧凑守则（314 字），不再首轮铺 15 条信条全文 —— 全文在
  // outline.md 与 `focus brief` 里，机机每 3 分钟一轮，重述一遍没有边际收益。
  const lines = [creedBlock(undefined, { compact: true }), ``];
  // f-239：宿主还没载入新代码时，机机会拿旧行为去「验证」新提交，一轮轮空转。
  // 把这件事写进每轮提示词，让它自己知道「现在验不出结果」。
  if (CODE_STALE_MIN > 0) {
    lines.push(
      `本轮环境：宿主载入的还是旧代码（磁盘上的 index.js 比载入的这份新 ${CODE_STALE_MIN} 分钟）。` +
        `所以这次读到的一切行为都来自旧代码 —— 任何「已修复 / 已生效 / 实测通过」都只能写成「代码已提交、待重载」，` +
        `不要拿旧行为反推新代码有问题，也不要在这一轮重复验证同一个判据。`,
      ``,
    );
  }
  lines.push(`继续推进焦点台条目 ${item.id}「${item.title}」。`);
  const intent = textOf(item.intent);
  if (intent) lines.push(`初衷：${intent}`);
  const current =
    steps.find((step) => step.state === 'doing') ||
    steps.find((step) => step.state === 'blocked') ||
    steps.find((step) => step.state === 'todo');
  if (current) {
    const progress = planProgress(item.plan);
    if (progress.total > 0) lines.push(`步骤：${progress.done}/${progress.total} 已完成，当前「${current.title}」`);
    else lines.push(`当前步骤：${current.title}`);
  }
  const stallNote = item.stall && textOf(item.stall.note);
  if (stallNote) lines.push(`已知卡点：${stallNote}`);
  // 依赖项的真实状态：过期结论最大的来源
  for (const row of dependencyLinesOf(item)) lines.push(row);
  const next = textOf(item.next);
  lines.push(next ? `下一步：${next}` : '下一步：先 focus list 核对账本，再决定下一步。');
  if (Number(item.rounds || 0) > 0) lines.push(`这是自动持续推进的第 ${Number(item.rounds) + 1} 轮。`);
  // f-190：收口三选一。以前这条只写在「方向派活」的提示词里（MACHINE 规则 5），单条续跑时
  // 不出现 —— 结果 f-183 第 1 轮就写清「绕不过：需授权」，之后 4 轮只复述 note、不把状态改
  // 成 blocked，白烧到 auto-idle-stop 打停，还留下「可能它认为做完了但没 close」的错误提示。
  lines.push(
    '收口（本轮结束前必须做到，三选一）：① 继续 —— 状态不动，只把进展追加进 note；' +
      '② 停下 —— `focus update status=blocked`，把「绕不过什么、等哪个条件」写进 stallNote 与 next；' +
      '③ 收尾 —— `focus close` 写 conclusion + artifact。' +
      '**只写 note 不改状态 = 空转，会被计入 idle，连续 5 轮自动停掉。**',
  );
  // 以前这里还列了 5 条「本轮交付要求」，其实只是复述已经注入的规则（RULES 2/3/5/11）。
  // 重复的话不会让人更听话，只会让提示词更长、更像模板 —— 删掉（望月 2026-11-04）。
  return lines.join('\n');
}

/**
 * 人在等的那一步（要你点一下 / 要你授权 / 要你线下确认）别让人自己拼话术：
 * 给两个现成的提示词框 —— ① 我做完了；② 我另有想法。选一个、补两句、发回会话，机器就能接着干。
 * 只在真的在等人时生成（其余条目多了就是噪音，而且会把注入撑大）。
 */
function humanReplyPrompts(item) {
  const owner = textOf(item.stall && item.stall.owner);
  const verifyMode = textOf(item.verify && item.verify.mode);
  const waiting =
    item.status === 'blocked' || owner === 'human' || owner === 'authorization' || (verifyMode && verifyMode !== 'machine');
  if (!waiting) return null;
  const next = textOf(item.next) || '按账本上的下一步继续';
  const ask = textOf(item.stall && item.stall.note) || next;
  return {
    ask,
    done: [
      '我操作完了，接着往下走：',
      '',
      `你等的那一步：${ask}`,
      '我做的结果：',
      '',
      '（有出入就补一句；要贴证据、命令输出、截图路径就写在下面）',
      '证据：',
      '',
      `下一步照账本走：先核对我做的结果（读文件 / 查状态 / 看日志），确认无误再执行 —— ${next}`,
    ].join('\n'),
    idea: [
      '我另有想法，按这个来：',
      '',
      '',
      '—— 先按这个新说法改写 next / plan（不要照旧往下做），再继续。',
    ].join('\n'),
  };
}

/**
 * f-335：这轮机机轮是否已经过期 —— 排队那一刻记下 item.updatedAt（job.itemUpdatedAt），
 * 发车前条目 updatedAt 变大 = 期间被改过/收尾/搁置，这轮不该再发。
 * 纯函数，宿主与单测共用（client 侧同逻辑各写一份，跨端无法 import）。
 */
function autoRoundStale(job, item) {
  const at = Number((job && job.itemUpdatedAt) || 0);
  if (!at) return false;
  return Number((item && item.updatedAt) || 0) > at;
}

function resumePromptOf(item) {
  // 前缀是给「新增回答检测」看的标记：插件自己发的推进指令不算新的人类输入。
  // f-335：令牌 = 组装那一刻的 <id>@<updatedAt>。这条消息可能排在正忙会话里很久才落地，
  // 期间条目可能已被收尾/改过；收到后先比对 updatedAt，过期就直接停下，别白跑一轮。
  const id = textOf(item && item.id);
  const stamp = Number((item && item.updatedAt) || 0);
  const guard =
    `令牌 ${id}@${stamp}：先用 focus 查 ${id} 的 updatedAt；` +
    `大于 ${stamp} 说明排队期间它被改过 / 收尾 / 搁置 —— 直接回「${id} 已过期，跳过」并停下，不要执行下面的指令。\n` +
    // f-762（望月 2026-11-08：「怎么又不动了」）：调度的「有没有产出」只看账本有没有变化。
    // 实测 f-756：会话里 05:29 还在跑 audit-nav-clicks / auth.ts（trace 有 call 记录），
    // 但条目一个字没写 → 调度器记成「两轮空转」→ 间隔从 3 分钟退到 20 分钟。
    // 会话在干活、账本不动，看起来就是「机器停了」。所以每一轮都必须回写，这是硬要求。
    `【本轮回写（硬要求）】结束前必须动账本：\`focus update ${id} note="本轮做了什么+证据" next="下一步"\`` +
    `，或 \`focus close\`。只把结果写在聊天里 = 这轮白跑，调度器会记成空转并退避（越长越慢，最后停掉）。\n`;
  return `${AUTO_PROMPT_MARK}${guard}${resumePromptBodyOf(item)}`;
}

function resumePromptBodyOf(item) {
  // Gitee 冲突判断这类条目自带整段任务书，直接用它，别套模板。
  if (textOf(item.promptOverride)) return textOf(item.promptOverride);
  // 从对话截流来的人话：说明白「别再回答同一个问题」，而是把这件事落到方向里接着做。
  // 这是截流与「重复」的分界线：人那边已经答过一轮，机器这边要做的是接手，不是复述。
  if (item.origin === 'human' && textOf(item.humanAsk)) {
    const from = textOf(item.fromSessionId);
    return [
      `这是人自己提的具体问题（原话）：${textOf(item.humanAsk)}`,
      from && from !== textOf(item.sessionId)
        ? `它最初是在会话 ${from} 里说的 —— 那边可能已经答过一轮了，**不要把同一个问题再回答一遍**。`
        : '',
      textOf(item.conversationDigest)
        ? `那边已经答到这里（原样摘要）：\n${textOf(item.conversationDigest)}\n—— 从这段接着往下做，不要重述、不要重新调查一遍。`
        : '',
      `你要做的是把它在「${textOf(item.directionId) || '这条大方向'}」里落实：`,
      '1. 先按原话定位到具体页面 / 文件（别从零调查，省一轮）；',
      '2. 判断现在做到哪一步 —— 读代码现状，不要重述对话；',
      '3. 从当前进度接着做；做完把结论写进 conclusion，并 focus update 收敛这条；',
      '4. 做不动就把卡点写进 next / stallNote 停下，不要建选择题、不要找我要授权。',
    ]
      .filter(Boolean)
      .join('\n');
  }
  const kind = promptKindOf(item);
  if (kind === 'verify') return verifyPrompt(item);
  if (kind === 'authorize') return authorizePrompt(item);
  if (kind === 'policy') return policyPrompt(item);
  if (kind === 'decide') return decidePrompt(item);
  if (kind === 'clarify') return clarifyPrompt(item);
  return machinePrompt(item);
}

/**
 * 「重新判断」提示词，未收尾 / 已收尾两种都支持。
 * 共同点：拿它的初衷 + 过程 + 结论，去对当下的代码与文档重新判一遍，不原地复用。
 * 差别：未收尾三选一（仍按原样 / 收尾搁置 / 改写或另开）；已收尾二选一（新开 / 承认无需激活）。
 */
/**
 * 把「这条依赖的别的条目现在是什么状态」写成提示词的一段。
 * 2026-11-05 f-6 的教训：它写「等 f-101」，可 f-101 已经被空转判停（blocked），
 * 重新判断却还是照着旧文本说「在等它」—— 结论过期，人一看就觉得不合理。
 */
/** 组装失败也不能让面板塌掉：退回不带依赖状态的老版本。 */
function safeRejudgePrompt(item, board) {
  try {
    return rejudgePromptOf(item, board);
  } catch (error) {
    try {
      return rejudgePromptOf(item);
    } catch {
      return `【重新判断】${item && item.id ? item.id : ''} ${(item && item.title) || ''}`;
    }
  }
}

function dependencyLinesOf(item, board) {
  const links = Array.isArray(item && item.links) ? item.links : [];
  if (!links.length || !board) return [];
  const rows = [];
  for (const link of links) {
    const target = (board.items || []).find((row) => row.id === textOf(link && link.to));
    if (!target) continue;
    const kind = textOf(link.kind) || 'relates';
    const state = textOf(target.status) || 'open';
    const dead = state === 'done' || state === 'dropped';
    let verdict = '';
    if (kind === 'blocks' && dead) verdict = '（它已经收尾/搁置 → 不再是你的卡点，别再说「在等它」）';
    else if (kind === 'blocks' && state === 'blocked') verdict = '（它自己已受阻 → 你等的是一个停住的条目，要如实写「它受阻」或换路子）';
    rows.push(`${link.to}「${textOf(target.title).slice(0, 40)}」现在 ${state} · 关系 ${kind}${verdict}`);
  }
  return rows.length ? [`依赖项实时状态（刚读的账本，以此为准，别用旧印象）：${rows.join('；')}`] : [];
}

function rejudgePromptOf(item, board) {
  const closed = item.status === 'done' || item.status === 'dropped';
  const notes = (Array.isArray(item.notes) ? item.notes : []).slice(-3).map((note) => textOf(note.text));
  const doneSteps = (Array.isArray(item.plan) ? item.plan : [])
    .filter((step) => step.state === 'done')
    .map((step) => textOf(step.title));
  const lines = [
    closed
      ? `【重新判断】旧条目 ${item.id}「${item.title}」已收尾，别直接重开它。请结合当下的代码与文档重新判断一次：`
      : `【重新判断】在办条目 ${item.id}「${item.title}」还挂在这里，先别顺着往下做。请结合当下的代码与文档重新判断一次：`,
    `当初的初衷：${textOf(item.intent) || '（没记）'}`,
  ];
  if (closed) lines.push(`当时的收尾结论：${textOf(item.conclusion) || '（没写结论）'}`);
  else if (textOf(item.next)) lines.push(`账本上记的下一步：${textOf(item.next)}`);
  if (notes.length) lines.push(`最后的进展：${notes.join(' / ').slice(0, 300)}`);
  if (doneSteps.length) lines.push(`已完成步骤：${doneSteps.join('、').slice(0, 200)}`);
  const stallNote = item.stall && textOf(item.stall.note);
  if (stallNote) lines.push(`已知卡点：${stallNote}`);
  for (const row of dependencyLinesOf(item, board)) lines.push(row);
  lines.push('要求：');
  lines.push('1) 先读现在的代码与文档（必要时 git log），确认这条是否仍然成立、有没有被后续改动间接覆盖；');
  if (closed) {
    lines.push('2) 确实还有该做的事 → focus open 建**新条目**（标题写清这次要干什么），links 以 relates 指向旧条目；**不要 reopen 旧条目**；');
    lines.push('3) 已经没有该做的事 → 明确回「无需重新激活」并说明理由；判断不出新焦点是允许的；');
  } else {
    lines.push('2) 结论仍成立、下一步没变 → 只回一句「判断：仍按原样推进」并说明你核对了什么，**别重复堆计划**；');
    lines.push('3) 前提已经变了（做完了 / 方向错了 / 被别的方案取代）→ focus close 收尾或 focus drop 搁置，写清结论，别硬撑；');
    lines.push('4) 该做的事变了 → focus update 改写 next/plan；真变成另一件事时另开新条目并 links 指向它；');
  }
  lines.push(`${closed ? 4 : 5}) 不要为了让旧的活过来而编造工作。`);
  return lines.join('\n');
}

/**
 * 「持续推进」能不能自动跑到这条上：机器在等、结果机器看得见、不是待拍板的选择题、
 * 结论没过期、有会话可发。不满足的写明原因与分类，面板照实显示，不硬发。
 *
 * code 是停因分类，连发终点的汇总就按它分组：
 *   human / authorization / policy —— 卡在人身上（三种不同的"人"）
 *   verify —— 人要回填结果；choice —— 人要拍板；review —— 人要重审
 *   waiting —— 等前置条件（无会话、受阻）
 */
function loopState(item, now) {
  if (!item.sessionId) return { ok: false, code: 'waiting', why: '没有会话归属，发不出去' };
  if (item.status === 'blocked') return { ok: false, code: 'waiting', why: '状态是受阻' };
  const owner = (item.stall && item.stall.owner) || 'machine';
  if (owner === 'human') return { ok: false, code: 'human', why: textOf(item.stall && item.stall.note) || '等你确认或操作' };
  if (owner === 'authorization') {
    return { ok: false, code: 'authorization', why: textOf(item.stall && item.stall.note) || '机器能做，但缺你的授权' };
  }
  if (owner === 'policy') {
    return { ok: false, code: 'policy', why: textOf(item.stall && item.stall.note) || '被 AI 规则或禁区拦住' };
  }
  const verify = item.verify || {};
  if (verify.mode && verify.mode !== 'machine' && !verify.result) {
    return {
      ok: false,
      code: 'verify',
      why: verify.mode === 'blind' ? '结果机器看不见，要你回填' : '结果要你回报',
    };
  }
  if ((item.kind || 'task') === 'clarify') {
    return { ok: false, code: 'human', why: '是待澄清题：他的话还没说清 / 有冲突，等你答' };
  }
  if ((item.kind || 'task') === 'choice' && !item.decision) {
    return { ok: false, code: 'human', why: '是选择题，等你拍板' };
  }
  const state = reviewState(item, now);
  if (state.state !== 'fresh') {
    const word = { stale: '结论过期', drifted: '依据已变', missing: '依据丢失' }[state.state] || '待复核';
    return { ok: false, code: 'review', why: `${word}：先核对再自动推进` };
  }
  return { ok: true, code: 'ok', why: '机器可推进' };
}

/** 连发终点画像：谁还能被机器推进，其余的分别卡在哪种"人"身上。 */
function loopSummary(open, now) {
  const buckets = {
    eligible: [],
    human: [],
    authorization: [],
    policy: [],
    verify: [],
    review: [],
    waiting: [],
  };
  open.forEach((item) => {
    const state = loopState(item, now);
    const entry = { id: item.id, title: item.title, why: state.why };
    if (state.ok) {
      buckets.eligible.push({ id: item.id, title: item.title });
      return;
    }
    const bucket = buckets[state.code] ? state.code : 'waiting';
    buckets[bucket].push(entry);
  });
  return buckets;
}

/**
 * 节奏（v0.85）：每条焦点先归一个「调」，面板按它配色、排序、决定要不要先按住。
 * 这不是审美问题 —— 焦点台的价值是「现在看哪一条」，一次摊开一片就等于没有焦点。
 */
const LIVE_WINDOW_MS = 5 * 60 * 1000;
const BIZ_HINT_RE = /品牌|台账|货盘|预算|达播|达短|销量|投放|小红书|聚光|千帆|计划|占比|活动|渠道|数据/;
const OPS_HINT_RE = /部署|重启|服务|日志|调度|权限|令牌|网关|数据库|迁移|备份|白名单|systemd|nginx|端口/;

const TONE_LABEL = {
  attention: '等你',
  active: '正在跑',
  machine: '机器在推',
  biz: '业务',
  ops: '运维',
  idle: '非活跃',
};

function itemTone(item, now, liveAt) {
  const owner = textOf(item.stall && item.stall.owner);
  const verifyMode = textOf(item.verify && item.verify.mode);
  const kind = item.kind || 'task';
  const waiting =
    item.status === 'blocked' ||
    owner === 'human' ||
    owner === 'authorization' ||
    owner === 'policy' ||
    (verifyMode && verifyMode !== 'machine') ||
    kind === 'clarify' ||
    (kind === 'choice' && !item.decision);
  if (waiting) return 'attention';
  if (liveAt && now - liveAt < LIVE_WINDOW_MS) return 'active';
  if (item.lane === 'auto') return 'machine';
  if (now - Number(item.updatedAt || 0) > 3 * DAY_MS) return 'idle';
  const text = `${textOf(item.title)} ${textOf(item.next)} ${textOf(item.intent)}`;
  if (OPS_HINT_RE.test(text)) return 'ops';
  if (BIZ_HINT_RE.test(text)) return 'biz';
  return 'idle';
}

function panelPayload() {
  const board = loadBoard();
  const open = humanOpen(board);
  // 超级焦点（f-362）：面板与条带都按 payload 顺序渲染，所以在这里就把它排到第一位，
  // 前端只需照着画（不用各自再排一遍，避免两处排序口径漂移）。
  const superState = normalizeSuperFocus(board, Date.now());
  const superItem = superState ? open.find((item) => item.id === superState.id) : null;
  if (superItem) {
    open.splice(open.indexOf(superItem), 1);
    open.unshift(superItem);
  }
  const machine = machineOpen(board);
  const pendingItems = board.items
    .filter((item) => item.status === 'pending')
    .sort((a, b) => Number(b.parkedAt || b.updatedAt || 0) - Number(a.parkedAt || a.updatedAt || 0));
  // 缺授权的条目要能在卡片里就地改机制：先把授权项补进台账（一分钟最多补一次）。
  if (Date.now() - lastEnsureAt > 60000) {
    lastEnsureAt = Date.now();
    try {
      ensureGrantsFor(board.items.filter((item) => isOpen(item)));
    } catch {
      /* 补登记失败不影响面板 */
    }
  }
  const now = Date.now();
  const sessions = sessionIndex();
  // 一条属于哪个调 + 它的会话是不是正在动（最近的会话文件 mtime 就是「在动」的证据）。
  const toneOf = (item) => {
    const sid = textOf(item.sessionId);
    const liveAt = Number(sessions.get(sid) || 0);
    const tone = itemTone(item, now, liveAt);
    return {
      tone,
      toneLabel: TONE_LABEL[tone] || TONE_LABEL.idle,
      liveAt,
      live: Boolean(liveAt && now - liveAt < LIVE_WINDOW_MS),
    };
  };
  // 子代理投影：面板卡片上要能看见「这条活派了几路、各到哪一步」。
  // 只给最小可读形状，不把整份台账丢给前端。
  const subagentsOf = (item) =>
    Object.values((board.sched && board.sched.subagents) || {})
      .filter((entry) => entry && textOf(entry.parentItemId) === item.id)
      .sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0))
      .slice(0, 6)
      .map((entry) => ({
        id: textOf(entry.id),
        status: textOf(entry.status) || 'running',
        kind: textOf(entry.kind) || 'probe',
        task: textOf(entry.task).slice(0, 180),
        conclusion: textOf(entry.conclusion).slice(0, 200),
        startedAt: Number(entry.startedAt || 0),
        childSessionId: textOf(entry.childSessionId),
      }));
  const subagentPool = Object.values((board.sched && board.sched.subagents) || {}).filter(
    (entry) => entry && textOf(entry.status) === 'running',
  ).length;
  const graph = linkGraph(open);
  // 收尾过的条目不能从面板上凭空消失：留一份可翻的归档（最近的在前）。
  const closedItems = board.items
    .filter((item) => (item.status === 'done' || item.status === 'dropped') && item.lane !== 'auto')
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  return {
    // 超级焦点：唯一一条、永远排最前；by=human 时机器不换（f-362）。
    superFocus: superState
      ? {
          id: superState.id,
          by: superState.by,
          auto: superState.by !== 'human',
          reason: textOf(superState.reason),
          at: Number(superState.at || 0),
          // 摘要也要给：超级焦点可能是机机条目，那种情况下它不在下面的 open 列表里，
          // 前端光靠 open 找不到它（2026-11-07 单测踩到）。
          item: (() => {
            const found = (Array.isArray(board.items) ? board.items : []).find((entry) => entry.id === superState.id);
            if (!found) return null;
            return {
              id: found.id,
              title: textOf(found.title),
              status: textOf(found.status),
              lane: textOf(found.lane) || '',
              next: textOf(found.next).slice(0, 240),
              stallNote: found.stall && typeof found.stall === 'object' ? textOf(found.stall.note).slice(0, 240) : '',
            };
          })(),
        }
      : null,
    counts: {
      open: open.length,
      doing: open.filter((item) => item.status === 'doing').length,
      blocked: open.filter((item) => item.status === 'blocked').length,
      closed: closedItems.length,
      machine: machine.length,
      subagentRunning: subagentPool,
      total: board.items.length,
      // 按调计数：面板顶上那一排色块就是它（先看哪一类，由人自己定节奏）。
      tone: open.reduce((acc, item) => {
        const tone = toneOf(item).tone;
        acc[tone] = Number(acc[tone] || 0) + 1;
        return acc;
      }, {}),
    },
    closed: closedItems.slice(0, 30).map((item) => ({
      id: item.id,
      title: item.title,
      status: item.status,
      kind: item.kind || 'task',
      conclusion: textOf(item.conclusion).slice(0, 400),
      artifacts: Array.isArray(item.artifacts) ? item.artifacts.length : 0,
      updatedAt: Number(item.updatedAt || 0),
      sessionId: item.sessionId || '',
      // 收尾的东西不"重开"，要"重新判断"：拿当初的初衷/过程/结论去对现在的代码与文档。
      rejudgePrompt: safeRejudgePrompt(item, board),
    })),
    // 待定：人类的不确定想法 / 需求 / 搁置的焦点 —— 不参与自动调度，也不算收尾。
    pending: pendingItems.map((item) => ({
      id: item.id,
      title: item.title,
      kind: item.kind || 'task',
      intent: textOf(item.intent).slice(0, 300),
      next: textOf(item.next).slice(0, 300),
      parkReason: textOf(item.parkReason).slice(0, 300),
      parkedAt: Number(item.parkedAt || item.updatedAt || 0),
      sessionId: item.sessionId || '',
    })),
    open: open.slice(0, 60).map((item) => {
      const notes = Array.isArray(item.notes) ? item.notes : [];
      const latest = notes.length ? notes[notes.length - 1] : null;
      const state = reviewState(item, now);
      // 主焦点：把「同一件事散在多个对话」收成父子两层，子焦点各自保留出处。
      const children = open.filter((entry) => entry.parentId && entry.parentId === item.id);
      const newestChild = children
        .slice()
        .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))[0];
      return {
        id: item.id,
        title: item.title,
        // 调（tone）：等你 / 正在跑 / 机器在推 / 业务 / 运维 / 非活跃 —— 面板按它配色与排序。
        ...toneOf(item),
        status: item.status,
        next: textOf(item.next),
        conclusion: textOf(item.conclusion),
        lastNote: textOf(latest && latest.text).slice(0, 200),
        notes: notes.length,
        intent: textOf(item.intent).slice(0, 300),
        plan: (Array.isArray(item.plan) ? item.plan : []).map((step) => ({
          title: step.title,
          state: step.state,
          note: textOf(step.note),
        })),
        progress: planProgress(item.plan),
        links: Array.isArray(item.links) ? item.links : [],
        inbound: graph.inbound[item.id] || [],
        // 调度刻度：这条是不是正在队列里、等了多久、下一轮什么时候（f-97）。
        sched: (() => {
          const cfgSched = board.sched && typeof board.sched === 'object' ? board.sched : {};
          const job = (Array.isArray(cfgSched.jobs) ? cfgSched.jobs : []).find((row) => row && row.itemId === item.id);
          const run = (cfgSched.runs && cfgSched.runs[item.id]) || null;
          const nextAt = Number((run && run.autoNextAt) || 0);
          return {
            queued: Boolean(job),
            priority: Boolean(job && job.priority),
            waitedSec: job && job.at ? Math.max(0, Math.round((now - Number(job.at)) / 1000)) : 0,
            nextRoundInSec: nextAt ? Math.max(0, Math.round((nextAt - now) / 1000)) : 0,
          };
        })(),
        kind: item.kind || 'task',
        // 澄清题：逐条列出「哪句话有问题 / 和什么冲突 / 要他答什么」。
        issues: (Array.isArray(item.issues) ? item.issues : []).map((issue) => ({
          kind: ISSUE_KINDS.has(issue.kind) ? issue.kind : 'vague',
          label: ISSUE_LABEL[issue.kind] || ISSUE_LABEL.vague,
          point: textOf(issue.point),
          evidence: textOf(issue.evidence),
          ask: textOf(issue.ask),
        })),
        issueCount: Array.isArray(item.issues) ? item.issues.length : 0,
        stall: item.stall || null,
        verify: item.verify || { mode: 'machine', checklist: [], result: null },
        // 老条目没有 executor 字段，输出时补默认值，面板才不会显示空标签。
        options: (Array.isArray(item.options) ? item.options : []).map((option) => ({
          ...option,
          executor: EXECUTORS.has(textOf(option.executor)) ? option.executor : 'machine',
        })),
        decision: item.decision || null,
        preference:
          Array.isArray(item.options) && item.options.length > 0 ? preference(board, item) : null,
        artifacts: Array.isArray(item.artifacts) ? item.artifacts.length : 0,
        artifactList: [...new Set(shortList(item.artifacts))].slice(0, 4),
        review: state.state,
        reviewDays: state.days,
        reviewChanged: state.changed.slice(0, 3),
        reviewedAt: Number((item.review && item.review.at) || 0),
        sessionId: item.sessionId || '',
        // 这条活派了几路子代理、各到哪一步（面板卡片上直接可见）。
        subagents: subagentsOf(item),
        // 主焦点没有自己的对话上下文：默认发到「最近一次提到它的那个子焦点」的会话。
        sendSessionId: newestChild && newestChild.sessionId ? newestChild.sessionId : item.sessionId || '',
        parentId: item.parentId || '',
        // 授权被卡住的条目：指向「授权台」里对应的那条记录，面板内可直接改机制。
        grantCategory: item.grantCategory || '',
        // 这条要动的权限项（显式声明优先，没声明就按措辞认）——卡片里按它渲染就地授权控件。
        grantCategories: grantCategoriesOf(item),
        source: item.source || '',
        // 人提的方向内问题：在焦点页要标清「已被哪条方向收录、机器在推、你可直接插手」。
        origin: textOf(item.origin) || 'machine',
        directionId: textOf(item.directionId),
        intakeVia: textOf(item.intakeVia),
        humanAsk: textOf(item.humanAsk).slice(0, 600),
        // 提炼出的那一段（一句话可能好几个需求，只有这段归这条方向）+ 对话那边已答到哪。
        demand: textOf(item.demand).slice(0, 300),
        conversationDigest: textOf(item.conversationDigest).slice(0, 400),
        // 会话变动检测（v0.61）：不再「对话动过就算」，只看最近一条 AI 回答是否命中本条。
        sessionChangedAt: Number((sessionIndex().get(textOf(item.sendSessionId || item.sessionId)) || 0)),
        lastJudgeAt: Number(item.lastJudgeAt || 0),
        answerScan: (board.sched && board.sched.seen && board.sched.seen[item.id]) || null,
        needsRejudge: Boolean(
          board.sched &&
            board.sched.seen &&
            board.sched.seen[item.id] &&
            board.sched.seen[item.id].matched &&
            Number(board.sched.seen[item.id].seq || 0) > 0 &&
            Number(board.sched.seen[item.id].at || 0) > Number(item.lastJudgeAt || 0),
        ),
        // 未收尾的条目也能「重新判断」（对当下的代码与文档再判一次）。
        rejudgePrompt: safeRejudgePrompt(item, board),
        childCount: children.length,
        children: children
          .slice()
          .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
          .slice(0, 12)
          .map((child) => ({
            id: child.id,
            title: child.title,
            status: child.status,
            next: textOf(child.next).slice(0, 120),
            sessionId: child.sessionId || '',
            updatedAt: Number(child.updatedAt || 0),
          })),
        updatedAt: Number(item.updatedAt || 0),
        rounds: Number(item.rounds || 0),
        lastRoundAt: Number(item.lastRoundAt || 0),
        idleRounds: Number(item.idleRounds || 0),
        roundLog: (Array.isArray(item.roundLog) ? item.roundLog : []).slice(-3).map((entry) => ({
          at: Number(entry.at || 0),
          round: Number(entry.round || 0),
          changed: entry.changed !== false,
          note: textOf(entry.note),
        })),
        // 「持续推进」用：能不能自动把下一轮发进去，不能的话卡在哪。
        loop: loopState(
          {
            ...item,
            sessionId: (newestChild && newestChild.sessionId) || item.sessionId || '',
          },
          now,
        ),
        // 面板可直接发出去的提示词：默认稿由 Host 生成，面板改了就按改后的发。
        resumePrompt: resumePromptOf(item),
        // 在等人的条目：两个现成提示词框（我做完了 / 我另有想法），人挑一个填完发回。
        humanPrompts: humanReplyPrompts(item),
        sent: item.sent
          ? {
              at: Number(item.sent.at || 0),
              chars: textOf(item.sent.prompt).length,
              sessionId: textOf(item.sent.sessionId),
            }
          : null,
      };
    }),
    // 机机：大方向派出来的活，单独一页；只给最小可读形状 + 「这台机器干了什么」的全过程线索。
    machine: machine.map((item) => {
      const notes = Array.isArray(item.notes) ? item.notes : [];
      const run = (board.sched && board.sched.runs && board.sched.runs[item.id]) || {};
      // 最后一轮的回答：从这条会话的成稿回答里取（有缓存，不会每条都重解）。
      let lastAnswer = '';
      try {
        const answers = transcriptAnswers(item.sessionId);
        if (answers.length) lastAnswer = textOf(answers[answers.length - 1].text).slice(0, 400);
      } catch {
        lastAnswer = '';
      }
      return {
        id: item.id,
        title: item.title,
        status: item.status,
        directionId: item.directionId || '',
        // 人提的活要认得出：机机页会把它们置顶并换一种写法呈现。
        origin: textOf(item.origin) || 'machine',
        humanAsk: textOf(item.humanAsk).slice(0, 600),
        intakeVia: textOf(item.intakeVia),
        stallNote: textOf(item.stallNote).slice(0, 160),
        next: textOf(item.next).slice(0, 200),
        progress: planProgress(item.plan),
        rounds: Number(run.autoRounds || 0),
        loop: loopState(item, now),
        updatedAt: Number(item.updatedAt || 0),
        sessionId: item.sessionId || '',
        // 每一轮的时间/结果/附注 —— 卡片里能直接展开看。
        runLog: (Array.isArray(run.log) ? run.log : []).slice(-12),
        lastAnswer,
        resumePrompt: resumePromptOf(item),
        lastNote: textOf(notes.length ? notes[notes.length - 1].text : '').slice(0, 160),
        subagents: subagentsOf(item),
      };
    }),
    // 经验：踩过的坑 / 定下的做法，攒够了可以升级成真正的 skill。
    lessons: normalizeLessons(board.lessons),
    // 工具：CLI / MCP / 脚本 / 插件自带能力的留档（只登记怎么用，不负责执行）。
    tools: normalizeTools(board.tools),
    // 凭证索引：自动从 env 文件里发现的名字（只有名字，没有值）。
    secretIndex: Array.isArray(board.secretIndex) ? board.secretIndex : [],
    // 大方向：人类留档的目标 + 运作时间；到点自动发起一轮「调查 → 列计划 → 落焦点」。
    directions: publicDirections(board, now),
    // 每日汇报：成功 / 失败 / 受阻统计 + 障碍点 + 建议（全从账本事实算，不编数）。
    dirBrief: directionReport(board, now),
    // 调度总开关的只读摘要（面板要告诉人「大方向为什么没触发」）。
    sched: (() => {
      const raw = board.sched && typeof board.sched === 'object' ? board.sched : {};
      const jobs = Array.isArray(raw.jobs) ? raw.jobs : [];
      return {
        enabled: raw.enabled !== false,
        jobs: jobs.length,
        directionJobs: jobs.filter((job) => job && job.kind === 'direction').length,
        lastTick: Number(raw.lastTick || 0),
      };
    })(),
    // f-785：因果链要能同时看到「执行中」和「已收尾」—— 旧 payload 只放 open，链一跨到已收尾就断。
    // 现在：open 节点 + 与它们有 parent/links 关系的节点（含已收尾），边除了 linkGraph 的，
    // 再补一条「子项 → 主焦点」的 parent 边（parentId 是最常用、也最不容易断的那种关系）。
    graph: (() => {
      // f-786：边从整本账来（links + parentId 两种写法），不只从「人车道 open」的 linkGraph 来。
      const edges = chainEdges(board, graph.edges);
      const items = Array.isArray(board.items) ? board.items : [];
      const byId = new Map(items.map((item) => [item.id, item]));
      // f-785：open 只含「人车道」的条目；机机条目在 board.machine 里，不是另一个宇宙 ——
      // 因果链要按「整本账还在跑的」来算，否则机机那条链永远进不来。
      const liveIds = new Set(
        items.filter((item) => ['open', 'doing', 'blocked', 'pending'].includes(textOf(item.status))).map((item) => item.id),
      );
      const openIds = liveIds;
      // f-785（望月 2026-11-08）：因果链的第一条往往就是人发起的需求。
      // 所以 parent 边不只从 open 条目上取 —— 整条链全收尾时也要留下来，
      // 否则「人发起的主线」会在收尾之后从链里消失，人就再也拎不住它。
      for (const item of items) {
        const parentId = textOf(item.parentId);
        if (!parentId || !byId.has(parentId)) continue;
        if (edges.some((edge) => edge.from === parentId && edge.to === item.id)) continue;
        edges.push({ from: parentId, to: item.id, kind: 'parent' });
      }
      const keep = new Set(openIds);
      for (const edge of edges) {
        if (openIds.has(edge.from) || openIds.has(edge.to)) {
          keep.add(edge.from);
          keep.add(edge.to);
        }
      }
      // 人发起的链：把它的整条 lineage 一起带上，哪怕全收尾 —— 机器不许把它藏掉。
      for (const id of [...keep]) {
        const item = byId.get(id);
        if (!item || textOf(item.origin) !== 'human') continue;
        for (const edge of edges) {
          if (edge.from === id || edge.to === id) {
            keep.add(edge.from);
            keep.add(edge.to);
          }
        }
      }
      const nodes = [...keep]
        .map((id) => byId.get(id))
        .filter(Boolean)
        .map((item) => chainNodeOf(item))
        .slice(0, 160);
      // 人手动隐藏的链（只有面板上那个按钮会写它；机器永远不写）。
      const hiddenChains = Array.isArray(board.hiddenChains) ? board.hiddenChains.map((row) => textOf(row)).filter(Boolean) : [];
      return { nodes, edges, hiddenChains };
    })(),
    // 连发终点画像：eligible 是还能自动跑的；其余按「卡在哪种人身上」分组。
    loop: (() => {
      const buckets = loopSummary(open, now);
      return {
        eligible: buckets.eligible,
        blockers: {
          human: buckets.human,
          authorization: buckets.authorization,
          policy: buckets.policy,
          verify: buckets.verify,
          review: buckets.review,
          waiting: buckets.waiting,
        },
        state: board.loop || null,
      };
    })(),
    outline: (() => {
      const outline = loadOutline();
      return outline ? { path: outline.path, chars: outline.chars } : null;
    })(),
  };
}

function boardRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
  try {
    return sendJson(res, 200, panelPayload());
  } catch (error) {
    // 面板整块塌掉时把真实原因吐出来，别让人对着 400 猜。
    return sendJson(res, 500, { error: String((error && error.message) || error), stack: String((error && error.stack) || '').slice(0, 900) });
  }
}

/**
 * f-278：提示词预算的只读镜像（面板与巡航脚本读同一份，别各自再算一遍）。
 * 固定注入各段 + 每个方向的派活 prompt：实际来自 durable 存储，期望用当前 compose 现算。
 */
function budgetRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
  try {
    const board = loadBoard();
    const outline = loadOutline();
    const segments = [
      { key: 'rules', label: '规则段', chars: RULES_COMPACT.split('望月').join(OWNER).length },
      { key: 'outline', label: '大纲 + 信条', chars: String(outlineDigest(outline) || '').length },
      { key: 'open-items', label: '未收尾清单', chars: String(digest(board) || '').length },
      { key: 'grants', label: '授权摘要', chars: String(grantsDigest() || '').length },
      { key: 'lessons', label: '经验标题', chars: String(lessonDigest(board) || '').length },
      { key: 'tools', label: '工具留档', chars: String(toolDigest(board) || '').length },
    ];
    const store = readScheduleStore();
    const tasks = store && store.tables && store.tables.tasks ? store.tables.tasks : {};
    const promptOf = (id) => {
      const entry = id ? tasks[id] : null;
      return entry && entry.record ? String(entry.record.prompt || '') : '';
    };
    const directions = normalizeDirections(board.directions)
      .filter((dir) => dir && dir.id)
      .map((dir) => {
        const want = composeDirectionPrompt(dir, Date.now(), { compact: true });
        const have = promptOf(dir.nativeScheduleId);
        const brief = String(dir.prompt || '').replace(/\s+/g, ' ').trim();
        return {
          id: dir.id,
          title: dir.title,
          status: dir.status,
          nativeScheduleId: dir.nativeScheduleId || '',
          haveChars: have.length,
          wantChars: want.length,
          briefChars: brief.length,
          fixedChars: Math.max(0, want.length - brief.length),
          legacy: have.includes('共 15 条 · 一次性全给'),
          stale: Boolean(dir.nativeScheduleId) && nativePromptNeedsRefresh(dir, { prompt: have }, want),
        };
      });
    return sendJson(res, 200, {
      at: Date.now(),
      injection: { total: segments.reduce((sum, seg) => sum + seg.chars, 0), segments },
      directions,
      fixedMax: directions.reduce((max, dir) => Math.max(max, dir.fixedChars), 0),
      stale: directions.filter((dir) => dir.stale).map((dir) => dir.id),
    });
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error) });
  }
}

/**
 * 连发状态的落盘点。条目级状态走 /item；「整条连发跑没跑完、停在哪、为什么停」
 * 属于账本级，单独一条路，F5 之后也能读到。
 */
async function loopRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const board = loadBoard();
  board.loop = {
    on: Boolean(body && body.on),
    round: Number((body && body.round) || 0),
    max: Number((body && body.max) || 0),
    stopKind: textOf(body && body.stopKind),
    stopWhy: textOf(body && body.stopWhy).slice(0, 400),
    itemId: textOf(body && body.itemId),
    at: Date.now(),
  };
  saveBoard(board);
  return sendJson(res, 200, panelPayload());
}

async function itemRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const board = loadBoard();
  const item = findItem(board, body && body.id);
  if (!item) return sendJson(res, 404, { error: 'unknown item' });
  const status = textOf(body.status);
  if (status === 'super') {
    // f-362：面板上人工指定「超级焦点」——人工指定后机器不再替换，直到它收尾。
    board.superFocus = { id: item.id, by: 'human', at: Date.now(), auto: false, reason: '面板上人工指定' };
    logAction(board, 'human', 'super-focus', { id: item.id, by: 'human' });
  } else if (status === 'unsuper') {
    board.superFocus = null;
    normalizeSuperFocus(board, Date.now());
    logAction(board, 'human', 'super-focus', { id: item.id, by: 'machine', released: true });
  } else if (status === 'pending') {
    item.status = 'pending';
    item.parkedAt = Date.now();
    item.parkReason = textOf(body.reason) || item.parkReason || '';
    item.next = textOf(body.next) || item.next || '';
  } else if (status === 'done') {
    item.status = 'done';
    const next = textOf(body.conclusion) || item.conclusion || '';
    if (next) recordCorrection(board, item, next, Date.now());
    item.conclusion = next;
    item.next = '';
  } else if (status === 'review') {
    applyReview(item, Date.now(), body.base);
  } else if (status === 'fill') {
    recordFill(item, body, Date.now());
  } else if (status === 'decide') {
    const options = Array.isArray(item.options) ? item.options : [];
    const chosen = matchOption(options, body.optionId);
    if (!chosen) return sendJson(res, 400, { error: 'unknown option', id: item.id });
    recordChoice(board, item, chosen, Boolean(body.auto), Date.now(), '在焦点台面板上点选');
  } else if (status === 'drop') {
    item.status = 'dropped';
    const next = textOf(body.conclusion) || item.conclusion || '';
    if (next) recordCorrection(board, item, next, Date.now());
    item.conclusion = next;
    item.next = '';
  } else if (body.lane !== undefined) {
    // 车道切换：叫停一条机机条目、或把机器卡死的活收回人工。
    item.lane = textOf(body.lane) === 'auto' ? 'auto' : '';
    if (body.direction !== undefined) item.directionId = textOf(body.direction).slice(0, 20);
    item.updatedAt = Date.now();
  } else if (status === 'ensure-session') {
    // 没有会话归属的条目（多半是自动扫描建的：superassets 未提交改动这类）以前只能干看着 ——
    // 「重新判断」「发到会话」都要求有会话。这里给它**默认新起一个对话**（望月 2026-11-05 定），
    // 用阵列工作区当 cwd（属主是自己，shell 起得来），并把会话记回条目。
    if (!textOf(item.sessionId)) {
      const controller = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('sessionController') : null;
      if (!controller || typeof controller.create !== 'function') {
        return sendJson(res, 400, { error: '宿主没有 sessionController（插件没重载？）' });
      }
      const ws = candidateWorkspaces()[0];
      const cwd = (ws && ws.path) || configText('arrayRoot') || process.cwd();
      let sessionId = '';
      try {
        const ensurePreset = machinePresetOf(board, item, null);
        const created = await controller.create(ensurePreset ? { cwd, agentPreset: ensurePreset } : { cwd });
        sessionId = textOf(created && created.sessionId);
      } catch (error) {
        return sendJson(res, 400, { error: `新起会话失败：${String((error && error.message) || error)}` });
      }
      if (!sessionId) return sendJson(res, 400, { error: '宿主没建出会话' });
      markMachineSession(sessionId, { origin: 'item', directionId: textOf(item.directionId) });
      item.sessionId = sessionId;
      item.sessionCwd = cwd;
      item.updatedAt = Date.now();
      logAction(board, 'human', 'item-session-created', { itemId: item.id, sessionId, cwd });
    }
  } else if (status === 'nudge') {
    // 宿主自己把「重新判断」发进这条的会话：客户端插件那半边不在了也能用
    // （/focus-board/ui 这一页就是为这种情况准备的）。
    const controller = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('sessionController') : null;
    if (!controller || typeof controller.prompt !== 'function') {
      return sendJson(res, 400, { error: '宿主没有 sessionController（插件没重载？）' });
    }
    let sid = textOf(item.sessionId);
    if (!sid) {
      const dirs0 = normalizeDirections(board.directions);
      const dir0 = dirs0.find((entry) => entry.id === textOf(item.directionId));
      try {
        sid = dir0 ? await ensureDirectionSession(controller, board, dir0) : '';
        if (!sid && typeof controller.create === 'function') {
          const ws = candidateWorkspaces()[0];
          const nudgeCwd = (ws && ws.path) || configText('arrayRoot') || process.cwd();
          const nudgePreset = machinePresetOf(board, item, dir0);
          const created = await controller.create(nudgePreset ? { cwd: nudgeCwd, agentPreset: nudgePreset } : { cwd: nudgeCwd });
          sid = textOf(created && created.sessionId);
        }
      } catch (error) {
        sid = '';
      }
      if (!sid) return sendJson(res, 400, { error: '没能建出会话' });
      item.sessionId = sid;
    }
    try {
      const accepted = await controller.prompt(
        {
          requestId: `fb-nudge-${item.id}-${Date.now()}`,
          sessionId: sid,
          mode: 'queue',
          content: [{ type: 'text', text: safeRejudgePrompt(item, board) }],
        },
        new AbortController().signal,
      );
      if (!accepted || accepted.accepted !== true) throw new Error('会话没有接收');
    } catch (error) {
      return sendJson(res, 400, { error: `发不出去：${String((error && error.message) || error)}` });
    }
    item.lastJudgeAt = Date.now();
    logAction(board, 'human', 'item-nudge', { itemId: item.id, sessionId: sid });
  } else if (status === 'sent') {
    // 面板把提示词直接发进了会话：留一份「确实发过什么、发到哪」的证据。
    item.sent = {
      at: Date.now(),
      prompt: textOf(body.prompt).slice(0, 2000),
      sessionId: textOf(body.sessionId) || item.sessionId || '',
    };
    // 也是「插件发过问」的时间依据：回答检测靠它认出自己催出来的回答。
    item.lastPluginSendAt = item.sent.at;
  } else if (status === 'round') {
    // 「持续推进」跑完一轮：记轮次、时间，以及这一轮到底有没有把条目往前推。
    // 纯记事实，不动复核基线（基线要不要重建由这轮干的活决定，机器不替它作证）。
    item.rounds = Number(item.rounds || 0) + 1;
    item.lastRoundAt = Date.now();
    const changed = body.changed !== false;
    item.idleRounds = changed ? 0 : Number(item.idleRounds || 0) + 1;
    const roundLog = Array.isArray(item.roundLog) ? item.roundLog : [];
    roundLog.push({
      at: item.lastRoundAt,
      round: item.rounds,
      changed,
      note: textOf(body.note).slice(0, 200),
    });
    while (roundLog.length > 6) roundLog.shift();
    item.roundLog = roundLog;
  } else if (status && ALL_STATUSES.has(status)) {
    const prevStatus = item.status;
    // 从「已收尾」重开：结论留着会让人以为已经做完，动之前先清空。
    if ((item.status === 'done' || item.status === 'dropped') && (status === 'open' || status === 'doing')) {
      item.reopenedFrom = item.status;
      item.conclusion = '';
    }
    item.status = status;
    // f-139：面板上重开机器条目同样要清 idle 代次（同一个坑的两条入口）。
    if (
      item.lane === 'auto' &&
      (status === 'open' || status === 'doing') &&
      prevStatus !== 'open' &&
      prevStatus !== 'doing'
    ) {
      rearmMachineRun(board, item, Date.now(), { reason: 'panel-reopen' });
    }
  }
  const next = textOf(body.next);
  if (next) item.next = next.slice(0, 400);
  // 客户端发过「重新判断」后回写这个时间戳；以前这条路由把它悄悄丢了，去重只能靠代次。
  if (body.lastJudgeAt !== undefined) item.lastJudgeAt = Number(body.lastJudgeAt) || Date.now();
  touch(item);
  saveBoard(board);
  return sendJson(res, 200, panelPayload());
}

/* ------------------------------------------------------------------ */
/* Diagnostics: how far did the browser half actually get? A dock entry */
/* that throws during render is abdicated silently (occupant inactive, */
/* nothing visible, no error channel), so the client posts breadcrumbs */
/* here and `curl /focus-board/diag` tells us module-loaded → first-    */
/* render → render-error.                                               */
/* ------------------------------------------------------------------ */

const diagEvents = [];

/* ------------------------------------------------------------------ */
/* 宿主自带的极简面板（v0.88）：/focus-board/ui                          */
/*                                                                     */
/* 为什么要有：客户端插件那一半在某些情况下会整块不注册（2026-11-05 望月  */
/* 重启后焦点台消失），而宿主这一半一直健康。所以再给一条**不依赖客户端**  */
/* 的入口：任何浏览器/窗口打开 http://127.0.0.1:<port>/focus-board/ui 就能  */
/* 看到同一份账本，并能点「重新判断」（由宿主直接发进那条会话）。          */
/* ------------------------------------------------------------------ */

function boardUiHtml() {
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>焦点台 · 宿主面板</title><style>',
    'body{margin:0;background:#17181c;color:#e6e7ea;font:13px/1.5 -apple-system,Segoe UI,Microsoft YaHei,sans-serif}',
    'header{padding:14px 18px;border-bottom:1px solid #2a2c33;display:flex;gap:14px;align-items:baseline;flex-wrap:wrap}',
    'h1{font-size:16px;margin:0}p{margin:0;color:#9aa0aa}',
    'main{padding:12px 18px;display:flex;flex-direction:column;gap:8px}',
    '.card{border:1px solid #2a2c33;border-left-width:3px;border-radius:8px;padding:9px 12px;display:flex;flex-direction:column;gap:5px;background:#1e2026}',
    '.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.id{color:#9aa0aa;font-variant-numeric:tabular-nums}',
    '.title{font-weight:600}.chip{font-size:11px;padding:0 7px;border-radius:999px;border:1px solid currentColor}',
    '.next{color:#c8ccd4}.muted{color:#9aa0aa;font-size:11px}',
    'button{font:inherit;font-size:12px;padding:3px 10px;border-radius:6px;border:1px solid #3a3d46;background:#23252c;color:#e6e7ea;cursor:pointer}',
    'button:hover{border-color:#5a6070}button:disabled{opacity:.5;cursor:default}',
    'footer{padding:10px 18px;color:#7a808a;font-size:11px}',
    '</style></head><body>',
    '<header><h1>焦点台</h1><p id="sum">载入中…</p>',
    '<button id="refresh">刷新</button>',
    // f-252：大方向的总开关（安静窗口）。点一下机器全停、原生定时任务一起挂起；
    // 再点一下恢复。宿主没重载时按钮会直接报原因，不静默。
    '<button id="pauseToggle" style="border-color:#c98a1a">⏸ 安静窗口</button>',
    '<span id="pauseState" class="muted"></span></header>',
    '<main id="list"></main>',
    '<main id="mirror"></main>',
    '<h2 style="font-size:13px;margin:14px 0 6px;color:#9aa0aa">运维调度（控制台）</h2>',
    '<main id="ops"></main>',
    '<footer>宿主自带的只读清单 + 「重新判断」（由宿主发进该条会话）。完整功能在客户端面板；这一页不依赖客户端插件。</footer>',
    '<script>',
    "var TONE={attention:'#e0736a',active:'#5b8cff',machine:'#8b7cf6',biz:'#3f9c6a',ops:'#c98a1a',idle:'#7a808a'};",
    '(function(){',
    '  var btn = document.getElementById("pauseToggle");',
    '  var state = document.getElementById("pauseState");',
    '  var API = location.pathname.replace(/\\/ui$/, "");',
    '  var enabled = true;',
    '  function paint(data){',
    '    var cfg = (data && data.cfg) || {};',
    '    var q = (data && data.queue) || {};',
    '    enabled = cfg.enabled !== false;',
    '    btn.textContent = enabled ? "⏸ 安静窗口（暂停机器）" : "▶ 恢复派单";',
    '    btn.style.borderColor = enabled ? "#c98a1a" : "#3f9c6a";',
    '    var pending = Number(q.pending || 0);',
    '    if (enabled) state.textContent = "机器将继续派单" + (pending ? "（在途 " + pending + " 个）" : "");',
    '    else state.textContent = q.drainReady',
    '      ? "机器全停 · 队列已空，可以重启/关机"',
    '      : "机器全停 · 还有 " + pending + " 个在跑来着，等它跑完再关";',
    '  }',
    '  function load(){ fetch(API + "/sched").then(function(r){ return r.json(); }).then(paint).catch(function(e){ state.textContent = "读状态失败：" + e.message; }); }',
    '  btn.addEventListener("click", function(){',
    '    btn.disabled = true;',
    '    fetch(API + "/sched", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: !enabled }) })',
    '      .then(function(r){ return r.json().then(function(j){ return { ok: r.ok, body: j }; }); })',
    '      .then(function(res){',
    '        if (!res.ok) { state.textContent = "切换失败：" + ((res.body && res.body.error) || "未知原因"); return; }',
    '        if (res.body && res.body.native && res.body.native.ok === false) {',
    '          state.textContent = "焦点台已切换，但原生定时任务没停干净：" + JSON.stringify(res.body.native.failed || []).slice(0, 120);',
    '        }',
    '        return fetch(API + "/sched").then(function(r){ return r.json(); }).then(paint);',
    '      })',
    '      .catch(function(e){ state.textContent = "切换失败：" + e.message; })',
    '      .then(function(){ btn.disabled = false; });',
    '  });',
    '  load(); setInterval(load, 15000);',
    '})();',
    "var LABEL={attention:'等你',active:'正在跑',machine:'机器在推',biz:'业务',ops:'运维',idle:'非活跃'};",
    "function el(tag,cls,text){var n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=text;return n}",
    '  function mirrorSection(title, head, rows){',
    '    var box = document.createElement("details");',
    '    box.open = false;',
    '    var sum = document.createElement("summary");',
    '    sum.textContent = title + "（" + rows.length + "）";',
    '    sum.style.cursor = "pointer";',
    '    sum.style.fontWeight = "600";',
    '    box.appendChild(sum);',
    '    var table = document.createElement("table");',
    '    table.style.width = "100%";',
    '    table.style.borderCollapse = "collapse";',
    '    table.style.marginTop = "6px";',
    '    var tr = document.createElement("tr");',
    '    head.forEach(function(t){',
    '      var th = document.createElement("th");',
    '      th.textContent = t;',
    '      th.style.cssText = "text-align:left;font-size:11px;color:#9aa0aa;padding:2px 6px";',
    '      tr.appendChild(th);',
    '    });',
    '    table.appendChild(tr);',
    '    rows.forEach(function(cells){',
    '      var r = document.createElement("tr");',
    '      cells.forEach(function(v){',
    '        var td = document.createElement("td");',
    '        td.textContent = v;',
    '        td.style.cssText = "padding:2px 6px;font-size:12px;border-top:1px solid #2a2c33";',
    '        r.appendChild(td);',
    '      });',
    '      table.appendChild(r);',
    '    });',
    '    box.appendChild(table);',
    '    return box;',
    '  }',
    '  function renderMirror(m){',
    '    var host = document.getElementById("mirror");',
    '    if (!host) return;',
    '    host.textContent = "";',
    '    var lessons = (m.lessons || []).slice().sort(function(a, b){ return (b.updatedAt || 0) - (a.updatedAt || 0); }).slice(0, 40);',
    '    host.appendChild(mirrorSection("经验板（机器自己采纳/升级/退役）", ["id", "状态", "命中", "标题", "skill"], lessons.map(function(l){ return [l.id, l.status, String(l.hits || 0), l.title, l.promoted ? "已升级" : "—"]; })));',
    '    var tools = m.tools || [];',
    '    host.appendChild(mirrorSection("工具台账（异常自动退役）", ["id", "名字", "类型", "状态", "缺次数"], tools.map(function(t){ return [t.id, t.name, t.kind, t.status, String(t.missing || 0)]; })));',
    '    var grants = m.grants || [];',
    '    host.appendChild(mirrorSection("授权台账（值与机制只有人能改）", ["id", "类别", "机制", "到期", "范围"], grants.map(function(g){ return [g.id, g.category || "—", g.mode, g.expiresAt ? new Date(g.expiresAt).toLocaleString("zh-CN") : "永久", (g.scope || []).join("/") || "—"]; })));',
    '  }',
    'function renderOps(o){',
    '  var host = document.getElementById("ops");',
    '  if (!host) return;',
    '  host.textContent = "";',
    '  var card = document.createElement("div");',
    '  card.className = "card";',
    '  var head = document.createElement("div");',
    '  head.className = "row";',
    '  head.textContent = "总闸 " + (o.enabled ? "开" : "关") + " · 执行器 " + (o.executor === "not-ready" ? "未就绪（supertune 侧 f-104）" : "就绪");',
    '  card.appendChild(head);',
    '  (o.targets || []).forEach(function(t){',
    '    var p = t.probe || {};',
    '    var line = document.createElement("div");',
    '    line.className = "muted";',
    '    line.textContent = t.name + " — " + (p.ok ? ("可达 " + p.ms + "ms") : ("不可达 " + (p.error || p.status || "")));',
    '    card.appendChild(line);',
    '  });',
    '  (o.plans || []).forEach(function(pl){',
    '    var row = document.createElement("div");',
    '    row.className = "next";',
    '    row.textContent = (pl.runnable ? "可跑" : "等：" + pl.blockedBy) + " · " + pl.kind + " @ " + pl.window + " · " + pl.title;',
    '    card.appendChild(row);',
    '  });',
    '  if (!(o.plans || []).length) {',
    '    var empty = document.createElement("div");',
    '    empty.className = "muted";',
    '    empty.textContent = "还没有计划：计划表归 supertune（ops_plan），这里等它上线后只读展示。";',
    '    card.appendChild(empty);',
    '  }',
    '  host.appendChild(card);',
    '}',
    'function load(){',
    "  fetch('board').then(function(r){return r.json()}).then(render).catch(function(e){",
    "    document.getElementById('sum').textContent='读不到账本：'+e;});",
    "  fetch('mirror').then(function(r){return r.json()}).then(renderMirror).catch(function(){});",
    "  fetch('ops').then(function(r){return r.json()}).then(renderOps).catch(function(){});",
    '}',
    'function render(b){',
    '  var open=b.open||[];var tone=(b.counts&&b.counts.tone)||{};',
    "  document.getElementById('sum').textContent=open.length+' 项未收尾 · '+Object.keys(tone).map(function(k){return (LABEL[k]||k)+' '+tone[k]}).join(' · ');",
    "  var list=document.getElementById('list');list.textContent='';",
    '  open.forEach(function(it){',
    "    var c=el('div','card');c.style.borderLeftColor=TONE[it.tone]||TONE.idle;",
    "    var row=el('div','row');row.appendChild(el('span','id',it.id));",
    "    var chip=el('span','chip',LABEL[it.tone]||'—');chip.style.color=TONE[it.tone]||TONE.idle;row.appendChild(chip);",
    "    row.appendChild(el('span','title',it.title||''));",
    "    var st=el('span','muted',it.status+' · '+(it.directionId||'—'));row.appendChild(st);",
    '    c.appendChild(row);',
    "    if(it.next)c.appendChild(el('div','next','下一步：'+it.next));",
    '    var sc = it.sched;',
    '    if (sc) {',
    '      var bits = [];',
    '      if (sc.queued) bits.push("已排队 " + fmtSec(sc.waitedSec));',
    '      if (sc.nextRoundInSec > 0) bits.push("下一轮 " + fmtSec(sc.nextRoundInSec) + "后");',
    '      if (sc.queued && sc.priority) bits.push("优先");',
    '      if (bits.length) c.appendChild(el("div", "muted", "调度：" + bits.join(" · ")));',
    '    }',
    '  function fmtSec(sec) {',
    '    var n = Number(sec || 0);',
    '    if (n < 60) return n + " 秒";',
    '    return Math.floor(n / 60) + " 分 " + (n % 60) + " 秒";',
    '  }',
    "    var acts=el('div','row');",
    "    var b1=el('button',null,'重新判断');",
    "    b1.onclick=function(){b1.disabled=true;b1.textContent='已发…';",
    "      fetch('item',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:it.id,status:'nudge'})})",
    "        .then(function(r){return r.json()}).then(function(j){b1.textContent=j&&j.error?('失败：'+j.error):'已发出';})",
    "        .catch(function(e){b1.textContent='失败：'+e});};",
    '    acts.appendChild(b1);c.appendChild(acts);list.appendChild(c);',
    '  });',
    '  if(!open.length)list.appendChild(el("div","muted","没有未收尾项"));',
    '}',
    "document.getElementById('refresh').onclick=load;load();setInterval(load,15000);",
    '</script></body></html>',
  ].join('\n');
}

/**
 * 把本包自己的 client.js 原样送到页面（不经过 clientModules 的插件表）。
 * 只读本地文件、只认本机回环，不引入任何外部依赖。
 */
function clientBootRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const here = path.dirname(fileURLToPath(import.meta.url));
  let body = '';
  try {
    body = fs.readFileSync(path.join(here, 'client.js'), 'utf8');
  } catch (error) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end(`// client.js 读不到：${String((error && error.message) || error)}`);
  }
  res.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * 宿主面板的只读镜像：经验 / 工具 / 授权三本台账。只喂数据，不做任何决策。
 * 客户端插件挂掉时，人还能从这里看到「机器都自己判断了什么」。
 */
/* ------------------------------------------------------------------ */
/* 运维调度（ops lane）—— 焦点台只做控制台：目标探活 + 展示 supertune 的计划 */
/* 设计与分工见 docs/运维调度-v1.md：执行器在 supertune，这里不执行任何动作。 */
/* ------------------------------------------------------------------ */

const OPS_DEFAULT_TARGETS = [
  { id: 't-portal', name: 'superportal（门户）', url: 'http://172.20.28.29:19000/' },
  { id: 't-olap', name: 'superolap（OLAP）', url: 'http://172.20.28.29:19004/' },
];

function opsConfig(board) {
  const raw = board && board.ops && typeof board.ops === 'object' ? board.ops : {};
  return {
    enabled: raw.enabled !== false,
    targets: Array.isArray(raw.targets) && raw.targets.length ? raw.targets : OPS_DEFAULT_TARGETS,
  };
}

/** 目标活不活：HTTP 探活（v1 只用这一种；SSH/访问数留到 supertune 侧执行器） */
async function opsProbe(target, timeoutMs = 2500) {
  const started = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const response = await fetch(target.url, { signal: controller.signal, redirect: 'manual' })
      .finally(() => clearTimeout(timer));
    return { ok: response.status < 500, status: response.status, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, status: 0, ms: Date.now() - started, error: String((error && error.message) || error).slice(0, 120) };
  }
}

let opsProbeCache = { at: 0, probes: {} };

/* 控制台只读地读 supertune：用 supetune 自己的 JWT_SECRET_KEY 签一个 120 秒的 ops_admin token，
   只发 GET /api/v1/ops/plans 与 /runs，不打印、不落盘任何凭据。 */
let opsTokenCache = { at: 0, token: '' };

function opsUpstreamCfg() {
  const cfg = (pluginConfig && pluginConfig()) || {};
  return {
    base: textOf(cfg.opsUpstreamUrl) || 'http://127.0.0.1:19002',
    envFile: textOf(cfg.opsUpstreamEnvFile) || 'C:\\Users\\tieshou\\supertrend_array\\array\\supertune\\.env',
    username: textOf(cfg.opsUpstreamUser) || 'panda',
  };
}

function opsSignToken(secret, username) {
  const b64 = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64(JSON.stringify({ sub: username, exp: Math.floor(Date.now() / 1000) + 120 }));
  const data = `${header}.${payload}`;
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${data}.${sig}`;
}

function opsUpstreamToken() {
  if (Date.now() - opsTokenCache.at < 90000 && opsTokenCache.token) return opsTokenCache.token;
  const cfg = opsUpstreamCfg();
  const raw = fs.readFileSync(cfg.envFile, 'utf8');
  const line = raw.split(/\r?\n/).find((row) => /^\s*JWT_SECRET_KEY\s*=/.test(row));
  if (!line) throw new Error('supertune .env 里没有 JWT_SECRET_KEY');
  const secret = line.replace(/^\s*JWT_SECRET_KEY\s*=\s*/, '').trim().replace(/^["\']|["\']$/g, '');
  const token = opsSignToken(secret, cfg.username);
  opsTokenCache = { at: Date.now(), token };
  return token;
}

async function opsUpstream(pathname, timeoutMs = 5000) {
  const cfg = opsUpstreamCfg();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${cfg.base}${pathname}`, {
      signal: controller.signal,
      headers: { authorization: `Bearer ${opsUpstreamToken()}` },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function opsPayload(board, now = Date.now()) {
  const ops = opsConfig(board);
  if (now - opsProbeCache.at > 30000) {
    const probes = {};
    await Promise.all(ops.targets.map(async (target) => { probes[target.id] = await opsProbe(target); }));
    opsProbeCache = { at: now, probes };
  }
  // 上游：计划与执行记录都在 supertune（f-104 已上线）。取不到就如实标 unreachable，不编数据。
  let plans = [];
  let runs = [];
  let executor = 'unreachable';
  let upstreamError = '';
  try {
    const planRows = await opsUpstream('/api/v1/ops/plans');
    const runRows = await opsUpstream('/api/v1/ops/plans/runs?limit=20');
    plans = Array.isArray(planRows) ? planRows : [];
    runs = Array.isArray(runRows) ? runRows : [];
    executor = 'ok';
  } catch (error) {
    upstreamError = String((error && error.message) || error).slice(0, 160);
  }
  return {
    at: now,
    enabled: ops.enabled,
    executor,
    upstreamError,
    targets: ops.targets.map((target) => ({
      id: textOf(target.id),
      name: textOf(target.name),
      url: textOf(target.url),
      probe: opsProbeCache.probes[target.id] || null,
    })),
    plans: plans.map((row) => ({
      id: Number(row.id || 0),
      name: textOf(row.name),
      kind: textOf(row.kind),
      target: textOf(row.target),
      window: textOf(row.window_text) || 'always',
      isActive: row.is_active !== false,
      runnable: row.runnable === true,
      blockedBy: textOf(row.blocked_by),
      lastRunAt: textOf(row.last_run_at),
    })),
    runs: runs.map((row) => ({
      id: Number(row.id || 0),
      planId: Number(row.plan_id || 0),
      phase: textOf(row.phase),
      result: textOf(row.result),
      blockedBy: textOf(row.blocked_by),
      startedAt: textOf(row.started_at),
    })),
  };
}

async function opsRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  return sendJson(res, 200, await opsPayload(loadBoard()));
}

function mirrorRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const board = loadBoard();
  const lessons = (Array.isArray(board.lessons) ? board.lessons : []).map((lesson) => ({
    id: textOf(lesson.id),
    title: textOf(lesson.title).slice(0, 120),
    status: textOf(lesson.status) || 'active',
    hits: Number(lesson.hits || 0),
    promoted: lesson.promoted && lesson.promoted.path ? textOf(lesson.promoted.path) : '',
    updatedAt: Number(lesson.updatedAt || lesson.createdAt || 0),
  }));
  const tools = (Array.isArray(board.tools) ? board.tools : []).map((tool) => ({
    id: textOf(tool.id),
    name: textOf(tool.name),
    kind: textOf(tool.kind),
    status: textOf(tool.status) || 'active',
    missing: Number(tool.missing || 0),
    verifiedAt: Number(tool.verifiedAt || 0),
  }));
  const grants = (Array.isArray(board.grants) ? board.grants : []).map((grant) => ({
    id: textOf(grant.id),
    name: textOf(grant.name),
    category: textOf(grant.category),
    mode: textOf(grant.mode) || 'ask',
    expiresAt: Number(grant.expiresAt || 0),
    scope: Array.isArray(grant.scope) ? grant.scope.slice(0, 4).map((row) => textOf(row)) : [],
  }));
  // 授权台账在独立文件 grants.json 里（不跟 board.json 混），这里回落到那里读。
  if (!grants.length) {
    const store = loadGrants();
    for (const grant of Array.isArray(store.grants) ? store.grants : []) {
      grants.push({
        id: textOf(grant.id),
        name: textOf(grant.name),
        category: textOf(grant.category),
        mode: textOf(grant.mode) || 'ask',
        expiresAt: Number(grant.expiresAt || 0),
        scope: Array.isArray(grant.scope) ? grant.scope.slice(0, 4).map((row) => textOf(row)) : [],
      });
    }
  }
  return sendJson(res, 200, { at: Date.now(), lessons, tools, grants });
}

function boardUiRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const body = boardUiHtml();
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * 客户端插件为什么没加载？（v0.89 的诊断口）
 * 宿主有 clientModules 服务（"web plugin table: dsh.client scan + wire composition + bundle route"），
 * 它记着每个 entry 的最后一次 import 失败原因。这一条把「看不见的加载失败」摊成 JSON。
 */
async function clientDiagRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const svc = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('clientModules') : null;
  if (!svc) return sendJson(res, 200, { ok: false, reason: '宿主里没有 clientModules 服务' });
  const out = { ok: true, ids: {} };
  const force = /rebuild=1/.test(textOf(req.url));
  // index 注入是否真的挂上了：拿一段假 HTML 走一遍 applyIndexTaps，看我们的 script 有没有被插进去。
  try {
    const web = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('webServer') : null;
    if (web && typeof web.applyIndexTaps === 'function') {
      const sample = web.applyIndexTaps('<html><head></head><body>x</body></html>');
      out.indexTap = {
        injected: textOf(sample).includes('/focus-board/client.js'),
        chars: textOf(sample).length,
      };
    } else {
      out.indexTap = { injected: false, reason: '宿主没有 applyIndexTaps' };
    }
  } catch (error) {
    out.indexTap = { injected: false, error: String((error && error.message) || error) };
  }
  // 对照组：能正常加载的插件必须 clientPath 有值。若它们有、我们没有 → 差异在「这条包能不能被解析」，
  // 不在加载环节。
  for (const id of ['dsh-context', 'dsh-canvas-preview', '@local/dsh-focus-board', 'dsh-focus-board']) {
    const row = { clientPath: '', baseline: null };
    try {
      row.clientPath = typeof svc.clientPath === 'function' ? textOf(svc.clientPath(id)) : '';
    } catch (error) {
      row.clientPath = `错误：${String((error && error.message) || error)}`;
    }
    try {
      row.baseline = typeof svc.artifactBaseline === 'function' ? svc.artifactBaseline(id) || null : null;
    } catch (error) {
      row.baseline = `错误：${String((error && error.message) || error)}`;
    }
    // ?rebuild=1：让 web 插件表就地重建这一条（HMR 走的就是这条路），不必重启应用。
    if (force && typeof svc.rebuilt === 'function') {
      try {
        row.rebuilt = svc.rebuilt(id) || 'ok';
      } catch (error) {
        row.rebuilt = `错误：${String((error && error.message) || error)}`;
      }
    }
    out.ids[id] = row;
  }
  try {
    const graph = typeof svc.graph === 'function' ? svc.graph() : null;
    const text = JSON.stringify(graph || null);
    out.graphChars = text.length;
    out.graphKeys = graph && typeof graph === 'object' ? Object.keys(graph) : [];
    // 这张表里有谁（只看 id，不吐实现）：判断「扫描来源」是 node_modules 还是 bundle 行。
    out.entryIds = Array.isArray(graph && graph.entries) ? graph.entries.map((entry) => textOf(entry && entry.id)) : [];
    out.entryCount = out.entryIds.length;
    // ?bundle=1：把「浏览器真正会拿到的那份字节」取回来验一遍 —— 修好的 id / 守卫有没有真的送达。
    if (/bundle=1/.test(textOf(req.url))) {
      const entry = Array.isArray(graph && graph.entries)
        ? graph.entries.find((row) => /focus-board/.test(textOf(row && row.id)))
        : null;
      const url = textOf(entry && entry.url);
      const probe = { url, rev: textOf(entry && entry.rev) };
      try {
        const origin = typeof svc.clientPath === 'function' ? '' : '';
        const request = new Request(`http://127.0.0.1/${url}`, { method: 'GET' });
        const response = await svc.fetchBundle(request);
        const body = await response.text();
        probe.status = response.status;
        probe.bytes = body.length;
        probe.hasFixedId = body.includes("id: 'dsh-focus-board'");
        probe.hasOldId = body.includes("id: '@local/dsh-focus-board'");
        probe.hasGuard = body.includes('__dshFocusBoardBooted');
        probe.head = body.slice(0, 120);
        void origin;
      } catch (error) {
        probe.error = String((error && error.message) || error);
      }
      out.bundle = probe;
    }
    // 只挑与 focus-board 有关的片段，避免把整张图回给她。
    const slices = [];
    const needle = 'focus-board';
    let from = 0;
    while (slices.length < 6) {
      const at = text.indexOf(needle, from);
      if (at < 0) break;
      slices.push(text.slice(Math.max(0, at - 400), Math.min(text.length, at + 400)));
      from = at + needle.length;
    }
    out.slices = slices;
    if (!slices.length) out.graphHead = text.slice(0, 1200);
  } catch (error) {
    out.graphError = String((error && error.message) || error);
  }
  return sendJson(res, 200, out);
}



/* ------------------------------------------------------------------ */
/* 部署子看板：人类交互（确认 → 执行 → 留痕）                          */
/* 执行通道复用 opsweb（/api/align、/api/tags、/api/deploy），          */
/* 连接信息只从 ~/.opscli.env 读，绝不在响应里回显。                    */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 部署：自己实现的 SSH 通道（不经过 opsweb 的 HTTP 接口）              */
/*  - 传输：ssh2（Node 原生库，密码/密钥认证）                          */
/*  - 凭据：只来自 ~/.dsh/secrets/focus-board.env，绝不回显              */
/*  - 步骤：fetch → checkout tag → 同步 env → 装依赖/构建 → 重启 → 健康  */
/* ------------------------------------------------------------------ */

const DEPLOY_STEP_TIMEOUT = 900000;

function deploySecrets() {
  const map = new Map();
  try {
    const raw = fs.readFileSync(SECRET_FILE, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const at = trimmed.indexOf('=');
      if (at < 0) continue;
      map.set(trimmed.slice(0, at).trim(), trimmed.slice(at + 1).trim());
    }
  } catch {
    /* 没配就是没配 */
  }
  return map;
}

function sshCreds() {
  const map = deploySecrets();
  return {
    host: textOf(map.get('SSH_HOST')),
    port: Number(map.get('SSH_PORT')) || 22,
    user: textOf(map.get('SSH_USER')) || 'root',
    password: textOf(map.get('SSH_PASSWORD')),
    keyPath: textOf(map.get('SSH_KEY_PATH')),
    ready: Boolean(textOf(map.get('SSH_HOST')) && (textOf(map.get('SSH_PASSWORD')) || textOf(map.get('SSH_KEY_PATH')))),
  };
}

/** 自己实现的 SSH 执行：一次连接跑一段脚本，返回退出码与输出。 */
function sshRun(script, timeoutMs) {
  return new Promise((resolve) => {
    const creds = sshCreds();
    if (!creds.ready) {
      resolve({ ok: false, code: -1, out: '', err: '缺少 SSH 凭据：先去「凭据」页填 SSH 主机/账号/密码（或私钥路径）' });
      return;
    }
    let client;
    try {
      client = new SSHClient();
    } catch (error) {
      resolve({ ok: false, code: -1, out: '', err: 'ssh2 未安装：' + String((error && error.message) || error) });
      return;
    }
    let settled = false;
    const limit = timeoutMs || DEPLOY_STEP_TIMEOUT;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      try {
        client.end();
      } catch {
        /* 已经断了 */
      }
      resolve(payload);
    };
    const timer = setTimeout(() => finish({ ok: false, code: -1, out: '', err: 'SSH 超时（' + Math.round(limit / 1000) + 's）' }), limit);
    client.on('ready', () => {
      client.exec(script, (error, stream) => {
        if (error) {
          clearTimeout(timer);
          finish({ ok: false, code: -1, out: '', err: String(error.message || error) });
          return;
        }
        let out = '';
        let err = '';
        stream.on('data', (chunk) => {
          out += chunk.toString();
        });
        stream.stderr.on('data', (chunk) => {
          err += chunk.toString();
        });
        stream.on('close', (code) => {
          clearTimeout(timer);
          finish({ ok: code === 0, code: Number(code), out, err });
        });
      });
    });
    client.on('error', (error) => {
      clearTimeout(timer);
      const message = String((error && error.message) || error);
      finish({
        ok: false,
        code: -1,
        out: '',
        err: message.includes('authentication') ? 'SSH 认证失败：检查「凭据」页里的 SSH 密码' : message,
      });
    });
    const options = { host: creds.host, port: creds.port, username: creds.user, readyTimeout: 20000, keepaliveInterval: 15000 };
    if (creds.keyPath) {
      try {
        options.privateKey = fs.readFileSync(creds.keyPath);
      } catch (error) {
        clearTimeout(timer);
        finish({ ok: false, code: -1, out: '', err: '读不到私钥 ' + creds.keyPath + '：' + String((error && error.message) || error) });
        return;
      }
    } else {
      options.password = creds.password;
    }
    client.connect(options);
  });
}

/** 部署注册表：就在本阵列里（ops/opsweb/projects.yaml），自己解析，不经任何服务。 */
function deployRegistryPath() {
  // 显式配置优先：别人机器上没有「插件目录往上找 ops/opsweb」这套布局。
  const explicit = textOf(process.env.DSH_FOCUS_DEPLOY_REGISTRY) || configText('deployRegistry');
  if (explicit) {
    try {
      if (fs.existsSync(explicit)) return explicit;
    } catch {
      /* 配了但读不到 → 继续按目录找 */
    }
  }
  const candidates = [];
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i += 1) {
    candidates.push(path.join(dir, 'ops', 'opsweb', 'projects.yaml'));
    candidates.push(path.join(dir, '..', 'ops', 'opsweb', 'projects.yaml'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* 继续找 */
    }
  }
  return '';
}

function loadDeployRegistry() {
  const file = deployRegistryPath();
  if (!file) return { ok: false, error: '找不到 ops/opsweb/projects.yaml（部署注册表）' };
  try {
    const parsed = YAML.parse(fs.readFileSync(file, 'utf8')) || {};
    return { ok: true, file, server: parsed.server || {}, projects: parsed.projects || {} };
  } catch (error) {
    return { ok: false, error: '注册表解析失败：' + String((error && error.message) || error) };
  }
}

/** 注册表 → 可部署目标（backend / frontend / files）。 */
function deployTargets() {
  const reg = loadDeployRegistry();
  if (!reg.ok) return reg;
  const targets = [];
  for (const [name, cfg] of Object.entries(reg.projects)) {
    if (!cfg || !cfg.repo || cfg.status === 'merged') continue;
    const remotePath = textOf(cfg.remote_path);
    if (!remotePath) continue;
    for (const part of ['backend', 'frontend', 'files']) {
      const pc = cfg[part];
      if (!pc) continue;
      if (part !== 'files' && !textOf(pc.systemd)) continue;
      // 长任务项目：部署前要查有没有在跑的批次（supercompute 跑计算，打断代价高）
      const PREFLIGHT_DEFAULT = { supercompute: 'supercompute|superolap' };
      const preflight = textOf(pc.preflight) || PREFLIGHT_DEFAULT[name] || '';
      targets.push({
        project: name,
        part,
        kind: part === 'files' ? 'files' : 'service',
        remotePath,
        systemd: textOf(pc.systemd),
        port: Number(pc.port) || 0,
        appDir: textOf(pc.app_dir),
        requirements: textOf(pc.requirements),
        envSrc: textOf(pc.env_src),
        envDst: textOf(pc.env_dst),
        check: textOf(pc.check),
        importCheck: textOf(pc.import_check),
        preflight,
      });
    }
  }
  return { ok: true, server: reg.server, targets, registry: reg.file };
}

/** 一次 SSH 往返拿全部目标的状态（当前 tag / HEAD / 服务是否 active）。 */
async function deploySnapshot() {
  const reg = deployTargets();
  if (!reg.ok) return reg;
  const creds = sshCreds();
  if (!creds.ready) return { ok: false, error: '还没有 SSH 凭据：去「凭据」页填 SSH 主机/账号/密码', targets: reg.targets, server: reg.server, rows: [] };
  const lines = ["echo '##BEGIN'"];
  for (const target of reg.targets) {
    const key = target.project + ':' + target.part;
    lines.push('echo "##T ' + key + '"');
    lines.push('cd ' + JSON.stringify(target.remotePath) + ' 2>/dev/null && git describe --tags --abbrev=0 2>/dev/null || echo -');
    lines.push('cd ' + JSON.stringify(target.remotePath) + ' 2>/dev/null && git rev-parse --short HEAD 2>/dev/null || echo -');
    if (target.kind === 'service') {
      lines.push('systemctl is-active ' + target.systemd + ' 2>/dev/null || echo inactive');
    } else {
      lines.push('echo files');
    }
  }
  const result = await sshRun(lines.join('\n'), 90000);
  if (!result.ok) return { ok: false, error: result.err || 'SSH 执行失败', targets: reg.targets, server: reg.server, rows: [] };
  const rows = [];
  let current = null;
  for (const raw of result.out.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('##T ')) {
      const bits = line.slice(4).split(':');
      current = { project: bits[0], part: bits[1], tag: '', head: '', state: '' };
      rows.push(current);
      continue;
    }
    if (!current || line === '' || line.startsWith('##')) continue;
    if (!current.tag) current.tag = line === '-' ? '' : line;
    else if (!current.head) current.head = line === '-' ? '' : line;
    else current.state = line;
  }
  return { ok: true, server: reg.server, targets: reg.targets, rows };
}

/** 把一个目标部署到指定 tag：全部步骤在 1 号机上跑，逐条记结果。 */
async function deployRun(project, part, tag, force) {
  const reg = deployTargets();
  if (!reg.ok) return { success: false, steps: [], error: reg.error };
  const target = reg.targets.find((entry) => entry.project === project && entry.part === part);
  if (!target) return { success: false, steps: [], error: '注册表里没有 ' + project + '/' + part };
  if (!/^[A-Za-z0-9._\-\/]+$/.test(tag)) return { success: false, steps: [], error: 'tag 不合法：' + tag };
  const steps = [];
  const push = (name, ok, detail) => steps.push({ name, ok, detail: textOf(detail).slice(0, 300) });
  const fail = (reason) => ({ success: false, steps, error: reason });
  const q = JSON.stringify(target.remotePath);

  // 前置检查：长任务项目（supercompute 等）部署前先看有没有在跑的批次/进程。
  // 命中就直接停下来，除非调用方显式 force（面板上的「强制部署」）。
  if (target.preflight && force !== true) {
    const probe = await sshRun('pgrep -af "' + target.preflight + '" 2>/dev/null | grep -v pgrep | head -5 || true', 30000);
    const hits = (probe.out || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (hits.length) {
      push('前置检查（长任务）', false, '检测到正在运行：' + hits.join(' | ').slice(0, 240));
      return { success: false, steps, error: '有长任务在跑，为避免打断先停下；确认要打断就点「强制部署」', needForce: true };
    }
    push('前置检查（长任务）', true, '没有在跑的批次');
  }

  const fetch = await sshRun('cd ' + q + ' || exit 10; git fetch --tags --prune origin 2>&1 | tail -3', 180000);
  push('拉取版本', fetch.ok, fetch.ok ? fetch.out || '已拉取' : fetch.err || fetch.out);
  if (!fetch.ok) return fail('git fetch 失败（服务器仓库不可用或网络不通）');

  const checkout = await sshRun('cd ' + q + ' && git checkout -f ' + tag + ' 2>&1 | tail -3', 180000);
  push('切到 ' + tag, checkout.ok, checkout.ok ? checkout.out : checkout.err || checkout.out);
  if (!checkout.ok) return fail('checkout ' + tag + ' 失败');

  if (target.envDst) {
    const parent = path.dirname(process.cwd());
    const candidates = [];
    if (target.envSrc) {
      candidates.push(path.join(parent, project, target.appDir || '', target.envSrc));
      candidates.push(path.join(parent, project, target.envSrc));
    }
    const localFile = candidates.find((candidate) => {
      try {
        return fs.existsSync(candidate);
      } catch {
        return false;
      }
    });
    if (localFile) {
      const encoded = Buffer.from(fs.readFileSync(localFile)).toString('base64');
      const dst = target.remotePath + '/' + (target.appDir ? target.appDir + '/' : '') + target.envDst;
      const uploaded = await sshRun("echo '" + encoded + "' | base64 -d > " + JSON.stringify(dst) + ' && echo ok', 60000);
      push('同步 env', uploaded.ok, uploaded.ok ? path.basename(localFile) + ' → ' + dst : uploaded.err);
      if (!uploaded.ok) return fail('env 上传失败');
    } else {
      push('同步 env', true, '本地没有 env 副本，沿用服务器现有配置');
    }
  }

  if (target.kind === 'files') {
    if (target.check) {
      const verify = await sshRun('cd ' + q + ' && ls -l ' + target.check + ' 2>&1 | head -2', 30000);
      push('校验 ' + target.check, verify.ok, verify.out || verify.err);
      if (!verify.ok) return fail('部署后缺 ' + target.check);
    }
    return { success: true, steps };
  }

  if (part === 'backend') {
    const pyRun = await sshRun(
      "systemctl cat " + target.systemd + " 2>/dev/null | grep -m1 '^ExecStart=' | sed 's/^ExecStart=//' | awk '{print $1}'",
      30000,
    );
    const python = (pyRun.out || '').trim().split(/\s+/)[0] || 'python3';
    const req = target.requirements || 'requirements.txt';
    const pip = await sshRun('cd ' + q + ' && ' + python + ' -m pip install -r ' + req + ' --quiet 2>&1 | tail -3', DEPLOY_STEP_TIMEOUT);
    push('pip install（' + python + '）', pip.ok, pip.ok ? '依赖已安装' : pip.err || pip.out);
    if (!pip.ok) return fail('pip install 失败');
    if (target.importCheck) {
      const mods = target.importCheck.split(',').map((entry) => entry.trim()).filter(Boolean);
      const code = mods.map((mod) => 'import ' + mod).join('; ');
      const check = await sshRun(python + ' -c ' + JSON.stringify(code), 120000);
      push('依赖自检', check.ok, check.ok ? 'import ' + mods.join(', ') + ' 通过' : check.err || check.out);
      if (!check.ok) return fail('依赖自检未通过');
    }
  } else {
    const workdir = target.appDir ? target.remotePath + '/' + target.appDir.replace(/^\/+/, '') : target.remotePath;
    const install = await sshRun('cd ' + JSON.stringify(workdir) + ' && npm install --registry https://registry.npmmirror.com 2>&1 | tail -3', DEPLOY_STEP_TIMEOUT);
    push('npm install', install.ok, install.ok ? '依赖已安装' : install.err || install.out);
    if (!install.ok) return fail('npm install 失败');
    const build = await sshRun('cd ' + JSON.stringify(workdir) + ' && npm run build 2>&1 | tail -5', DEPLOY_STEP_TIMEOUT);
    push('npm run build', build.ok, build.ok ? '构建完成' : build.err || build.out);
    if (!build.ok) return fail('构建失败');
  }

  const restart = await sshRun(
    'systemctl stop ' + target.systemd + ' 2>/dev/null; sleep 2; fuser -k ' + target.port + '/tcp 2>/dev/null; sleep 1; systemctl start ' + target.systemd + '; sleep 2; echo RESTARTED',
    120000,
  );
  // 单独查 active：fuser 会往 stdout 打 "19000/tcp: 771550"（不带换行），
  // 混在重启输出最后一行里会变成 "771550active" —— 服务其实起来了却被判失败（2026-11-13 实测）。
  const activeProbe = await sshRun('systemctl is-active ' + target.systemd, 30000);
  const state = (activeProbe.out || '').trim().split(/\r?\n/).pop() || '';
  push('重启服务', state === 'active', target.systemd + ' → ' + (state || restart.err || '未知'));
  if (state !== 'active') return fail('服务未能启动（' + (state || '无输出') + '），看 journalctl -u ' + target.systemd);

  // f-929：先探 /health 再退到 /。supergate 的根路径是 404（只有 /health 是 200），
  // 只探 / 会把「服务已经起来」误判成失败 —— 今天 supergate 就是这么被误报的。
  let code = '';
  let usedPath = '';
  let healthy = false;
  for (let i = 0; i < 30 && !healthy; i += 1) {
    for (const probePath of ['/health', '/']) {
      const probe = await sshRun("curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:" + target.port + probePath + ' || echo 000', 20000);
      code = (probe.out || '').trim().slice(-3);
      if (code.startsWith('2') || code.startsWith('3')) {
        healthy = true;
        usedPath = probePath;
        break;
      }
    }
    if (!healthy) await new Promise((done) => setTimeout(done, 2000));
  }
  push('健康检查', healthy, 'HTTP ' + (code || '---') + '（端口 ' + target.port + (usedPath ? ' ' + usedPath : '') + '）');
  if (!healthy) return fail('健康检查未通过');
  return { success: true, steps };
}

async function deployRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const board = loadBoard();
  if (req.method === 'GET') {
    const snapshot = await deploySnapshot();
    const creds = sshCreds();
    return sendJson(res, 200, {
      configured: creds.ready,
      server: snapshot.ok && snapshot.server ? (snapshot.server.hostname || '') + ':' + (snapshot.server.port || 22) : '',
      rows: snapshot.ok ? snapshot.rows : [],
      targets: snapshot.targets || [],
      error: snapshot.ok ? '' : snapshot.error || '',
      recent: (board.actions || []).filter((entry) => entry.type === 'deploy' || entry.type === 'deploy-done').slice(-20),
    });
  }
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const action = textOf(body && body.action);
  const project = textOf(body && body.project);
  const part = ['frontend', 'files'].includes(textOf(body && body.part)) ? textOf(body.part) : 'backend';
  const tag = textOf(body && body.tag);

  if (action === 'tags') {
    if (!project) return sendJson(res, 400, { error: '缺少 project' });
    const reg = deployTargets();
    const target = (reg.targets || []).find((entry) => entry.project === project && entry.part === part);
    if (!target) return sendJson(res, 400, { error: '注册表里没有 ' + project + '/' + part });
    const listed = await sshRun(
      'cd ' + JSON.stringify(target.remotePath) + ' && git ls-remote --tags --refs origin 2>/dev/null | sed "s#.*refs/tags/##" | sort -V | tail -40',
      60000,
    );
    const tags = (listed.out || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .reverse();
    return sendJson(res, 200, { tags, error: listed.ok ? '' : listed.err || '列 tag 失败' });
  }

  if (action === 'run') {
    if (!project || !tag) return sendJson(res, 400, { error: '需要 project 与 tag' });
    const store = loadGrants();
    const decision = checkGrant(store, { category: 'deploy', scope: [project] }, Date.now());
    if (decision.decision === 'deny') {
      return sendJson(res, 200, { success: false, steps: [], error: '授权台账拒绝：' + decision.why, decision: 'deny' });
    }
    if (decision.decision !== 'allow' && body.confirm !== true) {
      return sendJson(res, 200, { needConfirm: true, decision: decision.decision, why: decision.why, preview: { project: project, part: part, tag: tag } });
    }
    logAction(board, 'human', 'deploy', { project, part, tag, decision: decision.decision });
    saveBoard(board);
    const outcome = await deployRun(project, part, tag, body.force === true);
    const after = loadBoard();
    logAction(after, 'system', 'deploy-done', {
      project,
      part,
      tag,
      success: Boolean(outcome.success),
      steps: (outcome.steps || []).map((step) => (step.ok ? '✓ ' : '✗ ') + step.name).join(' | ').slice(0, 300),
      error: outcome.error || '',
    });
    saveBoard(after);
    return sendJson(res, 200, { ...outcome, decision: decision.decision });
  }

  if (action === 'test-ssh') {
    const probe = await sshRun('echo SSH_OK; uname -sr; systemctl --version | head -1', 30000);
    return sendJson(res, 200, { ok: probe.ok, detail: probe.ok ? probe.out || '连接成功' : probe.err });
  }

  return sendJson(res, 400, { error: '未知动作 ' + action });
}

function statusRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const busy = [...BUSY.values()].map((entry) => ({ label: entry.label, startedAt: entry.startedAt }));
  // 顺带把调度队列报出来：公告要能回答「在干啥、还排着什么」。
  let sched = null;
  try {
    const board = loadBoard();
    const cfg = schedCfg(board);
    sched = {
      enabled: Boolean(cfg.enabled),
      mode: cfg.mode,
      queued: (cfg.jobs || []).length,
      jobs: (cfg.jobs || []).slice(0, 5).map((job) => {
      const at = Number(job.at || 0);
      const run = (cfg.runs && cfg.runs[job.itemId]) || {};
      const nextAt = Number(run.autoNextAt || 0);
      return {
        id: job.id,
        itemId: job.itemId,
        kind: job.kind,
        priority: Boolean(job.priority),
        // 在队列里已经等了多久（秒）：> 客户端的 maxPerTick 就说明它被卡住了
        waitedSec: at ? Math.max(0, Math.round((Date.now() - at) / 1000)) : 0,
        // 这一条下一轮预计还要多久（秒）：0 = 已到期，会自动进队
        nextRoundInSec: nextAt ? Math.max(0, Math.round((nextAt - Date.now()) / 1000)) : 0,
      };
    }),
      lastTickAt: Number(cfg.lastTick || 0),
    };
  } catch {
    sched = null;
  }
  return sendJson(res, 200, { busy, count: busy.length, sched, at: Date.now(), version: 'status-2' });
}

function diagRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') return sendJson(res, 200, { events: diagEvents });
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  return readBody(req)
    .then((body) => {
      diagEvents.push({ at: Date.now(), ...body });
      while (diagEvents.length > 40) diagEvents.shift();
      return sendJson(res, 200, { ok: true, events: diagEvents.length });
    })
    .catch((error) => sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' }));
}

/* ------------------------------------------------------------------ */
/* 授权台账（grants）                                                   */
/*                                                                     */
/* 只存「授权记录」：谁、哪一类、什么范围、什么机制、到哪天。            */
/* 不存令牌 / 密码本体 —— 红线要求凭据只存在于 .env，这里记变量名。      */
/* 机制四档：always 永久 / timed 限时（到期自动失效）/ ask 总是询问 /     */
/*          never 不授权。查一次授权 = deny 优先，其次 active allow。     */
/* ------------------------------------------------------------------ */

const GRANT_MODES = new Set(['always', 'timed', 'ask', 'never']);

function grantsPath() {
  return path.join(homeDir(), 'focus-board', 'grants.json');
}

function emptyGrants() {
  return { version: 1, seq: 0, grants: [] };
}

function normalizeScope(value) {
  const list = Array.isArray(value) ? value : textOf(value) ? String(textOf(value)).split(/[,，、\s]+/) : [];
  return [...new Set(list.map((entry) => textOf(entry)).filter(Boolean))].slice(0, 20);
}

function normalizeGrant(raw, fallbackSeq) {
  const grant = raw && typeof raw === 'object' ? raw : {};
  return {
    id: textOf(grant.id) || `g-${fallbackSeq}`,
    name: textOf(grant.name) || '未命名授权',
    category: textOf(grant.category),
    scope: normalizeScope(grant.scope),
    mode: GRANT_MODES.has(grant.mode) ? grant.mode : 'ask',
    expiresAt: Number(grant.expiresAt || 0),
    days: Number(grant.days || 0),
    secretRef: textOf(grant.secretRef),
    secretNote: textOf(grant.secretNote).slice(0, 300),
    note: textOf(grant.note).slice(0, 300),
    decidedAt: Number(grant.decidedAt || 0),
    history: (Array.isArray(grant.history) ? grant.history : []).slice(-8),
  };
}

/* 凭据引用（secretRef）不是凭据本体：它只是一串「去哪里取」的地址。
   台账因此可以随便看、随便同步，真正的秘密仍在 .env / 本地文件 / 系统凭据里。
   支持的前缀：
     env:NAME                    .env 变量
     file:/path#KEY              本地文件里的某个键（建议 ~/.dsh/secrets/focus-board.env，不进任何仓库）
     conv:SESSION_ID[@关键词]     某段历史对话（面板上可一键跳过去）
     mem:/hindsight:/engram:ID   记忆条目
     keychain:NAME               系统凭据管理器
     note:自由文本                只是提醒，机器自己取不到                                   */

const SECRET_SCHEMES = new Set(['env', 'file', 'conv', 'mem', 'hindsight', 'engram', 'keychain', 'vault', 'note']);

const SECRET_LABEL = {
  env: '.env 变量',
  file: '本地文件',
  conv: '历史对话',
  mem: '记忆条目',
  hindsight: '记忆条目',
  engram: '记忆条目',
  keychain: '系统凭据',
  vault: '外部保险库',
  note: '自由文本',
  none: '未登记',
};

function parseSecretRef(ref) {
  const raw = textOf(ref);
  if (raw === '') return { kind: 'none', label: SECRET_LABEL.none, target: '', raw: '' };
  const index = raw.indexOf(':');
  const scheme = index > 0 ? raw.slice(0, index).toLowerCase() : '';
  if (!SECRET_SCHEMES.has(scheme)) return { kind: 'note', label: SECRET_LABEL.note, target: raw, raw };
  return { kind: scheme, label: SECRET_LABEL[scheme], target: raw.slice(index + 1), raw };
}

/** 只回答「机器现在能不能取到」，绝不把值读出来。 */
function secretPresence(parsed) {
  try {
    if (parsed.kind === 'env') {
      // 两处都算：进程环境，和焦点台自己的 secrets 文件（值平时就住在那）。
      if (process.env[parsed.target]) return true;
      const { map } = parseSecretFile();
      const hit = map.get(parsed.target);
      return Boolean(hit && String(hit).trim() !== '');
    }
    if (parsed.kind === 'file') {
      const [pathPart, keyPart] = parsed.target.split('#');
      if (!pathPart) return false;
      const file = pathPart.startsWith('~') ? path.join(os.homedir(), pathPart.slice(1)) : pathPart;
      const body = fs.readFileSync(file, 'utf8');
      if (!keyPart) return body.trim().length > 0;
      const escaped = keyPart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`^\\s*${escaped}\\s*=`, 'm').test(body);
    }
  } catch {
    return false;
  }
  return null; // 对话 / 记忆 / 系统凭据：机器判断不了，标「需你确认」
}

/** 取用规矩：从哪取都一样——只用不抄。 */
const SECRET_USAGE_RULE = '取值时只在命令里用，不打印、不复述、不写进任何文件或对话。';

function loadGrants() {
  try {
    const data = JSON.parse(fs.readFileSync(grantsPath(), 'utf8'));
    const list = Array.isArray(data && data.grants) ? data.grants : [];
    return {
      version: 1,
      seq: Number(data && data.seq) || list.length,
      grants: list.map((grant, index) => normalizeGrant(grant, index + 1)),
    };
  } catch {
    return emptyGrants();
  }
}

function saveGrants(store) {
  const file = grantsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** 一条授权此刻的真实效力：限时到期自动失效，不靠人回来改。 */
function grantState(grant, now) {
  if (grant.mode === 'never') return { code: 'deny', label: '不授权', daysLeft: 0 };
  if (grant.mode === 'ask') return { code: 'ask', label: '总是询问', daysLeft: 0 };
  if (grant.mode === 'always') return { code: 'allow', label: '永久授权', daysLeft: 0 };
  const left = grant.expiresAt - now;
  if (!(left > 0)) return { code: 'expired', label: '已过期', daysLeft: 0 };
  const daysLeft = Math.max(1, Math.ceil(left / 86400000));
  return { code: 'allow', label: `限时 · 剩 ${daysLeft} 天`, daysLeft };
}

/** 同类问题查一次：deny 优先（安全默认），其次命中范围内的有效授权，最后才是 ask。 */
function checkGrant(store, query, now) {
  const category = textOf(query && query.category);
  const keyword = textOf(query && query.query);
  const scope = normalizeScope(query && query.scope);
  const hits = store.grants.filter((grant) => {
    // 绑定了项目的授权（scope 非空）只对该项目生效：否则 supercompute 的「谨慎」会被
    // 别的项目那条「宽松」直接短路成 allow（2026-11-04 按项目授权时发现）。
    const scoped = Array.isArray(grant.scope) && grant.scope.length > 0;
    const scopeOk = !scoped || (scope.length > 0 && grant.scope.some((entry) => scope.includes(entry)));
    const byCategory = category !== '' && grant.category === category && scopeOk;
    // 只在「没给类别」时才允许纯按范围命中：否则 g-1(git-push, scope 含 supercompute)
    // 会把 supercompute 的部署查询直接判成 allow（2026-11-04 实测踩到）。
    const byScope = category === '' && scope.length > 0 && grant.scope.some((entry) => scope.includes(entry));
    const byKeyword =
      keyword !== '' &&
      scopeOk &&
      `${grant.name} ${grant.category} ${grant.scope.join(' ')}`.toLowerCase().includes(keyword.toLowerCase());
    return byCategory || byScope || byKeyword;
  });
  if (hits.length === 0) {
    return { decision: 'ask', why: '没有匹配的授权记录，按「总是询问」处理：先问望月', grant: null };
  }
  const states = hits.map((grant) => ({ grant, state: grantState(grant, now) }));
  const denied = states.find((entry) => entry.state.code === 'deny');
  if (denied) return { decision: 'deny', why: `${denied.grant.id} ${denied.grant.name}：不授权`, grant: denied.grant };
  const allowed = states.find((entry) => entry.state.code === 'allow');
  if (allowed) {
    return {
      decision: 'allow',
      why: `${allowed.grant.id} ${allowed.grant.name}：${allowed.state.label}${
        allowed.grant.secretRef ? `，凭据 ${allowed.grant.secretRef}` : ''
      }`,
      grant: allowed.grant,
    };
  }
  const expired = states.find((entry) => entry.state.code === 'expired');
  if (expired) {
    return {
      decision: 'ask',
      why: `${expired.grant.id} ${expired.grant.name} 的限时授权已过期，需要重新授权`,
      grant: expired.grant,
    };
  }
  return { decision: 'ask', why: '命中的记录都是「总是询问」', grant: null };
}

/* ---------------- 焦点缺授权：就地授权需要的「权限项」 ---------------- */
/*
 * 望月的要求（2026-11-04）：缺授权的焦点要能在卡片里直接改机制；如果授权台里还没有
 * 这一项，得先把它加进台账，别让人先去「授权」页手建一条再回来。
 */

const GRANT_HINT_NAME = {
  'db-write-prod': '生产库写入',
  'db-write-dev': '非生产库写入（开发/测试库）',
  deploy: '生产部署',
  'git-push': 'git push 到 gitee',
  merge: '合并分支到 main',
  'gitee-console': 'Gitee 后台操作',
  'api-spend': '花钱类调用',
};

const GRANT_HINTS = [
  { category: 'db-write-prod', words: ['生产库写', '生产库', '跑 sql', '跑迁移', '迁移 ', '写库', '执行 sql'] },
  { category: 'db-write-dev', words: ['开发库', '测试库', '非生产库'] },
  { category: 'deploy', words: ['部署', '上线', '重启服务', '拉 superassets', '发布到'] },
  { category: 'git-push', words: ['push', '推送', '提交到远端'] },
  { category: 'merge', words: ['合并到 main', '合并分支', '打 tag', '打tag'] },
  { category: 'gitee-console', words: ['分支保护', '令牌', '后台设置', '仓库设置'] },
  { category: 'api-spend', words: ['花钱', '付费', '投放', '采购'] },
];

/** 这条焦点要动哪些权限：显式声明的优先；没声明就按卡点 / 下一步的措辞认。 */
function grantCategoriesOf(item) {
  const explicit = textOf(item.grantCategory)
    .split(/[,，\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (explicit.length) return [...new Set(explicit)].slice(0, 3);
  const owner = item.stall && textOf(item.stall.owner);
  if (owner !== 'authorization') return [];
  const hay = `${textOf(item.stall && item.stall.note)} ${textOf(item.next)} ${textOf(item.title)}`.toLowerCase();
  const out = [];
  for (const hint of GRANT_HINTS) {
    if (out.length >= 2) break;
    if (hint.words.some((word) => hay.includes(word.toLowerCase()))) out.push(hint.category);
  }
  return out;
}

const ensuredGrants = new Set();
let lastEnsureAt = 0;

/** 焦点要的权限项在授权台里没有 → 先补一条 ask，让面板与台账是同一份真相。 */
function ensureGrantsFor(items, now = Date.now()) {
  const wanted = new Map();
  for (const item of items) {
    for (const category of grantCategoriesOf(item)) {
      if (!wanted.has(category)) wanted.set(category, item);
    }
  }
  if (wanted.size === 0) return [];
  const store = loadGrants();
  const created = [];
  for (const [category, item] of wanted) {
    if (store.grants.some((grant) => grant.category === category)) {
      ensuredGrants.add(category);
      continue;
    }
    if (ensuredGrants.has(category)) continue;
    const result = upsertGrant(
      store,
      {
        category,
        name: GRANT_HINT_NAME[category] || category,
        mode: 'ask',
        note: `由焦点 ${item.id} 就地登记：这条要动 ${category}，先问望月。`,
      },
      now,
    );
    created.push({ category, grantId: result.grant.id, itemId: item.id });
    ensuredGrants.add(category);
  }
  if (created.length) {
    saveGrants(store);
    const board = loadBoard();
    for (const row of created) {
      logAction(board, 'machine', 'grant-auto-create', { category: row.category, grantId: row.grantId, itemId: row.itemId });
    }
    saveBoard(board);
  }
  return created;
}

function grantsPayload() {
  const store = loadGrants();
  const now = Date.now();
  const grants = store.grants.map((grant) => {
    const state = grantState(grant, now);
    const parsed = parseSecretRef(grant.secretRef);
    return {
      ...grant,
      state: { code: state.code, label: state.label, daysLeft: state.daysLeft },
      expiresIn: grant.expiresAt ? Math.max(0, grant.expiresAt - now) : 0,
      secret: {
        kind: parsed.kind,
        label: parsed.label,
        target: parsed.target,
        present: secretPresence(parsed),
      },
    };
  });
  const count = (code) => grants.filter((grant) => grant.state.code === code).length;
  return {
    counts: {
      total: grants.length,
      allow: count('allow'),
      ask: count('ask'),
      deny: count('deny'),
      expired: count('expired'),
    },
    grants,
  };
}

/** 每步注入的授权摘要：让机器先查表再决定「直接做 / 先问」。 */
function grantsDigest() {
  const payload = grantsPayload();
  if (payload.counts.total === 0) {
    return '授权台账：空。底层权限需求（push / 生产库写 / 花钱）一律先问望月；生产部署 2026-11-06 起按 AI_GUARD §五 三条证据自己执行；可在「授权台」面板登记后自动执行。';
  }
  // f-263：以前 20 条逐条列（1361 字，每步都发）。注入只留「哪些类目可以直接做 /
  // 哪些必须停下」；名称、备注、逐条凭据交给 grant check / 面板。范围（scope）不能省 ——
  // 少了它，「git-push 已授权」会被读成「哪个仓都能推」，所以按类目把范围并起来写。
  const byCategory = new Map();
  const stops = [];
  for (const grant of payload.grants) {
    const cat = grant.category || grant.name;
    if (grant.state.code !== 'allow') {
      const secret =
        grant.secret.kind === 'none'
          ? ''
          : `，${grant.secret.label}${grant.secret.present === true ? '✔已就位' : grant.secret.present === false ? '✖取不到' : ''}`;
      stops.push(`${grant.id}[${cat}] ${grant.state.label}${secret}`);
      continue;
    }
    const entry = byCategory.get(cat) || { plain: 0, scopes: [] };
    const scope = Array.isArray(grant.scope) ? grant.scope.filter(Boolean) : [];
    if (scope.length === 0) entry.plain += 1;
    for (const one of scope) if (!entry.scopes.includes(one)) entry.scopes.push(one);
    byCategory.set(cat, entry);
  }
  const plainCats = [];
  const scopedCats = [];
  for (const [cat, entry] of byCategory) {
    // 有一条不限范围的，就等于整类都可以（范围限制只对没有全局条目的类目生效）。
    if (entry.plain > 0) plainCats.push(entry.scopes.length === 0 && entry.plain > 1 ? `${cat}×${entry.plain}` : cat);
    else scopedCats.push(`${cat}（限 ${entry.scopes.join(' / ')}）`);
  }
  return [
    `授权台账 ${payload.counts.total} 条（有效 ${payload.counts.allow} · 询问 ${payload.counts.ask} · 不授权 ${payload.counts.deny} · 过期 ${payload.counts.expired}）。`,
    plainCats.length ? `已授权，直接做并注明依据：${plainCats.join(' / ')}。` : '',
    scopedCats.length ? `范围受限、只在下列范围已授权：${scopedCats.join('；')}。` : '',
    stops.length ? `要停下的：${stops.join('；')}。` : '',
    `细节用 grant check（category / scope）；凭据只按 secretRef 的地址取（env / file / conv / mem），${SECRET_USAGE_RULE}`,
  ]
    .filter(Boolean)
    .join(' ');
}

/* ------------------------------------------------------------------ */
/* 授权写入：面板与工具共用                                             */
/* ------------------------------------------------------------------ */

function upsertGrant(store, input, now) {
  const grants = store.grants;
  const id = textOf(input && input.id);
  const category = textOf(input && input.category);
  const name = textOf(input && input.name);
  let grant =
    (id ? grants.find((entry) => entry.id === id) : null) ||
    (!id && category ? grants.find((entry) => entry.category === category && (!name || entry.name === name)) : null) ||
    null;
  const created = !grant;
  if (created) {
    store.seq = Number(store.seq || 0) + 1;
    grant = normalizeGrant({ id: `g-${store.seq}` }, store.seq);
    grants.push(grant);
  }
  const before = { mode: grant.mode, days: grant.days, expiresAt: grant.expiresAt };
  if (name) grant.name = name.slice(0, 120);
  if (category) grant.category = category.slice(0, 60);
  if (input && input.scope !== undefined) grant.scope = normalizeScope(input.scope);
  if (input && GRANT_MODES.has(input.mode)) {
    grant.mode = input.mode;
    if (input.mode === 'timed') {
      const days = Math.max(1, Math.min(3650, Number((input && input.days) || grant.days || 7)));
      grant.days = days;
      grant.expiresAt = now + days * 86400000;
    } else {
      grant.days = 0;
      grant.expiresAt = 0;
    }
  }
  if (input && input.secretRef !== undefined) grant.secretRef = textOf(input.secretRef).slice(0, 160);
  if (input && input.secretNote !== undefined) grant.secretNote = textOf(input.secretNote).slice(0, 300);
  if (input && input.note !== undefined) grant.note = textOf(input.note).slice(0, 300);
  grant.decidedAt = now;
  const changed = before.mode !== grant.mode || before.days !== grant.days;
  if (changed) {
    grant.history = [
      ...(Array.isArray(grant.history) ? grant.history : []),
      { at: now, from: before.mode, to: grant.mode, days: grant.days, note: textOf(input && input.note).slice(0, 120) },
    ].slice(-8);
  }
  return { grant, created };
}

async function grantRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') return sendJson(res, 200, grantsPayload());
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const store = loadGrants();
  const action = textOf(body && body.action) || 'set';
  if (action === 'remove') {
    const id = textOf(body && body.id);
    const before = store.grants.length;
    store.grants = store.grants.filter((grant) => grant.id !== id);
    if (store.grants.length === before) return sendJson(res, 404, { error: 'unknown grant' });
  } else {
    upsertGrant(store, body, Date.now());
  }
  saveGrants(store);
  return sendJson(res, 200, grantsPayload());
}

function runGrant(input) {
  const args = input && typeof input === 'object' ? input : {};
  const action = textOf(args.action) || 'list';
  const store = loadGrants();
  const now = Date.now();
  if (action === 'check') {
    const result = checkGrant(store, args, now);
    const parsed = parseSecretRef(result.grant && result.grant.secretRef);
    const presence = secretPresence(parsed);
    const secretLine =
      parsed.kind === 'none'
        ? '这条没有登记凭据地址'
        : `凭据地址：${parsed.raw}（${parsed.label}${
            presence === true ? '，已就位' : presence === false ? '，取不到，先补' : '，需人工确认'
          }）；${SECRET_USAGE_RULE}`;
    return {
      ok: true,
      decision: result.decision,
      text: `授权判定：${result.decision.toUpperCase()} —— ${result.why}\n${secretLine}`,
    };
  }
  if (action === 'remove') {
    const id = textOf(args.id);
    const before = store.grants.length;
    store.grants = store.grants.filter((grant) => grant.id !== id);
    if (store.grants.length === before) return { ok: false, text: `没有 ${id} 这条授权` };
    saveGrants(store);
    return { ok: true, text: `已删除授权 ${id}` };
  }
  if (action === 'upsert' || action === 'set') {
    const { grant, created } = upsertGrant(store, args, now);
    saveGrants(store);
    const state = grantState(grant, now);
    return {
      ok: true,
      id: grant.id,
      text: `${created ? '新增' : '更新'}授权 ${grant.id}「${grant.name}」→ ${
        state.label
      }${grant.secretRef ? `（凭据 ${grant.secretRef}）` : ''}`,
    };
  }
  const payload = grantsPayload();
  if (payload.counts.total === 0) return { ok: true, text: '授权台账是空的。要登记就用 grant upsert（name / category / mode / days）。' };
  return {
    ok: true,
    text: [
      `授权台账 ${payload.counts.total} 条：有效 ${payload.counts.allow} · 询问 ${payload.counts.ask} · 不授权 ${payload.counts.deny} · 过期 ${payload.counts.expired}`,
      ...payload.grants.map(
        (grant) =>
          `${grant.id}${grant.category ? `[${grant.category}]` : ''} ${grant.name} → ${grant.state.label}${
            grant.scope.length ? ` · 范围 ${grant.scope.join('/')}` : ''
          }${
            grant.secret.kind === 'none'
              ? ''
              : ` · 凭据 ${grant.secretRef}（${
                  grant.secret.present === true ? '已就位' : grant.secret.present === false ? '取不到' : '需确认'
                }）`
          }`,
      ),
    ].join('\n'),
  };
}

const GRANT_TOOL = {
  name: 'grant',
  description:
    '授权台账：回答「这类操作望月是否已授权」。只记录授权（谁 / 哪一类 / 范围 / 机制 / 到期）与凭据的 .env 变量名，绝不存令牌或密码本体。相同 category 只需登记一次，之后同类问题直接按记录执行：allow 直接做、deny 不做、ask 先问。',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'check', 'upsert', 'remove'],
        description: 'list 看全部；check 查这类是否已授权；upsert 新增或改机制（同 id 或同 category 即更新）；remove 删除。',
      },
      id: { type: 'string', description: 'upsert/remove 用：授权 id（g-1）。' },
      name: { type: 'string', description: 'upsert 用：这是什么操作（一句话，别写秘密）。' },
      category: {
        type: 'string',
        description: '同类归并键：git-push / deploy / db-write / gitee-console / api-spend 等。同类问题共用一条记录。',
      },
      scope: { type: 'array', items: { type: 'string' }, description: '影响范围：仓库名 / 服务名 / 主机名。' },
      mode: {
        type: 'string',
        enum: ['always', 'timed', 'ask', 'never'],
        description: 'always=永久授权；timed=限时（配 days，到期自动失效）；ask=总是询问；never=不授权。',
      },
      days: { type: 'number', description: 'mode=timed 时的天数（默认 7）。' },
      secretRef: {
        type: 'string',
        description:
          '凭据「地址」而非凭据本体：env:NAME（.env 变量）/ file:/path#KEY（本地文件某键，建议 ~/.dsh/secrets/focus-board.env）/ conv:SESSION_ID（历史对话，面板可跳过去）/ mem:|hindsight:|engram:ID（记忆条目）/ keychain:NAME（系统凭据）。永不填令牌或密码的值。',
      },
      secretNote: { type: 'string', description: '取用说明：这个凭据从哪来、谁能取、注意事项（不写值）。' },
      note: { type: 'string', description: '备注（为什么授权、谁同意的）。' },
      query: { type: 'string', description: 'check 用：按名称/类别/范围模糊匹配。' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: { ok: { type: 'boolean' }, decision: { type: 'string' }, text: { type: 'string' } },
    },
    render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
  },
  async execute(args) {
    try {
      return runGrant(args);
    } catch (error) {
      return { ok: false, text: `授权台账写入失败：${error && error.message ? error.message : String(error)}` };
    }
  },
};


const LESSON_TOOL = {
  name: 'lesson',
  description:
    '焦点台的经验库：踩过一次的坑、定下来的做法沉淀在这里（每步只注入标题，细节随取）。同一个坑第二次出现就 add 一条；攒够了 promote 成真正的 skill（写 ~/.dsh/skills/<name>/SKILL.md，下次会话就能被选中）。',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['add', 'list', 'update', 'retire', 'promote'],
        description: 'add=沉淀一条；list=查；update=改进；retire=退役（保留可查、不再注入）；promote=升级成 skill。',
      },
      id: { type: 'string', description: 'update / retire / promote 必填，形如 l-3。' },
      title: { type: 'string', description: 'add 必填：一句话说清这条经验（会被注入到每一步）。' },
      body: {
        type: 'string',
        description: '正文：什么时候会遇到、怎么判断、正确做法、为什么。写给人，也写给下一个 agent。',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: '便于检索的标签（如 dsh-plugin / git / postgres）。',
      },
      evidence: {
        type: 'string',
        description: '证据：文件:行、commit、命令输出 —— 没证据的经验容易变成迷信。',
      },
      source: { type: 'string', description: '出处焦点 id（f-12）。' },
      query: { type: 'string', description: 'list 用：全文模糊匹配。' },
      tag: { type: 'string', description: 'list 用：按标签精确过滤。' },
      all: { type: 'boolean', description: 'list 用：连退役的一起列。' },
      limit: { type: 'number', description: 'list 用：最多几条（默认 12）。' },
      name: { type: 'string', description: 'promote 用：skill 名（小写字母 / 数字 / 短横线）；不传就是 lesson-<id>。' },
      status: { type: 'string', enum: ['active', 'retired'], description: 'update 用：恢复或退役。' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' }, text: { type: 'string' } } },
    render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
  },
  async execute(args, exec) {
    const input = args && typeof args === 'object' ? args : {};
    const sessionId = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : '';
    try {
      const board = loadBoard();
      const result = lessonAction(board, input, sessionId, Date.now());
      // list 也会抬高「用过几次」，所以 list 也要落盘（经验自动升级靠这个计数）。
      if (result.ok) {
        if (textOf(input.action) !== 'list') {
          logAction(board, 'ai', `lesson-${textOf(input.action)}`, { lessonId: textOf(result.id) });
        }
        saveBoard(board);
      }
      return result;
    } catch (error) {
      return { ok: false, text: `经验库写入失败：${error && error.message ? error.message : String(error)}` };
    }
  },
};

const TOOLBOX_TOOL = {
  name: 'toolbox',
  description:
    '工具台账：CLI / MCP server / 可执行脚本 / 插件自带能力（focus、grant、lesson、toolbox）的留档。要用某个外部命令或不常用的入口前先 list 查，别凭记忆拼参数；新接上的工具用 add 留档（命令 + 用途 + 示例），退役用 retire。它只登记「怎么用」，不替你执行 —— 真跑还是走 shell 与授权。',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['add', 'list', 'update', 'retire', 'check', 'scan'],
        description: 'add=留档；list=查；update=改；retire=退役（保留可查）；check=只读探测命令在不在 PATH；scan=重新扫一遍本机（工具/经验/授权/凭证一起自动维护）。',
      },
      id: { type: 'string', description: 'update / retire / check 用：工具 id（t-3）或名字。' },
      name: { type: 'string', description: 'add 必填：工具名（psql / mcp:github / deploy.sh）。' },
      kind: { type: 'string', enum: ['cli', 'mcp', 'script', 'internal', 'http'], description: '哪一类，默认 cli。' },
      command: { type: 'string', description: '完整命令或调用方式（含常用参数），可留空只写用途。' },
      cwd: { type: 'string', description: '在哪个目录下用（不写就用当前工作区）。' },
      purpose: { type: 'string', description: '它能干什么、什么时候该用它（一句话）。' },
      example: { type: 'string', description: '一条能直接照着跑的例子。' },
      tags: { type: 'array', items: { type: 'string' }, description: '检索标签。' },
      query: { type: 'string', description: 'list 用：模糊匹配名字/用途/命令/示例/标签。' },
      limit: { type: 'number', description: 'list 用：最多几条（默认 12）。' },
      all: { type: 'boolean', description: 'list 用：连退役的一起列。' },
      status: { type: 'string', enum: ['active', 'retired'], description: 'update 用。' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' }, text: { type: 'string' } } },
    render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
  },
  async execute(args) {
    const input = args && typeof args === 'object' ? args : {};
    try {
      const board = loadBoard();
      const result = toolboxAction(board, input, Date.now());
      // list 也会抬高「用过几次」，所以 list 也要落盘（注入排序与退役判断都靠它）。
      if (result.ok) {
        if (textOf(input.action) !== 'list') {
          logAction(board, 'ai', `toolbox-${textOf(input.action)}`, { toolId: textOf(result.id) });
        }
        saveBoard(board);
      }
      return result;
    } catch (error) {
      return { ok: false, text: `工具台账写入失败：${error && error.message ? error.message : String(error)}` };
    }
  },
};

/* ------------------------------------------------------------------ */
/* 习惯（自动决策阈值）与项目大纲（内置可编辑，不再依赖 AI_GUARD）       */
/* ------------------------------------------------------------------ */

function autoConfig(board) {
  const raw = board && board.auto && typeof board.auto === 'object' ? board.auto : {};
  return {
    enabled: raw.enabled !== false,
    minHits: Math.max(1, Math.min(20, Number(raw.minHits) || AUTO_MIN_HITS)),
    ratio: Math.max(0.5, Math.min(1, Number(raw.ratio) || AUTO_MIN_RATIO)),
  };
}

/** 把 choiceLog 里学到的东西摊开给人看，而不是藏在代码里。 */
function habitsPayload() {
  const board = loadBoard();
  const raw = Array.isArray(board.choiceLog) ? board.choiceLog : [];
  // 老账本里混着「同题多次点击」的记录，按 itemId 只保留最后一次；读的时候不再污染。
  const lastByItem = new Map();
  for (const entry of raw) {
    const key = textOf(entry.itemId) || `anon-${entry.at}`;
    lastByItem.set(key, entry);
  }
  const log = [...lastByItem.values()];
  const map = new Map();
  for (const entry of log) {
    const label = textOf(entry.label);
    if (!label) continue;
    const row = map.get(label) || { label, count: 0, auto: 0, lastAt: 0 };
    row.count += 1;
    if (entry.auto) row.auto += 1;
    row.lastAt = Math.max(row.lastAt, Number(entry.at || 0));
    map.set(label, row);
  }
  const rows = [...map.values()].sort((a, b) => b.count - a.count).slice(0, 20);
  return {
    auto: autoConfig(board),
    total: log.length,
    rawTotal: raw.length,
    rows,
    recent: log.slice(-8).reverse(),
  };
}

async function habitRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') return sendJson(res, 200, habitsPayload());
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const board = loadBoard();
  if (body && body.clearLog === true) board.choiceLog = [];
  if (body && body.dedupe === true) board.choiceLog = dedupeChoiceLog(board.choiceLog).slice(-200);
  const cfg = autoConfig(board);
  board.auto = {
    enabled: body && body.enabled !== undefined ? Boolean(body.enabled) : cfg.enabled,
    minHits: body && body.minHits !== undefined ? Math.max(1, Math.min(20, Number(body.minHits) || cfg.minHits)) : cfg.minHits,
    ratio: body && body.ratio !== undefined ? Math.max(0.5, Math.min(1, Number(body.ratio) || cfg.ratio)) : cfg.ratio,
  };
  saveBoard(board);
  return sendJson(res, 200, habitsPayload());
}

/** 大纲：内置机制，可在面板里直接改；AI_GUARD 只作为「还没建自己的大纲」时的兼容来源。 */
function outlinePayload() {
  const globalPath = OUTLINE_GLOBAL();
  let text = '';
  try {
    text = fs.readFileSync(globalPath, 'utf8');
  } catch {
    text = '';
  }
  const parsed = parseOutlineSections(text);
  // 「信条」一节就是全部：解析到它时不要再把 maxims 用常量兜底补一遍，
  // 否则面板顶部会「15 条信条 + 12 条旧格言」重复展示（2026-11-06 实测 payload creed=15/maxims=12）。
  const creed = parsed.creed.length ? parsed.creed : parsed.maxims.length ? [] : CREED;
  const maxims = parsed.maxims.length ? parsed.maxims : parsed.creed.length ? [] : MAXIMS;
  return {
    base: homeDir(),
    path: '~/.dsh/focus-board/outline.md',
    absPath: globalPath,
    chars: text.length,
    text,
    // 机器级的文件，永远可编辑：换工作区也是同一份。
    editable: true,
    // 焦点台的灵魂 + 格言：**从文件解析**（面板与每步注入同源），缺节才回退常量。
    creed,
    maxims,
    mottos: parsed.mottos,
    sectionsFromFile: parsed.creed.length > 0 || parsed.maxims.length > 0 || parsed.mottos.length > 0,
    drift: outlineDriftOf(text),
    source: '焦点台大纲（DSH 级 · 跨工作空间 · 不依赖 AI_GUARD）',
  };
}

async function outlineRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') return sendJson(res, 200, outlinePayload());
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const text = textOf(body && body.text);
  // 永远写机器级那一份（~/.dsh/focus-board/outline.md），不再落到某个工作区里。
  const full = OUTLINE_GLOBAL();
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text, 'utf8');
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error) });
  }
  return sendJson(res, 200, outlinePayload());
}

/** POST /focus-board/outline/append：追加一句（幂等、写前备份、留痕）。 */
async function outlineAppendRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const out = appendOutlineEntry(body || {});
  if (!out.ok) return sendJson(res, 400, { error: out.error || 'append failed' });
  return sendJson(res, 200, { ...outlinePayload(), append: out });
}

/* ------------------------------------------------------------------ */
/* Gitee 维护：数据来源是 Gitee / 本地 git，不依赖对话                    */
/* 复用 opsgui 的 python 引擎（engine/opslib/gitee.py），不重复造轮子     */
/* ------------------------------------------------------------------ */

/* Gitee / 多仓维护这部分依赖「本机有一棵代码仓库根目录 + 一个 python 引擎」。
 * 这两样是可选集成，不是插件本体：不配置时整个 Gitee 子看板与部署子看板降级为
 * 「未配置」，账本 / 条带 / 调度 / 授权照常工作。配置来源见 pluginConfig()。 */

const GITEE_ENGINE_DIR = textOf(process.env.DSH_FOCUS_GITEE_ENGINE) || configText('giteeEngine');
const GITEE_PY = textOf(process.env.OPSCTL_PYTHON) || configText('python') || 'python';
const ARRAY_ROOT = textOf(process.env.DSH_FOCUS_ARRAY_ROOT) || configText('arrayRoot');
/** 主人名：注入给模型的规则里用它指代「人」。别人的机器上不该看见我的名字。 */
const OWNER = textOf(process.env.DSH_FOCUS_OWNER) || configText('owner') || '用户';

/**
 * 引擎里的 GITEE_TOKEN 可能已过期（实测 ls-remote 报 Incorrect username or password），
 * 所以只要涉及网络的 git 动作，一律用本机 git（走系统凭据管理器），不经过引擎的凭据注入。
 */
/**
 * 长期授权令牌的**地址**（不是值）：只在子进程环境里用，不打印、不复述、不写进任何文件或对话。
 * 令牌换新只改这一处；文件不存在就退回到系统凭据管理器。
 */
let cachedGitToken = null;
function secretToken() {
  if (cachedGitToken !== null) return cachedGitToken;
  cachedGitToken = '';
  const file = path.join(os.homedir(), '.dsh', 'secrets', 'focus-board.env');
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const matched = line.match(/^\s*GITEE_TOKEN\s*=\s*(.+?)\s*$/);
      if (matched) {
        cachedGitToken = matched[1].replace(/^["']|["']$/g, '').trim();
        break;
      }
    }
  } catch {
    /* 没有就不注入 */
  }
  return cachedGitToken;
}

function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const token = secretToken();
  if (token) {
    // 令牌只活在这次子进程里：清空继承的 helper，再塞一个只回显环境变量的 helper。
    env.GITEE_TOKEN = token;
    env.GIT_CONFIG_COUNT = '2';
    env.GIT_CONFIG_KEY_0 = 'credential.helper';
    env.GIT_CONFIG_VALUE_0 = '';
    env.GIT_CONFIG_KEY_1 = 'credential.helper';
    env.GIT_CONFIG_VALUE_1 = '!f() { echo "username=geraldyip"; echo "password=$GITEE_TOKEN"; }; f';
  }
  return env;
}

/* 后台动作登账：让界面能显示「插件正在忙」。全部是模块级，跨请求共享。 */
const BUSY = new Map();

function withBusy(label, fn) {
  const id = `${label}-${Date.now()}`;
  BUSY.set(id, { label, startedAt: Date.now() });
  const done = () => BUSY.delete(id);
  try {
    const result = fn();
    if (result && typeof result.then === 'function') return result.finally(done);
    done();
    return result;
  } catch (error) {
    done();
    throw error;
  }
}

/** 非阻塞版 git：用子进程事件回调，避免把宿主事件循环卡住（/gitee 曾因此 15s）。 */
function gitInAsync(dir, args, timeout = 120000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    let child;
    try {
      child = spawn('git', ['-c', 'core.quotepath=false', ...args], { cwd: dir, env: gitEnv() });
    } catch (error) {
      finish({ ok: false, out: '', err: String((error && error.message) || error).slice(0, 400), code: 1 });
      return;
    }
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已经结束 */
      }
      finish({ ok: false, out, err: '超时', code: 1 });
    }, timeout);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      if (out.length > 64 * 1024 * 1024) out = out.slice(-1024);
    });
    child.stderr.on('data', (chunk) => {
      err += chunk.toString();
      if (err.length > 8192) err = err.slice(-1024);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      finish({ ok: false, out, err: String((error && error.message) || error).slice(0, 400), code: 1 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const token = secretToken();
      const masked = token ? err.split(token).join('***') : err;
      finish({ ok: code === 0, out, err: masked.slice(0, 400), code: Number(code) });
    });
  });
}

/** 非阻塞版引擎调用（同样只为不再卡住宿主）。没配引擎就直接返回 null。 */
function runGiteeEngineAsync(args, timeout = 180000) {
  return new Promise((resolve) => {
    if (!GITEE_ENGINE_DIR) {
      resolve(null);
      return;
    }
    let child;
    try {
      child = spawn(GITEE_PY, ['ops.py', ...args], {
        cwd: GITEE_ENGINE_DIR,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });
    } catch {
      resolve(null);
      return;
    }
    let out = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已结束 */
      }
      resolve(null);
    }, timeout);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
    });
    child.stderr.on('data', () => {});
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', () => {
      clearTimeout(timer);
      const lines = String(out || '').split(/\r?\n/);
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index].trim();
        if (!line.startsWith('[') && !line.startsWith('{')) continue;
        try {
          resolve(JSON.parse(line));
          return;
        } catch {
          /* 继续往前找 */
        }
      }
      resolve(null);
    });
  });
}

function gitIn(dir, args, timeout = 120000) {
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      env: gitEnv(),
    });
    return { ok: true, out: String(out || '') };
  } catch (error) {
    const stderr = String((error && error.stderr) || (error && error.message) || error);
    // 令牌不该出现在任何返回里：出参前先抹掉
    const token = secretToken();
    const masked = token ? stderr.split(token).join('***') : stderr;
    return {
      ok: false,
      out: String((error && error.stdout) || ''),
      err: masked.slice(0, 400),
      code: error && typeof error.status === 'number' ? error.status : 1,
    };
  }
}

/** 项目名 → 本地仓库目录（新阵列 / 旧阵列 / ops 三处找）。没配 arrayRoot 就当没有。 */
function repoDirOf(project) {
  if (!ARRAY_ROOT || !textOf(project)) return '';
  const candidates = [
    path.join(ARRAY_ROOT, 'array', project),
    path.join(ARRAY_ROOT, project),
    path.join(ARRAY_ROOT, 'ops', project),
  ];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, '.git'))) return dir;
    } catch {
      /* ignore */
    }
  }
  return '';
}

function parseLsRemote(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length === 2 && parts[1].startsWith('refs/heads/')) {
      rows.push({ branch: parts[1].slice('refs/heads/'.length), sha: parts[0] });
    }
  }
  return rows;
}

/** 跑引擎命令，取输出里最后一行可解析的 JSON。没配引擎就返回空。 */
function runGiteeEngine(args, timeout = 180000) {
  if (!GITEE_ENGINE_DIR) return [];
  const out = execFileSync(GITEE_PY, ['ops.py', ...args], {
    cwd: GITEE_ENGINE_DIR,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  const lines = String(out || '').split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('[') && !line.startsWith('{')) continue;
    try {
      return JSON.parse(line);
    } catch {
      /* 继续往前找 */
    }
  }
  return null;
}

async function giteeStatus(fresh) {
  // 缓存 120 秒：状态页不再每次都跑引擎（它曾让 /gitee 慢到 15s 并卡住宿主）。
  const cached = giteeStatusCache;
  if (!fresh && cached && Date.now() - cached.at < 120000) return cached.payload;
  const rows = (await withBusy('Gitee 状态', () => runGiteeEngineAsync(['gitee', 'status', '--no-fetch', '--json']))) || [];
  const list = (Array.isArray(rows) ? rows : []).map((row) => ({
    ...row,
    dirtyCount: Array.isArray(row.changes) ? row.changes.length : 0,
    dirExists: Boolean(repoDirOf(row.project)),
  }));
  const payload = { rows: list, at: Date.now() };
  giteeStatusCache = payload;
  return payload;
}

let giteeStatusCache = null;

/** 主分支名：优先远端 HEAD，取不到就 main。 */
function mainBranchOf(dir) {
  const head = gitIn(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  const name = head.ok ? head.out.trim().replace(/^origin\//, '') : '';
  return name || 'main';
}

/**
 * 分支一览：远端分支 + 与主分支的领先/落后 + 冲突判定（merge-tree）+ 作者/时间/主题。
 * 全程用本机 git 与 commit sha（不改工作区），不再走引擎的凭据注入。
 */
function giteeBranches(project, opts = {}) {
  const dir = repoDirOf(project);
  if (!dir) return { project, rows: [], error: '本地没有这个仓库的 .git' };
  if (opts.fetch) gitIn(dir, ['fetch', '--quiet', 'origin', '+refs/heads/*:refs/remotes/origin/*'], 240000);

  const authError = (message) => ({
    project,
    rows: [],
    error: String(message || '').slice(0, 300),
    auth: true,
  });

  const ls = gitIn(dir, ['ls-remote', '--heads', 'origin'], 120000);
  let heads = ls.ok ? parseLsRemote(ls.out) : [];
  if (!ls.ok) {
    if (/Authentication failed|Incorrect username/i.test(ls.err || '')) {
      return authError(`Gitee 认证失败（本机凭据无效）：${ls.err}`);
    }
    heads = [];
  }
  if (heads.length === 0) {
    // 兜底：远端读不到就用本地分支，但明确标出来
    const local = gitIn(dir, ['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads/']);
    heads = local.ok
      ? local.out
          .split(/\r?\n/)
          .map((line) => line.trim().split(/\s+/))
          .filter((parts) => parts.length === 2)
          .map((parts) => ({ sha: parts[0], branch: parts[1] }))
      : [];
  }

  const mainBranch = mainBranchOf(dir);
  const mainSha = (heads.find((row) => row.branch === mainBranch) || {}).sha || '';
  const current = (gitIn(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).out || '').trim();
  const hasObject = (sha) => gitIn(dir, ['cat-file', '-e', `${sha}^{commit}`]).ok;

  const rows = heads.map((row) => {
    const isMain = row.branch === mainBranch;
    const out = {
      branch: row.branch,
      sha: row.sha,
      is_main: isMain,
      current: row.branch === current,
      ahead: 0,
      behind: 0,
      conflict: null,
      conflicts: [],
      files: 0,
      author: '',
      at: 0,
      subject: '',
      missing: false,
    };
    if (!hasObject(row.sha)) {
      out.missing = true;
      return out;
    }
    const meta = gitIn(dir, ['log', '-1', '--format=%an|%at|%s', row.sha]);
    if (meta.ok) {
      const [author, at, ...rest] = meta.out.trim().split('|');
      out.author = author || '';
      out.at = Number(at || 0) * 1000;
      out.subject = rest.join('|').slice(0, 120);
    }
    if (isMain || !mainSha) return out;
    const counts = gitIn(dir, ['rev-list', '--left-right', '--count', `${mainSha}...${row.sha}`]);
    if (counts.ok) {
      const [ahead, behind] = counts.out.trim().split(/\s+/);
      out.ahead = Number(ahead || 0);
      out.behind = Number(behind || 0);
    }
    const files = gitIn(dir, ['diff', '--name-only', `${mainSha}...${row.sha}`]);
    if (files.ok) out.files = files.out.split(/\r?\n/).filter(Boolean).length;
    // 领先若干提交、但内容与主分支完全一致 = 只是历史不同（常见于 squash/rebase 后），不是"待合并的改动"。
    out.identical = out.ahead > 0 && out.files === 0;
    const tree = gitIn(dir, ['merge-tree', '--write-tree', '--name-only', mainSha, row.sha]);
    if (tree.ok) {
      out.conflict = false;
    } else if (/CONFLICT/i.test(`${tree.out}${tree.err}`)) {
      out.conflict = true;
      out.conflicts = Array.from(
        new Set(
          `${tree.out}\n${tree.err}`
            .split(/\r?\n/)
            .map((line) => (line.match(/Merge conflict in (.+)$/) || line.match(/CONFLICT \([^)]+\): (.+)$/) || [])[1])
            .filter(Boolean)
            .map((name) => name.trim()),
        ),
      );
    }
    return out;
  });

  rows.sort((a, b) => (a.is_main === b.is_main ? a.branch.localeCompare(b.branch) : a.is_main ? -1 : 1));
  return { project, dir, main: mainBranch, rows, at: Date.now() };
}

/** 冲突包：把「这为什么冲突、两边各改了什么」写成一段可以直接发的任务。 */
function conflictPackage(repo, mainBranch, row) {
  const files = Array.isArray(row.conflicts) ? row.conflicts : [];
  return [
    `【Gitee 冲突判断】${repo} 的 ${row.branch} 合入 ${mainBranch} 有冲突，需要你判断怎么合。`,
    `分支状态：领先 ${row.ahead} 个提交 / 落后 ${row.behind} 个提交。`,
    `冲突文件（${files.length}）：${files.length ? files.join('、') : '（引擎没给出文件清单）'}`,
    '按《智能合并流程》（plugins/dsh-focus-board/docs/智能合并流程.md）处理：',
    `1) 在 ${repo} 里跑 \`git diff ${mainBranch}...${row.branch} -- <每个冲突文件>\` 看两边各自改了什么；`,
    '2) 按 AI_GUARD 的约定给出合并方案（保留谁 / 怎么拼），能确定就直接改并本地提交；',
    '3) UI 适配只做最小改动（真 token / 字号 ≥12 / transition 写明 / 组件收口），不改布局与信息结构；',
    '   协作者创作的页面在文件顶部加「✍ 协作者 <名字> 创作」署名与改动留痕（作者本人除外）；',
    '4) 主动迁移：分支里的 migrations/*.sql 归位到 app/api/<module>/migrations/ 并登记 superassets/migrations.yaml；',
    '   先查生产是否已有实体表：有则改名 *.local.sql + 运行时守卫、不进 manifest，生产不执行；',
    '5) 权限埋点（核心）：行级 RowScopeResolver(row:<schema>.<table>:<field>:)，列级 blocked_columns_of_user + 响应层裁剪；',
    '   未建 perm_row_level_configs 配置时行为必须不变；筛选选项也要按行级范围收敛；',
    '6) 验证：build / check:ui / audit:all --tier static / 部署后 /health + 接口探测；',
    '7) 合完把结果写回这条焦点（note + next）：改了哪些 UI、迁移怎么处置、权限埋点落在哪。',
    '拿不准且会改变现有可见性的（例如市场数据的行级维度）先取可关闭的保守默认并写清取舍，别硬收紧。',
  ].join('\n');
}

function createGiteeJudgeItem(repo, mainBranch, row, sessionId) {
  const board = loadBoard();
  const title = `Gitee 冲突判断：${repo} ${row.branch} → ${mainBranch}`;
  const existing = board.items.find((item) => isOpen(item) && item.title === title);
  if (existing) return { ok: true, id: existing.id, reused: true };
  board.seq += 1;
  const now = Date.now();
  const item = {
    id: `f-${board.seq}`,
    title: title.slice(0, 160),
    intent: `分支 ${row.branch} 与主分支 ${mainBranch} 冲突（${(row.conflicts || []).length} 个文件），由 DSH 判断合并方案。`,
    status: 'open',
    sessionId: textOf(sessionId),
    createdAt: now,
    updatedAt: now,
    notes: [],
    next: '按《智能合并流程》逐文件给方案：能定的直接改；UI 只做最小适配并加协作者署名；迁移归位并先查生产是否已有实体表；补行级+列级权限埋点（未建配置不改行为）。',
    artifacts: [],
    plan: [],
    links: [],
    kind: 'task',
    options: [],
    issues: [],
    stall: { owner: 'machine', note: '机器可读代码、可改；有异议的列给望月' },
    verify: { mode: 'machine', checklist: [], result: null },
    decision: null,
    conclusion: '',
    promptOverride: conflictPackage(repo, mainBranch, row),
    gitee: { repo, branch: row.branch, main: mainBranch, conflicts: row.conflicts || [] },
    source: 'gitee',
  };
  board.items.push(item);
  saveBoard(board);
  return { ok: true, id: item.id, reused: false };
}

/**
 * 本地未提交改动也值得一条焦点：它往往就是某个正在进行的工作（可能已经和某条焦点相关），
 * 至少要让它在账本里可见、带 gitee 标志，而不是只在 Gitee 页里安静地"跳过"。
 *
 * 2026-11-06（f-133）：这类条目以前是 human 车道 + 「要不要提交得你点头」——错的。
 * commit 不在 C 类（只有 push 才要授权），改动又基本都是某条在办工作的产物，
 * 机器完全能按文件路径/内容判归属。所以现在建成机机条目：机器自己映射、自己收口，
 * 映射不到才独立 commit；push 仍按发版仪式走。
 */
/**
 * f-341：同一批「未提交改动」被反复扫描时，不要每轮都刷新条目。
 *
 * 实测：superassets 那 3 处改动先后被 f-320、f-341 两条条目接手，每次盘查都把
 * updatedAt 推后、把标题里的数量重写一遍，条目永远不进 idle，于是「按文件映射归属」
 * 这段动作被重复派活、重复回答同一件事。现在加一份确认（`board.dirtyAcks[repo]`）：
 * 文件数与上次确认一致时只回 reused，不动 updatedAt、不改标题；只有数量变了才重新激活。
 * 另外 directionId 不再写死 d-8（那条方向已退役，写死会让新条目落进不再派活的方向）。
 */
function ensureDirtyItem(project, dirtyCount, mainBranch) {
  const board = loadBoard();
  const acks = board.dirtyAcks && typeof board.dirtyAcks === 'object' ? board.dirtyAcks : {};
  const ack = acks[project] && typeof acks[project] === 'object' ? acks[project] : null;
  if (ack && Number(ack.count) === Number(dirtyCount)) {
    return { ok: true, id: ack.itemId, reused: true, acked: true };
  }
  // 同一个 repo 的未提交改动只留一条：以前标题里带 dirtyCount，数量一变就又造一条。
  const existing = board.items.find(
    (item) =>
      isOpen(item) &&
      item.source === 'gitee' &&
      item.gitee &&
      !item.gitee.branch &&
      textOf(item.gitee.repo) === project,
  );
  if (existing) {
    const at = Date.now();
    existing.updatedAt = at;
    existing.noteDirtyCount = dirtyCount;
    existing.title = `${project} 有未提交改动（${dirtyCount} 处）`.slice(0, 160);
    // 数量变了才走到这里：把确认一起刷新，否则下一轮又会重复刷新一次。
    board.dirtyAcks = { ...acks, [project]: { count: dirtyCount, itemId: existing.id, at } };
    saveBoard(board);
    return { ok: true, id: existing.id, reused: true };
  }
  board.seq += 1;
  const now = Date.now();
  const item = {
    id: `f-${board.seq}`,
    title: `${project} 有未提交改动（${dirtyCount} 处）`.slice(0, 160),
    intent: `Gitee 盘查发现 ${project} 工作区有 ${dirtyCount} 处未提交改动。commit 不在 C 类（只有 push 才要授权），所以这条归机器自己判：先按文件路径/内容映射到在办条目，映射不到再独立收口。`,
    status: 'open',
    sessionId: '',
    createdAt: now,
    updatedAt: now,
    notes: [],
    next: '按未提交文件的路径与内容映射到在办条目（对着账本里在办条目的 next/artifacts 核）：映射得到就写进该条 note，不代替它提交；映射不到、且是文档/验收脚本，才独立 commit（push 仍走发版仪式）。',
    artifacts: [],
    plan: [
      { title: '列出未提交文件并归类', state: 'todo' },
      { title: '映射到在办条目（有就并进去，只写 note）', state: 'todo' },
      { title: '无归属的独立 commit（不 push）', state: 'todo' },
    ],
    links: [],
    kind: 'task',
    options: [],
    issues: [],
    lane: 'auto',
    directionId: '',
    origin: 'machine',
    stall: { owner: 'machine', note: '机器自判归属并收口；commit 不需要人点头，push 才要' },
    verify: { mode: 'machine', checklist: [], result: null },
    decision: null,
    conclusion: '',
    source: 'gitee',
    gitee: { repo: project, main: mainBranch || 'main', dirty: dirtyCount },
  };
  board.items.push(item);
  // f-341：记下这次确认 —— 文件数不变时下次盘查只回 reused，不再刷新条目。
  board.dirtyAcks = { ...acks, [project]: { count: dirtyCount, itemId: item.id, at: now } };
  saveBoard(board);
  return { ok: true, id: item.id, reused: false };
}

/**
 * 合并分支到主分支并打 CalVer tag、推送（等价于引擎的 gitee merge，但用本机 git 凭据）。
 * 只在望月点按钮（confirm:true）时执行；任何一步失败都回滚并如实返回。
 */
function giteeMerge(project, branch, sha) {
  const dir = repoDirOf(project);
  const steps = [];
  if (!dir) return { success: false, message: '本地没有这个仓库的 .git', steps };
  const dirty = gitIn(dir, ['status', '--porcelain', '-uno']);
  const dirtyLines = String(dirty.out || '').split(/\r?\n/).filter(Boolean);
  if (dirtyLines.length) {
    // f-929：自动合并前只把「已跟踪文件的改动」当拦路虎。未跟踪文件（截图/docs 产物）不参与 merge，
    // 以前把它们也算 dirty，superassets/supergate 这种工作区常带 untracked 的仓库就永远合不进去。
    return { success: false, reason: 'dirty', message: `工作区有 ${dirtyLines.length} 处已跟踪文件的未提交改动，先提交或清理`, steps };
  }
  const original = String(gitIn(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).out || '').trim();
  const main = mainBranchOf(dir);
  steps.push(`当前分支 ${original}，主分支 ${main}`);
  const fetched = gitIn(dir, ['fetch', '--quiet', 'origin'], 240000);
  if (!fetched.ok) return { success: false, message: `fetch 失败：${fetched.err}`, steps };
  const co = gitIn(dir, ['checkout', main]);
  if (!co.ok) return { success: false, message: `切到 ${main} 失败：${co.err}`, steps };
  const align = gitIn(dir, ['merge', '--ff-only', `origin/${main}`]);
  if (!align.ok) {
    // f-929：落后远端时先不合并 —— 否则在旧 main 上做 merge commit，推送会被拒，
    // 本地会堆出「永远推不上去」的合并提交。
    const behind = Number(String(gitIn(dir, ['rev-list', '--count', `${main}..origin/${main}`]).out || '0').trim()) || 0;
    if (behind > 0) {
      gitIn(dir, ['checkout', original]);
      return { success: false, message: `本地 ${main} 落后 origin/${main} ${behind} 个提交，先对齐再合并`, steps };
    }
    steps.push(`本地 ${main} 领先 origin/${main}（未推提交），继续合并`);
  } else {
    steps.push(`本地 ${main} 已对齐 origin/${main}`);
  }
  const merged = gitIn(dir, ['merge', '--no-ff', '--no-edit', textOf(sha) || `origin/${branch}`], 180000);
  if (!merged.ok) {
    const conflicts = String(gitIn(dir, ['diff', '--name-only', '--diff-filter=U']).out || '')
      .split(/\r?\n/)
      .filter(Boolean);
    gitIn(dir, ['merge', '--abort']);
    gitIn(dir, ['checkout', original]);
    return {
      success: false,
      reason: 'conflict',
      message: `合并被拒（${conflicts.length} 个冲突文件）或提交钩子拦截`,
      conflicts,
      steps,
      detail: merged.err,
    };
  }
  steps.push(`已合并 ${branch} → ${main}`);

  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const base = `v${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(now.getDate())}`;
  const taken = new Set(String(gitIn(dir, ['tag', '--list', `${base}*`]).out || '').split(/\r?\n/).filter(Boolean));
  let tag = base;
  let index = 2;
  while (taken.has(tag)) {
    tag = `${base}.${index}`;
    index += 1;
  }
  const made = gitIn(dir, ['tag', '-a', tag, '-m', `${tag} @ ${now.toISOString().slice(0, 16).replace('T', ' ')} - merge ${branch}`]);
  if (!made.ok) {
    gitIn(dir, ['checkout', original]);
    return { success: false, message: `打 tag 失败：${made.err}`, steps };
  }
  steps.push(`已打 tag ${tag}`);
  const pushMain = gitIn(dir, ['push', 'origin', main], 300000);
  const pushTag = gitIn(dir, ['push', 'origin', tag], 300000);
  const back = gitIn(dir, ['checkout', original]);
  if (back.ok) steps.push(`已切回 ${original}`);
  return {
    success: pushMain.ok && pushTag.ok,
    tag,
    steps,
    message: pushMain.ok && pushTag.ok ? '' : `推送失败：${(pushMain.err || '') || (pushTag.err || '')}`,
    pushed: { main: pushMain.ok, tag: pushTag.ok },
  };
}

/**
 * f-929：合并成功后的部署闸 —— 先看注册表里有没有这个项目、再看授权台账。
 * 纯函数（不 SSH），面板/单测都能先问「会部署到哪、授权过没有」。
 */
function deployPlanFor(project) {
  const reg = deployTargets();
  if (!reg.ok) return { ok: false, error: reg.error, targets: [] };
  const targets = (reg.targets || []).filter((target) => target.project === project);
  if (!targets.length) return { ok: false, skipped: 'no-target', targets: [] };
  const decision = checkGrant(loadGrants(), { category: 'deploy', scope: [project] }, Date.now());
  if (decision.decision !== 'allow') {
    return { ok: false, skipped: `grant-${decision.decision}`, why: decision.why, targets };
  }
  return { ok: true, targets, why: decision.why };
}

/** 按 tag 部署一个项目（backend/frontend/files 依次）；任一部分失败就停，避免前后端版本错位。 */
async function deployProject(project, tag) {
  const plan = deployPlanFor(project);
  if (!plan.ok) {
    return { ok: false, skipped: plan.skipped || '', error: plan.error || plan.why || '', parts: [] };
  }
  const parts = [];
  for (const target of plan.targets) {
    const outcome = await deployRun(project, target.part, tag, false);
    parts.push({
      part: target.part,
      ok: Boolean(outcome.success),
      error: outcome.error || '',
      needForce: Boolean(outcome.needForce),
      detail: (outcome.steps || [])
        .slice(-2)
        .map((step) => `${step.ok ? '✓' : '✗'}${step.name}`)
        .join(' '),
    });
    if (!outcome.success) break;
  }
  return { ok: parts.length > 0 && parts.every((part) => part.ok), parts, why: plan.why };
}

/** 部署失败值得一条焦点（同一项目只留一条 open 的，不按次数刷屏）。 */
function ensureDeployAlert(project, branch, tag, result) {
  const board = loadBoard();
  const title = `Gitee 自动部署失败：${project}`.slice(0, 160);
  const detail = `自动合并 ${branch} → main 成功并打了 tag ${tag}，但部署没通过：${
    (result.parts || [])
      .filter((part) => !part.ok)
      .map((part) => `${part.part}（${part.error || '失败'}）`)
      .join('；') || result.error || '未知原因'
  }。恢复判据：修好后对这个 tag 重新部署，回读 /health 与 git describe。`;
  const existing = board.items.find((item) => isOpen(item) && item.title === title);
  if (existing) {
    existing.updatedAt = Date.now();
    existing.notes = [...(existing.notes || []), { at: Date.now(), text: detail }].slice(-10);
    saveBoard(board);
    return existing.id;
  }
  board.seq += 1;
  const now = Date.now();
  const item = {
    id: `f-${board.seq}`,
    title,
    intent: `焦点台每天三次自动合并 + 部署：${project} 的 ${branch} 已合入 main 并打 tag ${tag}，但部署失败。`,
    status: 'open',
    sessionId: '',
    createdAt: now,
    updatedAt: now,
    notes: [{ at: now, text: detail }],
    next: '看部署步骤定位（依赖/构建/重启/健康检查），修好后重新部署该 tag 并回读。',
    artifacts: [],
    plan: [],
    links: [],
    kind: 'task',
    options: [],
    issues: [],
    lane: 'auto',
    directionId: '',
    origin: 'machine',
    stall: { owner: 'machine', note: '机器可自己重试；连续失败留在这里让人看见' },
    verify: { mode: 'machine', checklist: [], result: null },
    decision: null,
    conclusion: '',
    source: 'gitee',
    gitee: { repo: project, branch, main: 'main', tag },
  };
  board.items.push(item);
  saveBoard(board);
  return item.id;
}

/**
 * f-930：工作区有已跟踪改动时的合并通道 —— 在临时 worktree 里从 origin/main 合并分支。
 * 不 checkout 本地、不碰未提交改动；tag 在共享 refs 里，push 后 deploy 照常按 tag。
 * 为什么需要：协作方的分支常常等不及别人把工作区清干净，旧逻辑一遇 dirty 就整仓跳过。
 */
function giteeMergeIsolated(project, branch, sha) {
  const dir = repoDirOf(project);
  const steps = [];
  if (!dir) return { success: false, message: '本地没有这个仓库的 .git', steps };
  const fetched = gitIn(dir, ['fetch', '--quiet', 'origin'], 240000);
  if (!fetched.ok) return { success: false, message: `fetch 失败：${fetched.err}`, steps };
  const main = mainBranchOf(dir);
  const workdir = path.join(os.tmpdir(), `fb-merge-${project}-${Date.now().toString(36)}`);
  const add = gitIn(dir, ['worktree', 'add', '--detach', workdir, `origin/${main}`], 120000);
  if (!add.ok) return { success: false, message: `建临时 worktree 失败：${add.err}`, steps };
  steps.push(`临时 worktree 基于 origin/${main}（本地工作区不动）`);
  try {
    const merged = gitIn(workdir, ['merge', '--no-ff', '--no-edit', textOf(sha) || `origin/${branch}`], 180000);
    if (!merged.ok) {
      const conflicts = String(gitIn(workdir, ['diff', '--name-only', '--diff-filter=U']).out || '')
        .split(/\r?\n/)
        .filter(Boolean);
      gitIn(workdir, ['merge', '--abort']);
      return { success: false, reason: 'conflict', message: `隔离合并被拒（${conflicts.length} 个冲突文件）`, conflicts, steps, detail: merged.err };
    }
    steps.push(`已在隔离 worktree 合并 ${branch} → ${main}`);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const base = `v${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(now.getDate())}`;
    const taken = new Set(String(gitIn(dir, ['tag', '--list', `${base}*`]).out || '').split(/\r?\n/).filter(Boolean));
    let tag = base;
    let index = 2;
    while (taken.has(tag)) {
      tag = `${base}.${index}`;
      index += 1;
    }
    const made = gitIn(workdir, ['tag', '-a', tag, '-m', `${tag} @ ${now.toISOString().slice(0, 16).replace('T', ' ')} - merge ${branch} (isolated)`]);
    if (!made.ok) return { success: false, message: `打 tag 失败：${made.err}`, steps };
    steps.push(`已打 tag ${tag}`);
    // 显式 refspec：只推隔离 worktree 的合并结果，不把本地分支/工作区状态带出去。
    const pushMain = gitIn(workdir, ['push', 'origin', `HEAD:refs/heads/${main}`], 300000);
    const pushTag = gitIn(workdir, ['push', 'origin', `refs/tags/${tag}`], 300000);
    if (!pushMain.ok) gitIn(dir, ['tag', '-d', tag]);
    steps.push(pushMain.ok && pushTag.ok ? `已推送 ${main} 与 ${tag}` : '推送失败');
    return {
      success: pushMain.ok && pushTag.ok,
      tag,
      steps,
      isolated: true,
      message: pushMain.ok && pushTag.ok ? '' : `推送失败：${(pushMain.err || '') || (pushTag.err || '')}`,
      pushed: { main: pushMain.ok, tag: pushTag.ok },
    };
  } finally {
    gitIn(dir, ['worktree', 'remove', '--force', workdir]);
  }
}

async function giteeRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const url = new URL(req.url, 'http://127.0.0.1');
  const view = textOf(url.searchParams.get('view')) || 'status';
  try {
    if (req.method === 'GET') {
      if (view === 'branches') {
        const repo = textOf(url.searchParams.get('repo'));
        if (!repo) return sendJson(res, 400, { error: 'repo required' });
        return sendJson(res, 200, giteeBranches(repo, { fetch: url.searchParams.get('fetch') === '1' }));
      }
      return sendJson(res, 200, await giteeStatus(url.searchParams.get('fresh') === '1'));
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
    }
    const action = textOf(body && body.action);
    const repo = textOf(body && body.repo);
    if (action === 'branches') return sendJson(res, 200, giteeBranches(repo, { fetch: Boolean(body && body.fetch) }));
    if (action === 'judge') {
      const row = (body && body.row) || {};
      const mainBranch = textOf(body && body.main) || 'main';
      const created = createGiteeJudgeItem(repo, mainBranch, row, body && body.sessionId);
      return sendJson(res, 200, created);
    }
    if (action === 'unpushed') {
      const dir = repoDirOf(repo);
      if (!dir) return sendJson(res, 404, { error: 'no repo' });
      const log = gitIn(dir, ['log', '--oneline', `origin/${mainBranchOf(dir)}..HEAD`]);
      return sendJson(res, 200, { repo, commits: String(log.out || '').split(/\r?\n/).filter(Boolean) });
    }
    if (action === 'merge') {
      const branch = textOf(body && body.branch);
      if (!repo || !branch) return sendJson(res, 400, { error: 'repo/branch required' });
      if (body.confirm !== true) return sendJson(res, 400, { error: '需要 confirm:true（合并会打 tag 并推送）' });
      // 合并会 checkout → merge → 打 tag → push，属发版动作；只在望月点按钮时执行。
      return sendJson(res, 200, { result: giteeMerge(repo, branch) });
    }
    return sendJson(res, 400, { error: `unknown action ${action}` });
  } catch (error) {
    // 只回环可达的路由：带上栈，方便一次定位（不打凭据）。
    return sendJson(res, 500, {
      error: String((error && error.message) || error).slice(0, 400),
      stack: String((error && error.stack) || '').slice(0, 1600),
    });
  }
}

/* ------------------------------------------------------------------ */
/* 凭据管理：望月在面板里填一次，值只落在 ~/.dsh/secrets，AI 随取随用     */
/* 任何响应/错误里都不回显值；只回「有没有配、什么时候配的」。            */
/* ------------------------------------------------------------------ */

const SECRET_FILE = path.join(os.homedir(), '.dsh', 'secrets', 'focus-board.env');
const SECRET_META = path.join(os.homedir(), '.dsh', 'secrets', 'focus-board.meta.json');
const SECRET_KEYS = [
  { key: 'GITEE_TOKEN', label: 'Gitee 访问令牌', hint: '仓库读写、建仓、分支合并都用它；建议只勾 repo 权限', testable: true },
  { key: 'PYPI_TOKEN', label: 'PyPI 发布令牌', hint: 'twine 上传用；不填不影响其它功能', testable: false },
  { key: 'SSH_HOST', label: '部署目标主机', hint: '1 号机地址，如 172.20.28.29；填这条才会出现「部署」可用状态', testable: false, minLen: 3 },
  { key: 'SSH_PORT', label: 'SSH 端口', hint: '默认 22，可留空', testable: false, minLen: 1 },
  { key: 'SSH_USER', label: 'SSH 账号', hint: '默认 root', testable: false, minLen: 1 },
  { key: 'SSH_PASSWORD', label: 'SSH 密码', hint: '与私钥二选一；只写进 ~/.dsh/secrets/focus-board.env', testable: true, minLen: 4 },
  { key: 'SSH_KEY_PATH', label: 'SSH 私钥路径', hint: '可选，填了就用密钥登录（如 C:\\Users\\你\\.ssh\\id_rsa）', testable: true, minLen: 4 },
];

function readMeta() {
  try {
    return JSON.parse(fs.readFileSync(SECRET_META, 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeMeta(meta) {
  try {
    fs.mkdirSync(path.dirname(SECRET_META), { recursive: true });
    fs.writeFileSync(SECRET_META, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  } catch {
    /* 元信息丢了不影响取值 */
  }
}

/** 解析 env 文件：保留注释与其它键，只关心 KEY=VALUE 行。 */
function parseSecretFile() {
  const map = new Map();
  let text = '';
  try {
    text = fs.readFileSync(SECRET_FILE, 'utf8');
  } catch {
    text = '';
  }
  for (const line of text.split(/\r?\n/)) {
    const matched = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (matched) map.set(matched[1], matched[2]);
  }
  return { map, text };
}

function writeSecret(key, value) {
  const { text } = parseSecretFile();
  const lines = text ? text.split(/\r?\n/) : [
    '# 焦点台凭据（不在任何 git 仓库里；值只在 git 子进程里用，不回显、不进对话）',
  ];
  const next = [];
  let replaced = false;
  for (const line of lines) {
    const matched = line.match(/^\s*([A-Z0-9_]+)\s*=\s*/);
    if (matched && matched[1] === key) {
      next.push(`${key}=${value}`);
      replaced = true;
    } else if (line.trim() !== '' || next.length > 0) {
      next.push(line);
    } else {
      next.push(line);
    }
  }
  if (!replaced) {
    while (next.length && next[next.length - 1].trim() === '') next.pop();
    next.push(`${key}=${value}`);
  }
  fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true });
  fs.writeFileSync(SECRET_FILE, `${next.join('\n').replace(/\n+$/, '')}\n`, 'utf8');
  cachedGitToken = null;
  const meta = readMeta();
  meta[key] = { at: Date.now() };
  writeMeta(meta);
}

function clearSecret(key) {
  const { text } = parseSecretFile();
  const kept = text
    .split(/\r?\n/)
    .filter((line) => {
      const matched = line.match(/^\s*([A-Z0-9_]+)\s*=\s*/);
      return !(matched && matched[1] === key);
    })
    .join('\n')
    .replace(/\n+$/, '');
  fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true });
  fs.writeFileSync(SECRET_FILE, `${kept}\n`, 'utf8');
  cachedGitToken = null;
  const meta = readMeta();
  delete meta[key];
  writeMeta(meta);
}

/**
 * 自定义变量：与内置凭据同一份文件（~/.dsh/secrets/focus-board.env），
 * 但语义分开：内置那几条是「秘密，永不回显」；自定义这组默认是「配置，可看可改」，
 * 逐条勾「当秘密处理」后就跟内置一样只显示是否就位。
 * 来源：望月问「常用环境变量要不要单开一页」—— 不单开，以免两套页面各记一半。
 */
const CUSTOM_KEY_RE = /^[A-Z][A-Z0-9_]{1,60}$/;

function customVars() {
  const { map } = parseSecretFile();
  const meta = readMeta();
  const preset = new Set(SECRET_KEYS.map((entry) => entry.key));
  const rows = [];
  for (const [key, rawValue] of map) {
    if (preset.has(key) || !CUSTOM_KEY_RE.test(key)) continue;
    const secret = Boolean((meta[key] && meta[key].secret) === true);
    rows.push({
      key,
      secret,
      set: String(rawValue).trim() !== '',
      // 只有明确标成「非秘密」的才回显值：点一下就能复制去用。
      value: secret ? '' : String(rawValue),
      updatedAt: (meta[key] && meta[key].at) || 0,
    });
  }
  rows.sort((a, b) => a.key.localeCompare(b.key));
  return rows;
}

function secretsPayload() {
  const { map } = parseSecretFile();
  const meta = readMeta();
  const custom = customVars();
  const registered = new Set([...SECRET_KEYS.map((entry) => entry.key), ...custom.map((row) => row.key)]);
  // 哪条授权在引用这个变量名：机器补链接，人只补值。
  const byGrant = new Map();
  for (const grant of loadGrants().grants) {
    const parsed = parseSecretRef(grant.secretRef);
    if (parsed.kind !== 'env') continue;
    const key = parsed.target.toUpperCase();
    if (!byGrant.has(key)) byGrant.set(key, []);
    byGrant.get(key).push(grant.id);
  }
  return {
    file: '~/.dsh/secrets/focus-board.env',
    rows: SECRET_KEYS.map((entry) => ({
      key: entry.key,
      label: entry.label,
      hint: entry.hint,
      testable: Boolean(entry.testable),
      set: map.has(entry.key) && String(map.get(entry.key)).trim() !== '',
      updatedAt: (meta[entry.key] && meta[entry.key].at) || 0,
    })),
    custom,
    // 自动发现：从 env 文件里读到的变量名（值一律不读、不存、不回显）。
    auto: normalizeSecretIndex(loadBoard().secretIndex).map((row) => ({
      ...row,
      registered: registered.has(row.key),
      usedBy: byGrant.get(row.key) || [],
    })),
  };
}

function normalizeSecretIndex(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((row) => row && textOf(row.key))
    .slice(-200)
    .map((row) => ({
      key: textOf(row.key),
      source: textOf(row.source),
      at: Number(row.at || 0),
    }));
}

async function secretsRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') return sendJson(res, 200, secretsPayload());
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const key = textOf(body && body.key).toUpperCase();
  const allowed = SECRET_KEYS.map((entry) => entry.key);
  const isPreset = allowed.includes(key);
  // 自定义变量：名字像环境变量就收，值走同一套「写文件 + 不回显秘密」的逻辑。
  if (!isPreset && !CUSTOM_KEY_RE.test(key)) {
    return sendJson(res, 400, { error: `不认识的凭据 ${key || '（空）'}（自定义变量名要大写字母开头，只含 A-Z 0-9 _）` });
  }

  if (body && body.test === true) {
    if (key === 'SSH_PASSWORD' || key === 'SSH_KEY_PATH') {
      const probe = await sshRun('echo SSH_OK; uname -sr; systemctl --version 2>/dev/null | head -1', 30000);
      return sendJson(res, 200, { ok: probe.ok, detail: probe.ok ? probe.out || '连接成功' : probe.err });
    }
    if (key !== 'GITEE_TOKEN') return sendJson(res, 400, { error: '这条凭据没有连通性测试' });    cachedGitToken = null; // 测之前用最新的值
    const dir = repoDirOf('superportal');
    if (!dir) return sendJson(res, 200, { ok: false, detail: '本机找不到 superportal 仓库' });
    const ls = gitIn(dir, ['ls-remote', '--heads', 'origin'], 60000);
    if (!ls.ok) return sendJson(res, 200, { ok: false, detail: ls.err || 'ls-remote 失败' });
    const count = parseLsRemote(ls.out).length;
    return sendJson(res, 200, { ok: count > 0, detail: `能读到远端 ${count} 个分支` });
  }

  if (body && body.clear === true) {
    clearSecret(key);
    return sendJson(res, 200, secretsPayload());
  }

  const value = textOf(body && body.value);
  if (!value) return sendJson(res, 400, { error: '值是空的' });
  const preset = SECRET_KEYS.find((entry) => entry.key === key) || null;
  const minLen = preset ? Number(preset.minLen) || 8 : 1;
  if (value.length < minLen) return sendJson(res, 400, { error: `太短了（${key} 至少要 ${minLen} 个字符）` });
  writeSecret(key, value);
  if (!preset) {
    // 自定义变量：记一笔「是不是当秘密处理」，决定面板要不要回显值。
    const meta = readMeta();
    meta[key] = { at: Date.now(), custom: true, secret: Boolean(body && body.secret === true) };
    writeMeta(meta);
  }
  // 响应里只回元信息；秘密的值绝不回显
  return sendJson(res, 200, secretsPayload());
}

/* ---------------- Gitee 每 5 分钟盘查 + 自动合并（望月 2026-11-04 指令） ---------------- */
/* 规则：分支有更新（领先>0 且有文件差异）时——无冲突直接合并到 main；有冲突则建一条
   「整合」焦点交给 DSH 读代码处理，整合出语义矛盾再由它留一条请示人的焦点。 */

/* f-929（2026-11-13 望月）：固定每天三次（11:30 / 15:00 / 18:00）合并分支到 main + 部署。
   slots 为空数组 = 回到旧的「每 intervalMin 分钟盘查一次」；deploy=true 时合并推送成功后按 tag 部署。 */
const GITEE_AUTO_DEFAULT = {
  autoMerge: true,
  intervalMin: 180,
  slots: ['11:30', '15:00', '18:00'],
  deploy: true,
  lastRun: 0,
  lastReason: '',
  lastSlot: '',
  slotLog: [],
  log: [],
  whitelist: ['dev/*', 'hotfix/*', 'fix/*'],
};

/** 「11:30」→ 690（当天第几分钟）；非法返回 -1。 */
function slotMinutes(label) {
  const match = textOf(label).match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return -1;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return -1;
  return hours * 60 + minutes;
}

/** 接受数组或 "11:30,15:00,18:00" 文本：去非法、去重、按时间升序。空数组是合法值（=关掉固定时刻）。 */
function normalizeSlots(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，\s]+/) : [];
  const out = [];
  for (const entry of list) {
    const minutes = slotMinutes(entry);
    if (minutes < 0) continue;
    const label = `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    if (!out.includes(label)) out.push(label);
  }
  out.sort((a, b) => slotMinutes(a) - slotMinutes(b));
  return out;
}

function dayKeyOf(now) {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/**
 * 到点判定（本地时区，服务器就是 +08）：
 * - 已过最近一个时刻、且今天还没为它跑过 → 返回 due；
 * - 进程睡过头（比如 15:20 才启动）只补跑一次，把更早漏掉的时刻记进 missed，不连跑三次；
 * - 每个时刻一天只跑一次：lastSlot 形如 "2026-11-13 15:00"。
 */
function giteeSlotDue(cfg, now = Date.now()) {
  const slots = Array.isArray(cfg && cfg.slots) ? cfg.slots : [];
  if (!slots.length) return null;
  const date = new Date(now);
  const minutes = date.getHours() * 60 + date.getMinutes();
  const day = dayKeyOf(now);
  const passed = slots.filter((slot) => slotMinutes(slot) <= minutes);
  if (!passed.length) return null;
  const latest = passed[passed.length - 1];
  const last = textOf(cfg && cfg.lastSlot);
  if (last === `${day} ${latest}`) return null;
  const missed = passed.filter((slot) => last !== `${day} ${slot}`);
  return { at: now, day, slot: latest, missed, catchUp: missed.length > 1 };
}

function branchAllowed(patterns, branch) {
  const name = textOf(branch);
  if (!name) return false;
  const list = Array.isArray(patterns) ? patterns : [];
  return list.some((pattern) => {
    const raw = textOf(pattern);
    if (!raw) return false;
    if (raw === '*') return true;
    const star = raw.indexOf('*');
    if (star < 0) return raw === name;
    return name.startsWith(raw.slice(0, star)) && name.endsWith(raw.slice(star + 1));
  });
}

function giteeCfg(board) {
  const raw = board && board.gitee && typeof board.gitee === 'object' ? board.gitee : {};
  return {
    autoMerge: raw.autoMerge !== false,
    intervalMin: Math.max(1, Math.min(720, Number(raw.intervalMin) || 180)),
    // slots 缺省 = 默认三次；显式 [] = 关掉固定时刻、回到 intervalMin 盘查。
    slots: raw.slots === undefined ? GITEE_AUTO_DEFAULT.slots.slice() : normalizeSlots(raw.slots),
    deploy: raw.deploy !== false,
    lastRun: Number(raw.lastRun || 0),
    lastReason: textOf(raw.lastReason),
    lastSlot: textOf(raw.lastSlot),
    slotLog: Array.isArray(raw.slotLog) ? raw.slotLog.slice(0, 30) : [],
    whitelist: Array.isArray(raw.whitelist) && raw.whitelist.length ? raw.whitelist.map((entry) => textOf(entry)).filter(Boolean) : GITEE_AUTO_DEFAULT.whitelist.slice(),
    log: Array.isArray(raw.log) ? raw.log.slice(0, 60) : [],
  };
}

let giteeTickBusy = false;

/** 盘查一轮（合并 → 推送 → 部署）：返回逐条动作，并写进账本 gitee.log / slotLog。 */
async function giteeAutoTick(reason, opts = {}) {
  if (giteeTickBusy) return { skipped: '上一轮还没跑完' };
  const board = loadBoard();
  const cfg = giteeCfg(board);
  if (!cfg.autoMerge) return { skipped: '自动合并已关闭' };
  const deployEnabled = opts.deploy === undefined ? cfg.deploy : Boolean(opts.deploy);
  const slot = opts.slot && opts.slot.slot ? opts.slot : null;
  giteeTickBusy = true;
  const actions = [];
  const deploys = [];
  try {
    const projects = ((await withBusy('Gitee 盘查', () => giteeStatus(false))).rows || [])
      .filter((row) => row.status === 'ok')
      .map((row) => row.project);
    for (const project of projects) {
      const dirPath = repoDirOf(project);
      if (!dirPath) continue;
      // 只数已跟踪文件的改动：untracked 产物不该挡住合并（f-929）。
      const dirtyCount = String(gitIn(dirPath, ['status', '--porcelain', '-uno']).out || '')
        .split(/\r?\n/)
        .filter(Boolean).length;
      const snap = giteeBranches(project, { fetch: true });
      if (snap.error) {
        actions.push({ at: Date.now(), project, action: 'skip', detail: snap.error });
        continue;
      }
      // 同一项目内按分支最后提交从旧到新合并：先合老的，后面的分支更容易顺着合上。
      const rows = (snap.rows || [])
        .filter((row) => !row.is_main && !row.missing && row.ahead > 0 && row.files > 0) // 没有真实改动
        .filter((row) => {
          if (branchAllowed(cfg.whitelist, row.branch)) return true;
          actions.push({ at: Date.now(), project, branch: row.branch, action: 'outside-whitelist', files: row.files });
          return false;
        })
        .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0) || a.branch.localeCompare(b.branch));
      for (const row of rows) {
        if (row.conflict === true) {
          const created = createGiteeJudgeItem(project, snap.main || 'main', row, '');
          actions.push({ at: Date.now(), project, branch: row.branch, action: 'judge', id: created.id, reused: Boolean(created.reused), files: row.conflicts.length });
          continue;
        }
        if (row.conflict !== false) {
          actions.push({ at: Date.now(), project, branch: row.branch, action: 'skip', detail: 'merge-tree 没给出冲突判定' });
          continue;
        }
        // f-929：自动合并会 push main + tag，先按授权台账核 git-push；没授权就只登记不动手。
        const push = checkGrant(loadGrants(), { category: 'git-push', scope: [project] }, Date.now());
        if (push.decision !== 'allow') {
          actions.push({ at: Date.now(), project, branch: row.branch, action: 'push-hold', detail: `推送未授权：${push.why}` });
          continue;
        }
        let merged = giteeMerge(project, row.branch, row.sha);
        let isolated = false;
        if (!merged.success && merged.reason === 'dirty') {
          // f-930：本地工作区脏不再整仓跳过 —— 到临时 worktree 里合，不碰别人未提交的改动。
          merged = giteeMergeIsolated(project, row.branch, row.sha);
          isolated = true;
          if (!merged.success && merged.reason === 'conflict') {
            const created = createGiteeJudgeItem(project, snap.main || 'main', { ...row, conflict: true, conflicts: merged.conflicts || [] }, '');
            actions.push({
              at: Date.now(),
              project,
              branch: row.branch,
              action: 'judge',
              id: created.id,
              reused: Boolean(created.reused),
              files: (merged.conflicts || []).length,
              isolated: true,
            });
            continue;
          }
          if (!merged.success) {
            const dirty = ensureDirtyItem(project, dirtyCount, snap.main);
            actions.push({ at: Date.now(), project, action: 'dirty', id: dirty.id, detail: merged.message });
            continue;
          }
        }
        const action = {
          at: Date.now(),
          project,
          branch: row.branch,
          action: 'merge',
          ok: Boolean(merged.success),
          tag: merged.tag || '',
          isolated,
          detail: merged.message || (merged.steps || []).join('；').slice(0, 300),
        };
        if (merged.success && deployEnabled) {
          const deployed = await deployProject(project, merged.tag);
          action.deploy = {
            ok: Boolean(deployed.ok),
            skipped: deployed.skipped || '',
            error: deployed.error || '',
            parts: (deployed.parts || []).map((part) => ({
              part: part.part,
              ok: Boolean(part.ok),
              error: part.error || '',
              detail: part.detail || '',
            })),
          };
          deploys.push({ at: Date.now(), project, branch: row.branch, tag: merged.tag, ...deployed });
          if (!deployed.ok && !deployed.skipped) {
            action.alert = ensureDeployAlert(project, row.branch, merged.tag, deployed);
            // 部署失败就停在这个项目：再合下去只会把更多分支堆到没起来的服务上。
            actions.push(action);
            break;
          }
        }
        actions.push(action);
      }
    }
  } finally {
    giteeTickBusy = false;
  }
  const fresh = loadBoard();
  const now = Date.now();
  const cfgNow = giteeCfg(fresh);
  const mergedCount = actions.filter((action) => action.action === 'merge' && action.ok).length;
  const judgeCount = actions.filter((action) => action.action === 'judge').length;
  const deployOk = deploys.filter((entry) => entry.ok).length;
  const deployFailed = deploys.filter((entry) => !entry.ok && !entry.skipped).length;
  const deploySkipped = deploys.filter((entry) => entry.skipped).length;
  logAction(fresh, 'scheduler', slot ? 'gitee-slot' : 'gitee-audit', {
    reason: textOf(reason) || 'timer',
    slot: slot ? slot.slot : '',
    actions: actions.length,
    merged: mergedCount,
    deploys: deploys.length,
    deployOk,
  });
  const slotLog = slot
    ? [
        {
          at: now,
          day: slot.day,
          slot: slot.slot,
          missed: slot.missed || [],
          merged: mergedCount,
          judged: judgeCount,
          held: actions.filter((action) => action.action === 'push-hold').length,
          deployOk,
          deployFailed,
          deploySkipped,
        },
        ...cfgNow.slotLog,
      ].slice(0, 30)
    : cfgNow.slotLog;
  fresh.gitee = {
    ...cfgNow,
    lastRun: now,
    lastReason: textOf(reason) || 'timer',
    ...(slot ? { lastSlot: `${slot.day} ${slot.slot}` } : {}),
    slotLog,
    log: [...actions.map((action) => ({ ...action, at: action.at || now })), ...cfgNow.log].slice(0, 60),
  };
  saveBoard(fresh);
  return { at: now, actions, deploys, slot: slot ? { day: slot.day, slot: slot.slot, missed: slot.missed } : null };
}

async function giteeAutoRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  let body = {};
  if (req.method === 'POST') {
    try {
      body = await readBody(req);
    } catch (error) {
      return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
    }
  }
  const board = loadBoard();
  const cfg = giteeCfg(board);
  let changed = false;
  if (body && body.enabled !== undefined) {
    board.gitee = { ...cfg, autoMerge: Boolean(body.enabled) };
    changed = true;
  }
  if (body && body.deploy !== undefined) {
    board.gitee = { ...(board.gitee || cfg), deploy: Boolean(body.deploy) };
    changed = true;
  }
  if (body && body.slots !== undefined) {
    board.gitee = { ...(board.gitee || cfg), slots: normalizeSlots(body.slots) };
    changed = true;
  }
  if (body && body.whitelist !== undefined) {
    const list = (Array.isArray(body.whitelist) ? body.whitelist : String(body.whitelist).split(/[,，\s]+/))
      .map((entry) => textOf(entry))
      .filter(Boolean);
    if (list.length) {
      board.gitee = { ...(board.gitee || cfg), whitelist: list };
      changed = true;
    }
  }
  if (changed) saveBoard(board);
  if (body && body.run === true) {
    // 手动「立即盘查」与定时同口径：配置里开了部署就一起部署。
    const result = await giteeAutoTick('manual', { deploy: giteeCfg(loadBoard()).deploy });
    return sendJson(res, 200, { cfg: giteeCfg(loadBoard()), result });
  }
  return sendJson(res, 200, { cfg: giteeCfg(loadBoard()) });
}

/* ---------------- 会话变动检测：支持「对话变了就自动重新判断」 ---------------- */
/* 只看会话文件的 mtime（不读内容）：对话动过 → 账本里的结论可能已经过时。 */

let sessionIndexCache = { at: 0, map: new Map() };
// f-241：会话体积（压缩后字节）。机机会话越跑越长，历史 15.8MB 时每轮输入基本顶到窗口上限。
let sessionSizeCache = { at: 0, map: new Map() };

function sessionSizes() {
  if (Date.now() - sessionSizeCache.at < 60000) return sessionSizeCache.map;
  const map = new Map();
  // DSH_HOME 优先：单测里用它指到临时目录，别去扫真账本的会话。
  const root = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions');
  try {
    for (const ws of fs.readdirSync(root)) {
      let entries = [];
      try {
        entries = fs.readdirSync(path.join(root, ws), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(root, ws, entry.name);
        let fileName = '';
        try {
          fileName = fs.readdirSync(dir).find((name) => /^session.*\.jsonl\.zstd$/.test(name)) || '';
        } catch {
          continue;
        }
        if (!fileName) continue;
        try {
          map.set(entry.name, fs.statSync(path.join(dir, fileName)).size);
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* 没有会话目录就当作 0 */
  }
  sessionSizeCache = { at: Date.now(), map };
  return map;
}

/** 某条会话的历史体积（压缩后字节；0 = 找不到文件）。 */
function sessionBytesOf(sessionId) {
  const id = textOf(sessionId);
  if (!id) return 0;
  return Number(sessionSizes().get(id) || 0);
}

/** 会话历史超过这个体积就换新会话（压缩后 2.5MB ≈ 解压 ~7MB / 上千条记录）。 */
const SESSION_MAX_BYTES = Math.round(2.5 * 1024 * 1024);

function sessionIndex() {
  if (Date.now() - sessionIndexCache.at < 30000) return sessionIndexCache.map;
  const map = new Map();
  const root = path.join(os.homedir(), '.dsh', 'sessions');
  try {
    for (const ws of fs.readdirSync(root)) {
      let entries = [];
      try {
        entries = fs.readdirSync(path.join(root, ws), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(root, ws, entry.name);
        let fileName = '';
        try {
          fileName = fs.readdirSync(dir).find((name) => /^session.*\.jsonl\.zstd$/.test(name)) || '';
        } catch {
          continue;
        }
        if (!fileName) continue;
        try {
          map.set(entry.name, fs.statSync(path.join(dir, fileName)).mtimeMs);
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* 没有会话目录就当作没有变动 */
  }
  sessionIndexCache = { at: Date.now(), map };
  return map;
}

/* ---------------- 新增 AI 回答检测：只认「回答」，不认提示词 ---------------- */
/*
 * v0.60 及以前：会话文件 mtime 一动就等于「对话变了」，于是整条对话的焦点全部排「重新判断」。
 * 人发提示词算、插件自己发包算、机器答一句也算 —— 太轻易，token 花在大量无关条目上
 * （2026-11-04 望月判定「机制太轻易」）。
 *
 * v0.61 起：只读 AI 的**成稿回答**（assistant/message 且不含 tool-call），拿回答正文去比对每条
 * 焦点自己的关键词信号，命中够分的才排「重新判断」。插件自己发的【重新判断】/【自动推进】不算。
 */

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ANSWER_TAIL_BYTES = 1024 * 1024; // 先只读文件尾部 1MB（实测：14MB 会话 ~30ms，够拿到最近 5 条回答）
const ANSWER_TAIL_MAX = 8 * 1024 * 1024; // 尾部找不到再退到 8MB，最后才读全文
const ANSWER_LIMIT = 3; // 每条焦点每次最多回看 3 条回答
const ANSWER_TEXT_MAX = 4000; // 只取回答开头（先结论后依据，开头就够判相关）
const SIGNAL_TOKEN_MAX = 420; // 单条焦点的信号上限，防止长文档把扫描拖慢
const SIGNAL_STOP = new Set([
  'focus',
  'update',
  'close',
  'open',
  'drop',
  'list',
  'review',
  'decide',
  'auto',
  'brief',
  'note',
  'notes',
  'step',
  'plan',
  'link',
  'links',
  'item',
  'items',
  'task',
  'true',
  'false',
  'null',
  'undefined',
  'http',
  'https',
  'www',
  'com',
  'the',
  'and',
  'for',
  'with',
  'from',
  'this',
  'that',
  'json',
  'yaml',
  'html',
]);

let sessionFileCache = { at: 0, map: new Map() };
const answerCache = new Map();

/** 会话 id → 会话文件路径（与 sessionIndex 同源，只读目录）。 */
function sessionFiles() {
  if (Date.now() - sessionFileCache.at < 30000) return sessionFileCache.map;
  const map = new Map();
  const root = path.join(os.homedir(), '.dsh', 'sessions');
  try {
    for (const ws of fs.readdirSync(root)) {
      let entries = [];
      try {
        entries = fs.readdirSync(path.join(root, ws), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(root, ws, entry.name);
        let fileName = '';
        try {
          fileName = fs.readdirSync(dir).find((name) => /^session.*\.jsonl\.zstd$/.test(name)) || '';
        } catch {
          continue;
        }
        if (fileName) map.set(entry.name, path.join(dir, fileName));
      }
    }
  } catch {
    /* 没有会话目录 */
  }
  sessionFileCache = { at: Date.now(), map };
  return map;
}

/** DSH 的会话文件是「多帧 zstd 追加」：只读尾部若干字节，按 magic 切帧解压（首帧可能被截断，跳过）。 */
function transcriptTailLines(file, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    if (len <= 0) return [];
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const whole = size <= maxBytes;
    const from = whole ? 0 : buf.indexOf(ZSTD_MAGIC, 0);
    if (from < 0) return [];
    const offsets = [];
    let at = buf.indexOf(ZSTD_MAGIC, from);
    while (at !== -1) {
      offsets.push(at);
      at = buf.indexOf(ZSTD_MAGIC, at + 4);
    }
    const parts = [];
    for (let i = 0; i < offsets.length; i += 1) {
      const slice = buf.subarray(offsets[i], i + 1 < offsets.length ? offsets[i + 1] : buf.length);
      try {
        parts.push(zlib.zstdDecompressSync(slice));
      } catch {
        /* 半帧（上一帧被截断）跳过 */
      }
    }
    return Buffer.concat(parts).toString('utf8').split('\n').slice(1);
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** 会话文件开头几帧（权限预设写在会话开头，只读尾部会漏掉）。 */
function transcriptHeadLines(file, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    if (len <= 0) return [];
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, 0);
    const offsets = [];
    let at = buf.indexOf(ZSTD_MAGIC, 0);
    while (at !== -1) {
      offsets.push(at);
      at = buf.indexOf(ZSTD_MAGIC, at + 4);
    }
    const parts = [];
    for (let i = 0; i < offsets.length; i += 1) {
      const slice = buf.subarray(offsets[i], i + 1 < offsets.length ? offsets[i + 1] : buf.length);
      try {
        parts.push(zlib.zstdDecompressSync(slice));
      } catch {
        /* 末尾半帧（读窗口截断）跳过 */
      }
    }
    return Buffer.concat(parts).toString('utf8').split('\\n').filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** 从 `from` 前面最近的 `{` 起，取出把花括号配平的那个 JSON 对象。 */
function jsonObjectAt(text, from) {
  const open = text.lastIndexOf('{', from);
  if (open < 0) return '';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return '';
}

/**
 * 会话的沙箱模式：DSH 的 permissions.currentValue 由三条 whole-value 事件折叠
 * （permission/preset、sandbox/mode、approval/policy），这里只关心 sandbox/mode 的最后一次值。
 * 为什么需要它：workspace-write 在这台机器上起 bash 必崩 0xC0000142（l-69/l-79），
 * 而旧会话会一直挂着旧预设——机器每轮派活都落回它，永远等不到人点「批准」。
 * 为什么不用逐行 JSON.parse：会话文件是多帧 zstd 追加，帧边界会把几条记录粘在同一「行」里
 * （实测：session 头 + permission/preset + sandbox/mode 三连），逐行解析会把权限事件漏掉。
 */
function pickSandboxMode(lines) {
  const text = (Array.isArray(lines) ? lines : []).join('\n');
  if (!text || text.indexOf('sandbox/mode') === -1) return '';
  const re = /"type"\s*:\s*"sandbox\/mode"/g;
  let match = null;
  let hit = re.exec(text);
  while (hit) {
    match = hit;
    hit = re.exec(text);
  }
  if (!match) return '';
  try {
    const rec = JSON.parse(jsonObjectAt(text, match.index));
    return rec && rec.type === 'sandbox/mode' ? textOf(rec.data && rec.data.mode) : '';
  } catch {
    return '';
  }
}

/** 只认「已知会崩」的沙箱形态；未知（新会话还没写事件）一律放行，别把好会话误杀。 */
function isBadSandboxMode(mode) {
  return textOf(mode) === 'workspace-write';
}

function sessionSandboxMode(sessionId) {
  const sid = textOf(sessionId);
  if (!sid) return '';
  const file = sessionFiles().get(sid);
  if (!file) return '';
  return pickSandboxMode([...transcriptHeadLines(file, 128 * 1024), ...transcriptTailLines(file, 256 * 1024)]);
}

/** 一条 message 里抽出文字 + 是否含工具调用（含 tool-call 的是过程步，不是成稿回答）。 */
function messageSpeech(message) {
  const content = message && Array.isArray(message.content) ? message.content : [];
  const texts = [];
  let hasTool = false;
  for (const block of content) {
    if (!block) continue;
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    if (block.type === 'tool-call') hasTool = true;
  }
  return { text: texts.join('\n').trim(), hasTool };
}

/**
 * 只留「正文」：表格行一律丢掉。
 * 原因很实在——每条答复结尾都会附一张焦点台小表，表里逐行列着所有条目的 id / 标题 / 下一步；
 * 不剔掉它，任何一条回答都会「命中所有焦点」（v0.61 实测，5 条焦点被同一张表全部点亮）。
 */
function proseOnly(text) {
  return textOf(text)
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('|')) return false; // 表格行
      if (/^[-:|\s]+$/.test(trimmed)) return false; // 表格分隔行
      return true;
    })
    .join('\n')
    .slice(0, ANSWER_TEXT_MAX);
}

/** 会话最近几条「成稿回答」：seq / 时间 / 正文 / 是不是插件自己催出来的。 */
function transcriptAnswers(sessionId) {
  const sid = textOf(sessionId);
  if (!sid) return [];
  const file = sessionFiles().get(sid);
  if (!file) return [];
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return [];
  }
  const key = `${sid}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
  if (answerCache.has(key)) return answerCache.get(key);
  const parse = (lines) => {
    let lastUser = '';
    let sawPluginPrompt = false;
    let sawHumanPrompt = false;
    const answers = [];
    for (const line of lines) {
      if (!line) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec.type === 'user/message') {
        lastUser = messageSpeech(rec.data && rec.data.message).text;
        if (PLUGIN_MARKS.some((mark) => lastUser.indexOf(mark) !== -1)) sawPluginPrompt = true;
        continue;
      }
      // 真正的人话与插件注入都落在这里（DSH 把提示词记成 agent/inbox/spliced，并且每步还会
      // 再插一条 user/message 的运行时上下文）。所以「上一条用户文本」靠不住 ——
      // 改成累计标记：这一轮里出现过【重新判断】/【自动推进】，答案就算插件催出来的。
      if (rec.type === 'agent/inbox/spliced') {
        const inserted = rec.data && Array.isArray(rec.data.inserted) ? rec.data.inserted : [];
        const text = inserted
          .map((message) => messageSpeech(message).text)
          .filter(Boolean)
          .join('\n');
        if (text) {
          lastUser = text;
          if (PLUGIN_MARKS.some((mark) => lastUser.indexOf(mark) !== -1)) sawPluginPrompt = true;
          else sawHumanPrompt = true;
        }
        continue;
      }
      if (rec.type !== 'assistant/message') continue;
      const speech = messageSpeech(rec.data && rec.data.message);
      if (speech.hasTool || !speech.text) continue;
      answers.push({
        seq: Number(rec.seq || 0),
        at: Number(rec.time || 0),
        text: proseOnly(speech.text),
        fromPlugin: sawPluginPrompt,
        // 尾部窗口是从文件中间截的：这一轮的发问可能落在窗口之前 → 只能靠时间窗兜底。
        unknown: !sawPluginPrompt && !sawHumanPrompt,
      });
      sawPluginPrompt = false;
      sawHumanPrompt = false;
    }
    return answers;
  };
  // 尾部 1MB 就够（通常是几帧）；找不到再退到 8MB，最后才读全文。都是同步读，但只读尾部。
  let found = [];
  for (const budget of [ANSWER_TAIL_BYTES, ANSWER_TAIL_MAX, stat.size]) {
    const answers = parse(transcriptTailLines(file, budget));
    if (answers.length > 0) {
      found = answers.slice(-ANSWER_LIMIT);
      break;
    }
    if (budget >= stat.size) break;
  }
  if (answerCache.size > 32) answerCache.clear();
  answerCache.set(key, found);
  return found;
}

/**
 * 一条会话最近发生的事：发了什么提示词、调了哪些工具（参数 + 输出）、回了什么话、这一轮怎么结束的。
 * 「看全貌」用它 —— 只看条目上那几行字，根本没法验证机器昨晚到底干了什么。
 *
 * item 给了就只留「这一条那一轮」：以提示词为界，提示词里提到这条 id 的那一段才算它的。
 */
function transcriptTrace(sessionId, limit = 60, itemId = '') {
  const sid = textOf(sessionId);
  const wantItem = textOf(itemId);
  if (!sid) return { sessionId: '', events: [], file: '', item: wantItem };
  const file = sessionFiles().get(sid);
  if (!file) return { sessionId: sid, events: [], file: '', item: wantItem };
  const events = [];
  // 归属不能看「提示词到没到」：机机会一次往同一条会话里塞好几条（mode=queue），
  // 而 agent 是一轮一轮按顺序消费的 —— 日志顺序里那几条提示词紧挨着，工具调用却属于
  // 先入队的那一轮（2026-11-05 实测把 f-48 的活全算到 f-50 头上）。
  // 所以按「轮」归属：turn/start 时从队列里取一条最先进队的提示词，那一轮就归它。
  const queue = [];
  let current = '';
  let index = 0;
  // 轮次锚点：望月 2026-11-06 要「已收尾的条目点一下就回到那一轮」。
  // 日志里 agent/inbox/spliced 在 turn/start 之前，所以这条提示词属于**下一个**轮次 ⇒ turnNo + 1。
  let turnNo = 0;
  let matchTurn = 0;
  // 只有子代理回执命中时用的退化锚点：宁可给一个「噪音轮次」，也别让按钮什么都不说。
  let noisyTurn = 0;
  let noisyHead = '';
  let promptHead = '';
  const push = (event) => {
    if (wantItem && current !== wantItem) return;
    events.push(event);
  };
  for (const line of transcriptTailLines(file, 2 * 1024 * 1024)) {
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const at = Number(rec.time || 0);
    if (rec.type === 'agent/inbox/spliced') {
      const inserted = rec.data && Array.isArray(rec.data.inserted) ? rec.data.inserted : [];
      const text = inserted
        .map((message) => messageSpeech(message).text)
        .filter(Boolean)
        .join('\n')
        .trim();
      if (!text) continue;
      // 归属只看「第一段」——后面那些是运行时上下文（里面带着全账本表格，什么 id 都有）。
      const head = inserted.length ? messageSpeech(inserted[0]).text : '';
      const matched = head.match(/【(?:焦点|大方向)\s*(f-\d+|d-\d+)】/) || head.match(/(f-\d+|d-\d+)/);
      const owner = matched ? matched[1] : '';
      if (owner) queue.push(owner);
      if (wantItem && owner === wantItem && !matchTurn) {
        // 2026-11-07 实测：f-221 的第一条「命中」其实是子代理回执被复制进对话的那段
        // （promptHead = "Agent 90f4… sent a message: s-f-221-1 完成"），于是「第 N 轮」
        // 会指到一条噪音消息上，人点「去对话」会落到跟这件事无关的位置。
        // 所以：干净的提示词优先；只有实在没有干净的，才退回噪音那条（有总比没有好）。
        if (!noisyTurn && isSubagentNotice(head)) {
          noisyTurn = turnNo + 1;
          noisyHead = head.replace(/\s+/g, ' ').trim().slice(0, 80);
        } else if (!isSubagentNotice(head)) {
          matchTurn = turnNo + 1;
          promptHead = head.replace(/\s+/g, ' ').trim().slice(0, 80);
        }
      }
      if (!wantItem || owner === wantItem) {
        events.push({ at, kind: 'prompt', text: text.slice(0, 1500), item: owner, seq: index++ });
      }
      continue;
    }
    if (rec.type === 'turn/start') {
      turnNo += 1;
      current = queue.shift() || current;
      continue;
    }
    if (rec.type === 'tool/call') {
      const data = rec.data || {};
      let args = '';
      try {
        args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments || {});
      } catch {
        args = '';
      }
      push({ at, kind: 'call', name: textOf(data.name) || 'tool', text: args.slice(0, 600), seq: index++ });
      continue;
    }
    if (rec.type === 'tool/result') {
      const message = (rec.data && rec.data.message) || {};
      const content = Array.isArray(message.content) ? message.content : [];
      const text = content
        .map((block) => (block && block.type === 'text' ? block.text : ''))
        .filter(Boolean)
        .join('\n')
        .trim();
      if (!text) continue;
      push({ at, kind: 'result', text: text.slice(0, 900), seq: index++ });
      continue;
    }
    if (rec.type === 'turn/end') {
      const reason = (rec.data && rec.data.reason && (rec.data.reason.kind || '')) || '';
      push({ at, kind: 'end', text: reason, seq: index++ });
      continue;
    }
    if (rec.type !== 'assistant/message') continue;
    const content =
      rec.data && rec.data.message && Array.isArray(rec.data.message.content) ? rec.data.message.content : [];
    const texts = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (texts) push({ at, kind: 'answer', text: texts.slice(0, 1500), seq: index++ });
  }
  return {
    sessionId: sid,
    item: wantItem,
    events: events.slice(-limit),
    total: events.length,
    // 「去对话 · 第几轮」：这条焦点自己的那一轮（没点名条目时为 0）。
    // 干净命中优先；只有它没命中时才退回子代理回执那一条（f-221 实测的坑）。
    turn: matchTurn || noisyTurn,
    turns: turnNo,
    promptHead: promptHead || noisyHead,
    file: path.basename(path.dirname(file)),
  };
}

/** GET /focus-board/trace?session=ID&item=f-48&limit=60 —— 只读，给面板「看全貌」用。 */
function traceRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
  let sessionId = '';
  let item = '';
  let limit = 60;
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    sessionId = textOf(url.searchParams.get('session'));
    item = textOf(url.searchParams.get('item'));
    limit = Math.max(5, Math.min(200, Number(url.searchParams.get('limit')) || 60));
  } catch {
    /* 参数坏了就当空 */
  }
  if (!sessionId) return sendJson(res, 400, { error: 'need session' });
  const trace = transcriptTrace(sessionId, limit, item);
  return sendJson(res, 200, { ...trace, at: Date.now() });
}

/** 从一条焦点里抽「关键词信号」：条目 id（10）/ 路径与文件名（5）/ 英文词（3）/ 中文 4~6 字片段（4~6）。 */
function signalTokens(item) {
  const tokens = new Map();
  const add = (token, weight) => {
    const key = textOf(token).toLowerCase();
    if (key.length < 2) return;
    tokens.set(key, Math.max(Number(tokens.get(key) || 0), weight));
  };
  add(item.id, 10);
  // 只取「定义这条焦点身份」的字段：标题 / 初衷 / 下一步 / 步骤名 / 产物 / 标签。
  // 进展与结论是长散文，词太杂，放进来会把无关回答也判成相关（v0.61 实测过）。
  const fields = [
    item.title,
    item.intent,
    item.next,
    ...(Array.isArray(item.plan) ? item.plan.map((step) => textOf(step && step.title)) : []),
    ...(Array.isArray(item.artifacts) ? item.artifacts : []),
    ...(Array.isArray(item.tags) ? item.tags : []),
  ];
  for (const field of fields) {
    const src = textOf(field);
    if (!src) continue;
    for (const raw of src.match(/[A-Za-z][A-Za-z0-9._/-]{2,}/g) || []) {
      const token = raw.replace(/[.,;:]+$/, '');
      if (token.length < 3 || SIGNAL_STOP.has(token.toLowerCase())) continue;
      // 目录前缀（以 / 结尾）不算强信号：好几条焦点的产物都落在同一个 docs 目录下。
      const dirLike = token.endsWith('/');
      add(token, dirLike ? 3 : /[._/-]/.test(token) ? 5 : 3);
    }
    for (const run of src.split(/[^\u4e00-\u9fa5]+/)) {
      if (run.length < 4) continue;
      const series = run.slice(0, 60);
      for (let len = 4; len <= Math.min(6, series.length); len += 1) {
        for (let i = 0; i + len <= series.length; i += 1) add(series.slice(i, i + len), len);
      }
    }
  }
  if (tokens.size <= SIGNAL_TOKEN_MAX) return tokens;
  const kept = [...tokens.entries()].sort((a, b) => b[1] - a[1]).slice(0, SIGNAL_TOKEN_MAX);
  return new Map(kept);
}

/**
 * 回答正文 × 焦点信号 → { score, ok, hits }。
 * 只统计「最长命中」：`品牌推广` 命中时它里面的 `品牌推` 不再加分，避免一个短语刷出高分。
 * 判相关（宁少不滥）：命中条目 id / 命中一个文件名或路径 / 命中两个 5 字以上短语 /
 * 一个 5 字以上短语加一个 4 字短语。单纯撞上一个短词不算。
 */
function scoreAnswer(text, tokens, df, itemId) {
  const haystack = textOf(text).toLowerCase();
  const idToken = textOf(itemId).toLowerCase();
  const matched = [];
  for (const [token, weight] of tokens) {
    const cjk = /^[\u4e00-\u9fa5]+$/.test(token);
    if (cjk && Number(df.get(token) || 0) >= 2) continue; // 两条以上都有的中文词，不足以判定「就是在说这一条」
    if (haystack.indexOf(token) === -1) continue;
    matched.push({ token, weight, cjk });
  }
  matched.sort((a, b) => b.token.length - a.token.length);
  const kept = [];
  for (const entry of matched) {
    if (kept.some((other) => other.token.indexOf(entry.token) !== -1)) continue;
    kept.push(entry);
  }
  const score = kept.reduce((sum, entry) => sum + entry.weight, 0);
  const idHit = kept.some((entry) => entry.token === idToken);
  const fileHit = kept.some((entry) => !entry.cjk && entry.weight === 5 && !entry.token.endsWith('/'));
  const longCjk = kept.filter((entry) => entry.cjk && entry.weight >= 5);
  const midCjk = kept.filter((entry) => entry.cjk && entry.weight === 4);
  const ok = idHit || fileHit || longCjk.length >= 2 || (longCjk.length >= 1 && midCjk.length >= 1);
  return { score, ok, idHit, fileHit, hits: kept.slice(0, 8).map((entry) => entry.token) };
}

/**
 * 扫一遍「新增回答 → 命中的焦点」。
 * 只读、不产出 job；把进度写进 board.sched.seen，把上一轮结果写进 board.sched.scan。
 */
function scanAnswers(board, items, now = Date.now()) {
  const prevSeen = board.sched && board.sched.seen && typeof board.sched.seen === 'object' ? board.sched.seen : {};
  const seen = { ...prevSeen };
  const tokensByItem = new Map();
  const df = new Map();
  for (const item of items) {
    const tokens = signalTokens(item);
    tokensByItem.set(item.id, tokens);
    for (const token of tokens.keys()) df.set(token, Number(df.get(token) || 0) + 1);
  }
  const bySession = new Map();
  const matched = [];
  const rows = [];
  for (const item of items) {
    const sid = textOf(item.sendSessionId || item.sessionId);
    if (!sid) continue;
    if (!bySession.has(sid)) bySession.set(sid, transcriptAnswers(sid));
    const answers = bySession.get(sid) || [];
    if (answers.length === 0) continue;
    const prevSeq = Number((seen[item.id] && seen[item.id].seq) || 0);
    const hasBaseline = Object.prototype.hasOwnProperty.call(prevSeen, item.id);
    // 第一次看到这条焦点：只记基线，不追认历史回答。
    // 否则插件一装上就把过去所有回答重判一遍（实测会一次排满队列，白烧 token）。
    if (!hasBaseline) {
      const latest = answers[answers.length - 1];
      seen[item.id] = {
        seq: Number(latest.seq || 0),
        at: Number(latest.at || 0),
        score: 0,
        hits: [],
        matched: false,
        why: '基线：开始观察之前的回答不追认',
      };
      rows.push({ itemId: item.id, seq: latest.seq, score: 0, matched: false, why: 'baseline' });
      continue;
    }
    const fresh = answers.filter((answer) => Number(answer.seq || 0) > prevSeq);
    if (fresh.length === 0) continue;
    for (const answer of fresh) {
      // 插件自己催出来的回答不算新回答：提示词标记命中，或者这条回答正好落在插件最近一次发问之后。
      const sentAt = Math.max(Number(item.lastPluginSendAt || 0), Number(item.lastJudgeAt || 0));
      // 6 小时：回答可能拖很久（实测一条重新判断过了 76 分钟才被回），窗口太窄会漏判。
      const byWindow =
        sentAt > 0 && Number(answer.at || 0) >= sentAt - 2000 && Number(answer.at || 0) <= sentAt + 6 * 60 * 60 * 1000;
      // 2026-11-05：以前只有 `unknown`（解析不出归属）才套时间窗，于是「我们刚发过重新判断、
      // 11 分钟后它回了」的那条被当成自然回答（f-6 就因此 score=3 落选、也看不出是插件催的）。
      // 时间窗本来就是对「插件发问 → 回答」这一对的判据，跟能不能解析出归属无关。
      if (answer.fromPlugin || byWindow) {
        seen[item.id] = { seq: answer.seq, at: answer.at, score: 0, hits: [], matched: false, why: '插件自己催出来的回答' };
        rows.push({ itemId: item.id, seq: answer.seq, score: 0, matched: false, why: 'plugin' });
        continue;
      }
      const scored = scoreAnswer(answer.text, tokensByItem.get(item.id), df, item.id);
      const ok = scored.ok;
      seen[item.id] = { seq: answer.seq, at: answer.at, score: scored.score, hits: scored.hits.slice(0, 6), matched: ok };
      rows.push({ itemId: item.id, seq: answer.seq, score: scored.score, matched: ok, hits: scored.hits.slice(0, 4) });
      if (ok) matched.push({ itemId: item.id, seq: answer.seq, at: answer.at, score: scored.score, hits: scored.hits.slice(0, 6) });
    }
  }
  // 进度表别无限长：只保留还在清单里的条目 + 最近 7 天看过的。
  const live = new Set(items.map((item) => item.id));
  for (const [itemId, mark] of Object.entries(seen)) {
    if (!live.has(itemId) && now - Number((mark && mark.at) || 0) > 7 * DAY_MS) delete seen[itemId];
  }
  const scan = { at: now, scanned: items.length, matched: matched.length, rows: rows.slice(-12) };
  board.sched = { ...(board.sched && typeof board.sched === 'object' ? board.sched : {}), seen, scan };
  return { matched, seen, scan, rows };
}

const PLUGIN_MARKS = [REJUDGE_PROMPT_MARK, AUTO_PROMPT_MARK];

/**
 * v0.61 起 generation 是「回答序号」（几千几万），v0.60 及以前是时间戳（1.7e12）。
 * 两种单位混在一起，老条目的 lastGeneration 会永远大于新序号，新链路就再也排不出动作。
 * 所以老值一律归零 —— 宁可多判一次，也不要机制静默失效。
 */
const LEGACY_GENERATION = 1e11;

function normalizeRuns(raw) {
  const runs = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const [itemId, run] of Object.entries(runs)) {
    const gen = Number((run && run.lastGeneration) || 0);
    out[itemId] = { ...run, lastGeneration: gen > LEGACY_GENERATION ? 0 : gen };
  }
  return out;
}

function rejudgeCfg(board) {
  const raw = board && board.rejudge && typeof board.rejudge === 'object' ? board.rejudge : {};
  // 默认开：有新的 AI 回答命中某条焦点，就自动重新判断一次；
  // cascade = 判断完之后若这条又能推进，就顺手发出去（触一发而动全身）。
  return { auto: raw.auto !== false, cascade: raw.cascade !== false };
}

async function rejudgeRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'POST') {
    let body = {};
    try {
      body = await readBody(req);
    } catch (error) {
      return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
    }
    const board = loadBoard();
    const cfg = rejudgeCfg(board);
    board.rejudge = {
      auto: body && body.auto !== undefined ? Boolean(body.auto) : cfg.auto,
      cascade: body && body.cascade !== undefined ? Boolean(body.cascade) : cfg.cascade,
    };
    saveBoard(board);
    return sendJson(res, 200, { cfg: rejudgeCfg(board) });
  }
  return sendJson(res, 200, { cfg: rejudgeCfg(loadBoard()) });
}

/* ------------------------------------------------------------------ */
/* 大方向（v0.63）：人类留档的目标提示词 + 运作时间。                    */
/* 到点由宿主排一条 direction 任务，客户端把这段提示词发进会话；           */
/* agent 据此调查（文档+代码 / 网络）→ 列计划 → 用 focus 工具建焦点。      */
/* 它自己不改代码、不 push、不部署、不写生产库、不花钱 —— 都写进焦点等人。  */
/* ------------------------------------------------------------------ */

const DIRECTION_TYPES = new Set(['daily', 'weekly', 'interval']);
const DIRECTION_MAX = 20;
// 多条大方向撞在同一个点（比如都设 0 点）时不许打架：
// 一次只放一条、队列里只留一条、两条之间至少隔 DIRECTION_GAP_MIN 分钟。
const DIRECTION_PER_TICK = 1;
const DIRECTION_GAP_MIN = 10;
const DIRECTION_MAX_PENDING = 1;
// 机机车道（lane=auto）：大方向派出来的活由机器自己往下推。
// 这些上限不是为了省事，是为了「跑飞了能停」：单条最多 6 轮、一天最多 24 轮、
// 连续两轮没带来新回答就判空转停下，把条目交回人看（但不进人的待办）。
// f-236：单条机机活每天最多推 12 轮（原 40）——40 轮 × 6 条方向 ≈ 240 轮/天，是 token 账单的主项。
const AUTO_MAX_ROUNDS = 12;
const AUTO_IDLE_STOP = 5;
// f-546：超级焦点的空转上限更高，而且到 5 轮不是「停」而是「换路子」——
// d-20 的原话是「无冷静期、零等待，一路推进到解决」；实测 f-539 被 auto-idle-stop 打成 blocked 后
// 因为调度只推 open/doing 而再也不进队列，等于最该被推进的那条被自己的刹车停死。
const SUPER_IDLE_STOP = 10;
// f-646：机器自选的最短停留 —— 10 分钟内不再把「刚被换下的那条」重新挑回来（防 A→B→A 乒乓）。
const SUPER_STICKY_MS = 10 * 60 * 1000;
/**
 * f-546：空转到阈值时该怎么办（纯函数，单测直接打这一条）。
 * - 普通机机条目：idle ≥ AUTO_IDLE_STOP(5) → 停（blocked），这是刹车。
 * - 超级焦点：5 ≤ idle < 10 → 不 block，**换路子**（idle 归零 + 退避 + 留痕）；idle ≥ 10 才允许停。
 */
function idleStopDecision(isSuperItem, idle) {
  const n = Number(idle) || 0;
  if (!isSuperItem) return { stop: n >= AUTO_IDLE_STOP, switchRoute: false, limit: AUTO_IDLE_STOP };
  if (n >= SUPER_IDLE_STOP) return { stop: true, switchRoute: false, limit: SUPER_IDLE_STOP };
  return { stop: false, switchRoute: n >= AUTO_IDLE_STOP, limit: SUPER_IDLE_STOP };
}
// f-236：全机机车道每天最多 60 轮（原 240）。240 轮/天 ≈ 每 6 分钟一轮，远超「有事才跑」。
const AUTO_PER_DAY = 60;
// 一条大方向手头积压太多活就不再派新的：不然每 6 小时一轮、每轮 3 条，
// 队列会越堆越长，机器反而哪条都推不动（背压）。
const AUTO_ITEMS_PER_DIRECTION = 6;
// f-225/f-236：机机车道每小时最多发 12 轮（跨条目合计）。原来只有「每 tick 最多 2 条」+
// 「每日 240」，等于每小时能发 240；用户实测体感是「太多太频繁」。
const MACHINE_PER_HOUR = 12;
const AUTO_GAP_MIN = 8;
// f-147：快车道的间隔（人提的 / dependency-boost 的条目）。设计与注释都写「3 分钟一轮」，
// 代码里曾写成 0.5 分钟 → 同一焦点 1 分钟被派两轮，白烧一个 agent turn。
const AUTO_FAST_GAP_MIN = 3;
// f-368：超级焦点「零等待」只在同一 tick 内防重复派，不是冷静期。
const SUPER_TICK_GAP_MS = 10 * 1000;

/**
 * 官方价目表的高峰时段（北京时间，周一至周五 9–12、14–18；法定节假日除外，这里不含节假日表）。
 * 望月 2026-11-06 定调：**不要保守** —— 高峰也不停手，只降速（f-240）。
 */
function isPeakPriceHour(now = Date.now()) {
  const bj = new Date(now + 8 * 60 * 60 * 1000);
  const day = bj.getUTCDay(); // 0=周日
  if (day === 0 || day === 6) return false;
  const hour = bj.getUTCHours();
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
}

/** 当期机机小时窗的额度：高峰降到 1/3，其余时段用满。 */
function machineHourCap(now = Date.now()) {
  return isPeakPriceHour(now) ? Math.max(2, Math.round(MACHINE_PER_HOUR / 3)) : MACHINE_PER_HOUR;
}

/**
 * f-225：机机这一小时已经发了几轮 —— 直接从 actions 里数 `auto-queued`。
 *
 * 为什么不读 `sched.machineSent`：实测 21:03/21:04 各派一批、盘上该数组仍是空（多个写者
 * 各自 loadBoard→saveBoard 把它盖回旧值）。动作日志是「只追加」的事实流，更适合当额度依据；
 * machineSent 继续写，只作为面板观察用。
 */
function machineRoundsWithinHour(board, now = Date.now()) {
  const acts = Array.isArray(board && board.actions) ? board.actions : [];
  let n = 0;
  for (const a of acts) {
    if (!a || a.type !== 'auto-queued') continue;
    if (now - Number(a.at || 0) > 60 * 60 * 1000) continue;
    n += Math.max(1, Number(a.count || 1));
  }
  return n;
}

/** 机机小时窗：最近一小时的发送时刻里已满 cap 条就 true（纯函数，便于单测）。 */
function machineHourFull(list, now, cap = MACHINE_PER_HOUR) {
  const recent = (Array.isArray(list) ? list : []).filter((t) => now - Number(t || 0) < 60 * 60 * 1000);
  return recent.length >= cap;
}
const SCAN_EVERY_MS = 5 * 60 * 1000;
// 机机复活（f-61）：条目因 idle 停住后，方向新一轮把它重新武装，最多 2 次。
const AUTO_REVIVE_MAX = 2;

/**
 * 机机条目「重新武装」：把上一轮的 idle 代次清零，让下一次调度真的再发得出去。
 *
 * 为什么需要（f-139）：手动把 blocked 改回 open 时若不清这些值，schedTick 会按旧代次
 * 立刻判「又空转一轮」，5 轮后再被打回 blocked —— 阻塞原因已经修好也救不回来。
 * 四个值缺一不可（历史见 reviveIdleStoppedItems）；revive 路径额外计 revives 封顶，
 * 手动重开不算 revive，不消耗那个额度。
 */
/**
 * f-256：重载后自动重开「等重载」的 blocked 条目。
 *
 * 为什么：今天 8 个提交卡在等宿主重载，f-225/f-235/f-236 因此被标 blocked；
 * 但重载真的发生后没有任何机制重开它们 —— blocked 不会被自动唤醒，只能靠人想起来点一下，
 * 这违背 d-8「机器自己推第一把」：等待条件满足了，机器应该自己醒。
 *
 * 判据（两条都要满足，避免误开）：
 *   ① stallNote / next 里写着「等宿主重载 / 重载后 / plugin-boot / 需要重载」；
 *   ② 被 block 的时刻（用 updatedAt 当代理）早于**本次进程启动的时刻** —— 说明 block 之后确实
 *      发生过一次重载。
 *
 * f-265（2026-11-06）修的就是②：原来比的是「载入的代码 mtime」，于是「先把代码写进安装副本、
 * 再 block」的条目永远比不出新（blocked@21:37:50 > mtime@21:36:21），重开机制对这些条目等于不存在 ——
 * 恰好是 f-256 自己描述的失败场景（提交完、标 blocked、然后无人唤醒）。改成比进程启动时刻后，
 * 只要 block 之后重启过一次就自愈；是否真的生效仍由条目自己的 next 判据去验。
 * 只处理 lane=auto 或 origin=human 的未收尾条目，其它 blocked（等授权 / 等数据）不动。
 */
const RELOAD_STALL_RE = /等宿主重载|重载后|需要重载|plugin-boot|codeMtime|与磁盘一致|载入|这版|新版本|重启后/;

function reviveReloadBlocked(board, bootAt, now = Date.now()) {
  const boot = Number(bootAt || 0);
  if (!boot) return [];
  const revived = [];
  for (const item of Array.isArray(board.items) ? board.items : []) {
    if (!item || item.status !== 'blocked') continue;
    if (item.lane !== 'auto' && item.origin !== 'human') continue;
    const stall = item.stall && typeof item.stall === 'object' ? textOf(item.stall.note) : '';
    const blob = `${stall} ${textOf(item.next)}`;
    if (!RELOAD_STALL_RE.test(blob)) continue;
    const stallAt = Number((item.stall && typeof item.stall === 'object' && item.stall.at) || 0);
    const blockedAt = stallAt || Number(item.updatedAt || 0);
    if (blockedAt && blockedAt > boot) continue; // 本次进程起来之后才 block 的 → 还没经历重载
    item.status = 'open';
    item.updatedAt = now;
    // 复活后把旧的阻塞时刻和卡点说明一起清掉：留着会让下一次停住误判成「早就停住了」。
    item.stall = { ...(item.stall && typeof item.stall === 'object' ? item.stall : {}), note: '' };
    delete item.stall.at;
    rearmMachineRun(board, item, now, { reason: 'reload-landed', from: 'blocked' });
    revived.push(item.id);
  }
  if (revived.length) {
    logAction(board, 'scheduler', 'rearmed-after-reload', { count: revived.length, items: revived.slice(0, 8), bootAt: boot });
  }
  return revived;
}

/**
 * f-769：同会话在途判据（纯函数，便于单测直接调）。
 *
 * 为什么：实测 15:02 当前口径空转 48%，归因里 11/20 是「机机会话还在跑上一轮」——
 * 派进去时那个会话本来就在跑，这一轮注定只能写 note。派发前没有这条闸，
 * 只有「文件目标串行」与「方向宿主忙」两条。
 *
 * 返回 ''（可以派）或 'self'（自己上一轮还没回）/ 'other:&lt;id&gt;'（同会话的另一条刚派过）。
 * 判据只用账本事实：
 *   · self：该条目 autoSentAt 在窗口内，且 autoGeneration 没有前进（上一轮还没产生新代次）；
 *   · other：同会话的别的条目 autoSentAt 在窗口内（两条共用一条会话，后到的只能排队）。
 * generation 前进后 self 自动放行 —— 闸不会永久锁死。
 */
function sessionInflightReason(opts = {}) {
  const itemId = textOf(opts.itemId);
  const sessionId = textOf(opts.sessionId);
  if (!itemId || !sessionId) return '';
  const runs = opts.runs && typeof opts.runs === 'object' ? opts.runs : {};
  const items = Array.isArray(opts.items) ? opts.items : [];
  const now = Number(opts.now || 0);
  const windowMs = Number(opts.windowMs || 0);
  if (!windowMs) return '';
  const generation = Number(opts.generation || 0);
  const selfRun = runs[itemId] || {};
  const prevSentAt = Number(selfRun.autoSentAt || 0);
  const prevGen = Number(selfRun.autoGeneration || 0);
  if (prevSentAt > 0 && now - prevSentAt < windowMs && prevGen >= generation) return 'self';
  for (const other of items) {
    if (!other || textOf(other.id) === itemId) continue;
    const sid = textOf(other.sessionId) || textOf(other.sendSessionId);
    if (sid !== sessionId) continue;
    const sentAt = Number(((runs || {})[textOf(other.id)] || {}).autoSentAt || 0);
    if (sentAt > 0 && now - sentAt < windowMs) return `other:${textOf(other.id)}`;
  }
  return '';
}

function rearmMachineRun(board, item, now = Date.now(), opts = {}) {
  if (!item || item.lane !== 'auto') return false;
  const sched = board.sched && typeof board.sched === "object" ? board.sched : {};
  const runs = sched.runs && typeof sched.runs === "object" ? { ...sched.runs } : {};
  const run = runs[item.id] && typeof runs[item.id] === "object" ? runs[item.id] : {};
  runs[item.id] = {
    ...run,
    autoIdle: 0,
    autoGeneration: 0,
    autoRounds: 0,
    autoNextAt: 0,
    autoStuck: "",
    rearmedAt: now,
    rearmReason: textOf(opts.reason).slice(0, 80),
    revivedFrom: textOf(opts.from) || textOf(run.revivedFrom),
  };
  if (opts.revive) item.revives = Number(item.revives || 0) + 1;
  item.rearmedAt = now;
  board.sched = { ...sched, runs };
  return true;
}

/**
 * f-649：blocked「到点自动解锁」—— 把 scripts/blocked-audit.mjs 那份清单接成闭环。
 *
 * 为什么（2026-11-08 02:09 实测）：车道健康度「可推进 0 条 · blocked 8 条」，而那 8 条里
 * f-636(04:10) / f-631(07:30) / f-627(08:20) / f-635(09:00) 的恢复判据就是「到点跑一条命令」。
 * f-640 只把「到点没到」列成清单，没有任何机制在到点后把条目解回来 —— 到点那一刻没人看见，
 * 车道就一直 0 可推进。这里补的就是那半步。
 *
 * 判据（四条全中才解锁，宁可晚一轮也不误开）：
 *   ① stall.owner=machine —— 等人 / 等授权的绝不自动解（f-571/f-551 那条口径不动）；
 *   ② 文本里能解析出时刻，且**已经过点**（不做顺延：写 04:10 就是今天 04:10）；
 *   ③ 文本里有「机器能跑」的判据（fastapi.batch / prod_ops / dirty== / check_*.py…）——
 *      这一条是实测补的：f-6 的 next 是「等一次真实上传（07:00 兜底…）」，只有时刻没有命令，
 *      04:10 那类时间一到就把它解开会变成每轮空派，除非人真的上传过；
 *   ④ 文本里没有「需要人 / 等授权 / 等上传」这类人挡着的字。
 *
 * 解锁动作：status=open、stall=null、next 前缀写清「到点复查（<时刻> 已过，机器自动解锁）」、
 * 用 rearmMachineRun 把 idle 代次清零（f-139：不清就会被立刻再判一次空转，5 轮后打回 blocked）、
 * 落 `blocked-auto-unlock` 留痕。复查结果写进 `sched.blockedAudit`，面板/报告可直接读。
 *
 * 与 scripts/blocked-audit.mjs 的 classifyRecovery 是**同一条口径的两份实现**（那份是脚本、
 * index.js 不能 import 它 —— 单测会把 index.js 复制到 test/.tmp 再 import，相对路径会断）。
 * 两边漂移由 test/blocked-auto-unlock.mjs 的对照断言拦（同一段文字必须给出同一个 due/是否过点）。
 */
const BLOCKED_AUDIT_MS = 10 * 60 * 1000;
const RECOVERY_CLOCK_RE = /(\d{1,2}):(\d{2})/;
const RECOVERY_DIAN_RE = /(\d{1,2})\s*点后/;
const RECOVERY_TOMORROW_RE = /明早|明天|次日/;
// f-705：`等上传` 只匹配连写 —— f-6 写的是「等一次「品牌推广 → 小红书」真实上传」，
// 中间夹字就漏判，于是它既不算「等人」也不算「机器可核」，成了「已到点但不会解锁」的灰区。
// 放宽到「同一句里出现 等…上传」；仍然要求两者在同一分句内，避免跨句误判。
const RECOVERY_HUMAN_RE = /(?<!不)需要人|等(人|授权|外部)|等人回|等上传|等[^。；]{0,30}上传|等你/;
const RECOVERY_MACHINE_RE =
  /dirty\s*==|dirty\s*===|fastapi\.batch|fastapi\.task_batch|GET\s+\/api\/|prod_ops|check_[a-z_]+\.(py|mjs)|python\s+superassets\/tools\//i;

/** 从一段文字里解析「到点没」—— 纯函数，便于与 blocked-audit.mjs 对照。 */
function recoveryDueAt(text, now = Date.now()) {
  const t = String(text || '');
  const hm = RECOVERY_CLOCK_RE.exec(t);
  const dian = RECOVERY_DIAN_RE.exec(t);
  let due = 0;
  if (hm || dian) {
    const hh = Number((hm || dian)[1]);
    const mm = hm ? Number(hm[2]) : 0;
    if (hh < 24 && mm < 60) {
      const d = new Date(now);
      d.setHours(hh, mm, 0, 0);
      due = d.getTime();
    }
  } else if (RECOVERY_TOMORROW_RE.test(t)) {
    const d = new Date(now);
    d.setDate(d.getDate() + 1);
    d.setHours(0, 0, 0, 0);
    due = d.getTime();
  }
  if (!due) return { dueAt: null, dueLocal: '', passed: null };
  const d = new Date(due);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    dueAt: due,
    dueLocal: `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
    passed: now >= due,
  };
}

/**
 * f-667：blocked+owner=machine 的「恢复判据」没有定时核验 —— 只认**只读审计脚本**，把它接成闭环。
 *
 * 与 f-649 的差别（两条互补，别互相吃）：
 *   · f-649 blockedAuditTick：只有「时间到点」这一种能自动解（不跑命令）；
 *   · 本函数：判据里写着 `python superassets/tools/check_*.py` 这类**只读审计脚本**时，
 *     到点/随时真跑一次，exit 0 = 判据成立 = 解回 open。
 *
 * 安全边界（宁可漏，不许乱跑）：
 *   ① 只认 `superassets/tools/` 与 `plugins/dsh-focus-board/scripts/` 两个目录；
 *   ② 文件名必须以 check_ / probe_ / verify_ / audit_ 开头 —— `prod_ops.py deploy` 这类有副作用的
 *      即使写在 next 里也不会被执行（部署仍然只能由人或显式判据发起）；
 *   ③ 60 秒超时、每轮最多 2 条、30 分钟节流（`sched.restoreProbeAt`，两处白名单都要有）。
 * 判据只读、可回滚：解错了最坏是多派一轮，条目会按 idle 规则自己再停下。
 */
const RESTORE_PROBE_MS = 30 * 60 * 1000;
// f-710：恢复判据脚本约定「3 = 未判，稍后再跑」（如 check_morning_chain.py 的「需 08:20 再跑」）。
// 以前 exit≠0 一律当失败，于是「过会儿再来」这条指令在机制里不存在。
const RESTORE_RETRY_CODE = 3;
const RESTORE_RETRY_MS = 20 * 60 * 1000;
const RESTORE_CMD_RE = /(?:python3?|node)\s+([^\s`'"()，。；]+\.(?:py|mjs))/g;
const RESTORE_DIRS = ['superassets/tools/', 'plugins/dsh-focus-board/scripts/'];
const RESTORE_BASENAME_RE = /^(check|probe|verify|audit)[-_][A-Za-z0-9_.-]+\.(?:py|mjs)$/;

/**
 * 从一段文本里抽出「允许自动跑的只读审计脚本」（相对路径）。没有就返回空串。
 *
 * 用「先抓全部命令、再按目录+文件名过滤」而不是一个大正则 —— 一条 next 里常同时出现
 * `prod_ops.py deploy`（有副作用）和 `check_*.py`（只读），必须能跳过前者取后者。
 */
function restoreScriptOf(text) {
  const blob = String(text || '');
  RESTORE_CMD_RE.lastIndex = 0;
  for (let m = RESTORE_CMD_RE.exec(blob); m; m = RESTORE_CMD_RE.exec(blob)) {
    const p = m[1].replace(/\\/g, '/');
    const base = p.split('/').pop() || '';
    if (!RESTORE_DIRS.some((dir) => p.startsWith(dir))) continue;
    if (!RESTORE_BASENAME_RE.test(base)) continue;
    return p;
  }
  return '';
}

function restoreProbeTick(board, now = Date.now(), opts = {}) {
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : (board.sched = {});
  const last = Number(sched.restoreProbeAt || 0);
  const retryMap = sched.restoreRetry && typeof sched.restoreRetry === 'object' ? sched.restoreRetry : {};
  // f-710：有「已到期该重跑」的条目时，不受 30 分钟节流限制 —— 否则「20 分钟后再跑」
  // 实际只能等下一个 30 分钟窗口，与判据里写的时点对不上。
  const dueRetryIds = Object.keys(retryMap).filter((id) => Number((retryMap[id] || {}).dueAt || 0) <= now);
  if (!dueRetryIds.length && last && now - last < RESTORE_PROBE_MS) return null;
  const items = Array.isArray(board.items) ? board.items : [];
  const targets = [];
  for (const item of items) {
    if (!item || item.status !== 'blocked') continue;
    if (textOf(item.lane) !== 'auto') continue;
    const owner = textOf(item.stall && item.stall.owner);
    if (owner !== 'machine') continue;
    const script = restoreScriptOf(
      [item.next, item.stall && item.stall.note, item.stall && item.stall.stallNote].filter(Boolean).join(' ； '),
    );
    if (!script) continue;
    targets.push({ item, script });
  }
  const live = board.sched && typeof board.sched === 'object' ? board.sched : (board.sched = {});
  live.restoreProbeAt = now;
  if (!targets.length) {
    live.restoreProbe = { at: now, ran: [], note: '没有可自动核验的只读审计脚本' };
    return { ran: [], unlocked: [] };
  }
  const run =
    opts.run ||
    ((script) => {
      try {
        execFileSync(script.endsWith('.py') ? 'python' : 'node', [script], {
          cwd: textOf(board.sched && board.sched.superSessionCwd) || process.cwd(),
          timeout: 60000,
          windowsHide: true,
          encoding: 'utf8',
          stdio: 'pipe',
        });
        return { code: 0, detail: '' };
      } catch (error) {
        const code = typeof error?.status === 'number' ? error.status : -1;
        const detail = String(error?.stderr || error?.message || '').slice(0, 200);
        return { code, detail };
      }
    });
  const ran = [];
  const unlocked = [];
  const retry = [];
  const retryNext = { ...retryMap };
  for (const { item, script } of targets.slice(0, 2)) {
    const result = run(script) || { code: -1, detail: '' };
    const code = Number(result.code);
    // f-710：三分档 —— pass / retry（未判，稍后再跑）/ fail。
    const state = code === 0 ? 'pass' : code === RESTORE_RETRY_CODE ? 'retry' : 'fail';
    ran.push({ id: item.id, script, code, state, detail: textOf(result.detail).slice(0, 160) });
    if (state === 'retry') {
      retryNext[item.id] = { at: now, dueAt: now + RESTORE_RETRY_MS, script };
      retry.push(item.id);
      continue;
    }
    if (state !== 'pass') continue;
    delete retryNext[item.id];
    const prevNext = textOf(item.next).slice(0, 160);
    item.status = 'open';
    item.stall = null;
    item.next = `恢复判据通过（${script} exit 0，机器自动解锁）：${prevNext}`;
    item.updatedAt = now;
    rearmMachineRun(board, item, now, { reason: 'restore-probe-passed', from: 'blocked' });
    unlocked.push(item.id);
  }
  const liveNow = board.sched && typeof board.sched === 'object' ? board.sched : (board.sched = {});
  liveNow.restoreProbeAt = now;
  // 只保留「还在 blocked 且仍需重跑」的条目，避免 map 无限长。
  const stillBlocked = new Set(items.filter((i) => i && i.status === 'blocked').map((i) => i.id));
  for (const id of Object.keys(retryNext)) if (!stillBlocked.has(id)) delete retryNext[id];
  liveNow.restoreRetry = retryNext;
  liveNow.restoreProbe = { at: now, ran };
  if (unlocked.length) {
    logAction(board, 'scheduler', 'restore-passed', {
      items: unlocked.slice(0, 6),
      scripts: ran.filter((r) => unlocked.includes(r.id)).map((r) => r.script).slice(0, 6),
    });
  } else {
    logAction(board, 'scheduler', 'restore-failed', { ran: ran.slice(0, 6) });
  }
  return { ran, unlocked };
}

/** 一轮 blocked 复查 + 到点解锁。节流 10 分钟；返回 null 表示这轮跳过。 */
function blockedAuditTick(board, now = Date.now()) {
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : (board.sched = {});
  const last = Number(sched.blockedAuditAt || 0);
  if (last && now - last < BLOCKED_AUDIT_MS) return null;
  const items = Array.isArray(board.items) ? board.items : [];
  const blocked = items.filter((item) => item && item.status === 'blocked');
  const due = [];
  const machineCheck = [];
  const human = [];
  const unknown = [];
  const unlocked = [];
  for (const item of blocked) {
    const stall = item.stall && typeof item.stall === 'object' ? item.stall : {};
    const owner = textOf(stall.owner);
    const blob = [item.next, stall.note, stall.stallNote]
      .filter(Boolean)
      .map((x) => textOf(x))
      .join(' ； ');
    const info = recoveryDueAt(blob, now);
    const isHuman = owner === 'human' || owner === 'authorization' || RECOVERY_HUMAN_RE.test(blob);
    const isMachineCheck = RECOVERY_MACHINE_RE.test(blob);
    if (isHuman) human.push(item.id);
    if (isMachineCheck) machineCheck.push(item.id);
    if (!isHuman && !isMachineCheck && !info.dueAt) unknown.push(item.id);
    if (info.dueAt) due.push({ id: item.id, dueLocal: info.dueLocal, passed: info.passed === true, owner });
    if (!info.dueAt || !info.passed || owner !== 'machine' || isHuman || !isMachineCheck) continue;
    if (textOf(item.lane) !== 'auto') continue; // 人的车厢由人自己解；机器只解自己车道上的
    const prevNext = textOf(item.next).slice(0, 160);
    item.status = 'open';
    item.stall = null;
    item.next = `到点复查（${info.dueLocal} 已过，机器自动解锁）：${prevNext}`;
    item.updatedAt = now;
    rearmMachineRun(board, item, now, { reason: 'time-window-passed', from: 'blocked' });
    unlocked.push(item.id);
  }
  // rearmMachineRun 会整份替换 board.sched（`board.sched = { ...sched, runs }`），
  // 上面拿的 sched 可能已经是个孤儿对象 —— 复查记录必须写到**当前**的 board.sched 上，
  // 否则 unlocked 明明发生了、blockedAudit 却消失（本单测第一版就是这么红的）。
  const live = board.sched && typeof board.sched === 'object' ? board.sched : (board.sched = {});
  live.blockedAuditAt = now;
  live.blockedAudit = {
    checkedAt: now,
    blocked: blocked.length,
    due,
    machineCheck,
    human,
    unknown,
    unlocked,
  };
  if (unlocked.length) {
    logAction(board, 'scheduler', 'blocked-auto-unlock', {
      items: unlocked.slice(0, 10),
      due: due.filter((row) => unlocked.includes(row.id)),
    });
  }
  return { unlocked, due, blocked: blocked.length };
}

/**
 * 机机复活：把「因 idle 停住」的机器条目重新武装一轮。
 *
 * 为什么需要：schedTick 对 blocked 直接 continue，而 idle 闸门用 generation 判断
 * 「上一轮有没有新回答」—— 会话读不到新回答时代次永远不前进，条目只能一路 idle+1
 * 到 AUTO_IDLE_STOP 被 blocked，人工改回 doing 也会 25 分钟后再次判死（f-51/52/53 到 142/145）。
 *
 * 重新武装要同时清四个值，缺一个都发不出去：
 *   - autoIdle = 0       → 下次不再是「又空转一轮」
 *   - autoGeneration = 0 → 放开 `generation <= lastGeneration` 这道闸
 *   - autoRounds = 0     → rounds>0 才走 idle 分支；不清就会在 generation 也是 0 时立刻再判 idle
 *   - autoNextAt = 0     → 别让上一轮的 8 分钟间隔继续压着
 * `revives` 单独计数并封顶 AUTO_REVIVE_MAX，避免「复活 → 空转 → 再停」的死循环。
 * 只复活 idle 停住的（autoIdle >= AUTO_IDLE_STOP）；因授权/复核/无会话停住的别动 —— 那不是空转。
 */
function reviveIdleStoppedItems(board, directionId, now = Date.now()) {
  const wanted = textOf(directionId);
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const runs = sched.runs && typeof sched.runs === 'object' ? sched.runs : {};
  const items = Array.isArray(board.items) ? board.items : [];
  const revived = [];
  for (const item of items) {
    if (item.lane !== 'auto') continue;
    if (textOf(item.directionId) !== wanted) continue;
    if (item.status !== 'blocked') continue;
    const run = runs[item.id] && typeof runs[item.id] === 'object' ? runs[item.id] : {};
    if (Number(run.autoIdle || 0) < AUTO_IDLE_STOP) continue;
    if (Number(item.revives || 0) >= AUTO_REVIVE_MAX) continue;
    const before = textOf(item.next);
    item.status = 'open';
    item.revivedAt = now;
    item.updatedAt = now;
    const note =
      `方向 ${wanted || '—'} 又起了一轮，上一轮停在 idle：先按现状重新评估（该做 / 已做完 / 绕不过什么），再决定继续或收尾。` +
      `${before ? `原下一步：${before}` : ''}`;
    item.next = note.slice(0, 400);
    rearmMachineRun(board, item, now, {
      revive: true,
      reason: `direction:${wanted || '-'}`,
      from: textOf(run.lastResult) || '',
    });
    revived.push(item.id);
  }
  if (!revived.length) return revived;
  logAction(board, 'scheduler', 'auto-revived', { directionId: wanted, items: revived, max: AUTO_REVIVE_MAX });
  return revived;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** 本地日历日（宿主就跑在望月自己机器上，本地时区就是他要的时区）。 */
function localDayKey(now) {
  const date = new Date(now);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function localMinutes(now) {
  const date = new Date(now);
  return date.getHours() * 60 + date.getMinutes();
}

/** ISO 周几：周一 1 … 周日 7。 */
function localWeekday(now) {
  const day = new Date(now).getDay();
  return day === 0 ? 7 : day;
}

function clockMinutes(text) {
  const matched = /^(\d{1,2}):(\d{2})$/.exec(textOf(text));
  if (!matched) return -1;
  const hours = Number(matched[1]);
  const minutes = Number(matched[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return -1;
  return hours * 60 + minutes;
}

function normalizeDirectionSchedule(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const type = DIRECTION_TYPES.has(textOf(src.type)) ? textOf(src.type) : 'interval';
  const minutes = clockMinutes(src.time);
  const weekdays = (Array.isArray(src.weekdays) ? src.weekdays : [])
    .map((value) => Number(value))
    .filter((value) => value >= 1 && value <= 7);
  return {
    type,
    time: minutes >= 0 ? `${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}` : '00:00',
    // 每周几一条都没选就兜底周一：宁可少跑，也别留一条永不触发的记录。
    weekdays: weekdays.length ? [...new Set(weekdays)].sort((a, b) => a - b) : [1],
    // 默认 60 分钟：机器车道要「一天醒 24 次」，不是醒一次。
    intervalMin: Math.max(30, Math.min(1440, Number(src.intervalMin) || 60)),
  };
}

/* ------------------------------------------------------------------ */
/* 工作空间（v0.77）：每条大方向必须指定一个目录，机器会话就在那儿跑。    */
/*                                                                     */
/* 为什么必须有：DSH 建会话时要求「工作空间根」的属主是当前用户，否则     */
/* shell 一启动就报 workspace preparation failed / WRITE_OWNER —— 文件   */
/* 能读写，但跑不了任何命令，等于机器没法自测。而阵列根                  */
/* C:\Users\tieshou\supertrend_array 的属主是 BUILTIN\Administrators，    */
/* 它下面的 array\ 与各仓库才属于 TONGXUEEYE\tieshou。所以把每条方向的   */
/* cwd 落到「我自己的目录」上，就不需要提权改属主，也不需要放宽沙箱。     */
/* ------------------------------------------------------------------ */

/** 校验一个目录能不能当机器会话的工作空间。 */
function workspaceCheck(raw) {
  const target = textOf(raw).trim().replace(/[\\/]+$/, '');
  if (!target) return { ok: false, path: '', reason: '没有指定工作空间', owner: null, owned: null };
  if (!path.isAbsolute(target)) {
    return {
      ok: false,
      path: target,
      reason: '要写绝对路径，例如 C:\\Users\\tieshou\\supertrend_array\\array',
      owner: null,
      owned: null,
    };
  }
  let stat = null;
  try {
    stat = fs.statSync(target);
  } catch (error) {
    return { ok: false, path: target, reason: '这个目录不存在', owner: null, owned: null };
  }
  if (!stat.isDirectory()) return { ok: false, path: target, reason: '这是个文件，不是目录', owner: null, owned: null };
  try {
    fs.accessSync(target, fs.constants.W_OK);
  } catch (error) {
    return { ok: false, path: target, reason: '没有写权限', owner: null, owned: null };
  }
  // 最关键的一条：DSH 给沙箱做 workspace 准备时，要求这个目录的「属主」就是当前用户，
  // 否则直接拒绝（bash 报 workspace preparation failed / refusing automatic ACL preparation）。
  // 属主是按目录各自继承的，同一个仓里可能一半是我的、一半是 Administrators，
  // 所以必须逐个问，不能按「父目录是我的」推断。
  const owner = workspaceOwner(target);
  const me = currentUserLabel();
  const owned = owner && me ? owner.toLowerCase() === me.toLowerCase() : null;
  if (owned === false) {
    return {
      ok: false,
      path: target,
      reason: `属主是 ${owner}，不是当前用户 ${me} —— 机器会话在这里跑不了命令（shell 会被拒），先改属主再来`,
      owner,
      owned,
    };
  }
  return { ok: true, path: target, reason: '', owner, owned };
}

const OWNER_CACHE = new Map();

/** 当前用户的标准写法（DOMAIN\user），和 Get-Acl 的 Owner 对齐。 */
function currentUserLabel() {
  let user = '';
  try {
    user = textOf(process.env.USERNAME) || textOf(os.userInfo().username);
  } catch (error) {
    user = '';
  }
  const domain = textOf(process.env.USERDOMAIN);
  if (!user) return '';
  return domain ? `${domain}\\${user}` : user;
}

/** 一次问多个目录的属主（PowerShell 只起一次进程），结果进缓存，之后都不再问。 */
function primeOwners(dirs) {
  if (process.platform !== 'win32') return;
  const missing = [...new Set(dirs.map((dir) => textOf(dir)).filter(Boolean))].filter(
    (dir) => !OWNER_CACHE.has(dir.toLowerCase()),
  );
  if (!missing.length) return;
  const quoted = missing.map((dir) => `'${dir.replace(/'/g, "''")}'`).join(',');
  let out = '';
  try {
    out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Get-Acl -LiteralPath ${quoted} | ForEach-Object { $_.Path + "\`t" + $_.Owner }`,
      ],
      { encoding: 'utf8', timeout: 20000, windowsHide: true },
    );
  } catch (error) {
    out = '';
  }
  for (const line of String(out).split(/\r?\n/)) {
    const at = line.lastIndexOf('\t');
    if (at <= 0) continue;
    // PowerShell 报的是 Microsoft.PowerShell.Core\FileSystem::C:\… —— 去掉 provider 前缀再当键。
    const key = line
      .slice(0, at)
      .replace(/^.*?::/, '')
      .trim()
      .toLowerCase();
    if (key) OWNER_CACHE.set(key, line.slice(at + 1).trim());
  }
  // 查不到的记成 null：别每一轮都去起进程重试。
  for (const dir of missing) {
    const key = dir.toLowerCase();
    if (!OWNER_CACHE.has(key)) OWNER_CACHE.set(key, null);
  }
}

function workspaceOwner(dir) {
  const target = textOf(dir).trim().replace(/[\\/]+$/, '');
  if (!target) return null;
  if (!OWNER_CACHE.has(target.toLowerCase())) primeOwners([target]);
  return OWNER_CACHE.get(target.toLowerCase()) || null;
}

/** 扫出 root 下面（最多 depth 层）的 git 仓库目录 —— 它们是天然的「工作空间」候选。 */
function scanRepoDirs(root, depth, out) {
  if (!root || depth < 1) return out;
  let kids = [];
  try {
    kids = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    return out;
  }
  for (const kid of kids) {
    if (!kid.isDirectory() || kid.name.startsWith('.') || kid.name === 'node_modules') continue;
    const full = path.join(root, kid.name);
    let isRepo = false;
    try {
      isRepo = fs.existsSync(path.join(full, '.git'));
    } catch (error) {
      isRepo = false;
    }
    if (isRepo) {
      out.push({ path: full, label: kid.name });
      continue;
    }
    scanRepoDirs(full, depth - 1, out);
  }
  return out;
}

/** 面板下拉里给的候选：阵列工作区 + 各仓库（只给真能跑命令的目录）。 */
function candidateWorkspaces() {
  const root = textOf(configText('arrayRoot'));
  const arrayDir = root ? path.join(root, 'array') : '';
  const pool = [];
  scanRepoDirs(arrayDir, 2, pool);
  scanRepoDirs(root, 1, pool);
  pool.sort((a, b) => a.label.localeCompare(b.label));
  // 一次问完所有候选的属主（一个个起 PowerShell 就要十几秒）。
  primeOwners([arrayDir, ...pool.map((entry) => entry.path)]);
  const out = [];
  const add = (label, dir) => {
    const check = workspaceCheck(dir);
    if (!check.ok) return;
    if (out.some((entry) => entry.path.toLowerCase() === check.path.toLowerCase())) return;
    out.push({ path: check.path, label, owner: check.owner });
  };
  // 阵列工作区排第一：它是 8 个仓的父目录，属主就是我自己，最适合当默认值。
  if (arrayDir) add('阵列工作区（8 个仓都在下面）', arrayDir);
  for (const entry of pool) add(entry.label, entry.path);
  return out.slice(0, 40);
}

/** 这条方向该在哪个目录跑：自己的 cwd 优先，缺了才退回第一个候选（老数据兜底）。 */
function directionWorkspace(dir) {
  const own = workspaceCheck(dir && dir.cwd);
  if (own.ok) return own.path;
  const first = candidateWorkspaces()[0];
  if (first) return first.path;
  return configText('arrayRoot') || process.cwd();
}

/* ------------------------------------------------------------------ */
/* 人提的方向内问题（v0.78）：不许架空大方向。                            */
/*                                                                     */
/* 两条入口，落到同一张形状上（lane=auto + origin=human）：               */
/*  ① 人在大方向卡片里直接填「我有个具体问题」；                          */
/*  ② 人在对话里随口提，焦点台从会话记录里截流（只认人类填的关键词）。     */
/* 它们在机机页单独置顶呈现 —— 人提的不能被机器自己吞掉。                 */
/* ------------------------------------------------------------------ */

const INTAKE_SCAN_MS = 5 * 60 * 1000;
const INTAKE_HASH_MAX = 120;
const INTAKE_SESSION_MAX = 12;

/**
 * 一句人话里常有好几个需求，而且不一定每个都归同一方向。
 * 按句读与常见连接词拆开，逐个判断归属 —— 只有命中的那几段才进方向，
 * 剩下的既不收也不丢：记成「不归方向」放在截流日志里，面板能看出来。
 */
const DEMAND_SPLIT_RE = /[。！？!?\n]+|(?:另外|还有|顺便|同时|以及|并且|而且|其次|然后|再者|话说)[，,、]?/g;

function splitDemands(text) {
  const raw = textOf(text);
  if (!raw) return [];
  return raw
    .split(DEMAND_SPLIT_RE)
    .map((part) => part.trim().replace(/^[、，,;；:：\s]+/, '').replace(/[\s、，,;；:：]+$/, ''))
    .filter((part) => part.length >= 6)
    .slice(0, 6);
}

/** 方向的关键词：人类自己填的 tags；空了就只认「写了 d-X」或「标题整串」。 */
function directionTags(dir) {  const own = Array.isArray(dir && dir.tags) ? dir.tags : [];
  return [...new Set(own.map((tag) => textOf(tag).toLowerCase()).filter((tag) => tag.length >= 2))].slice(0, 20);
}

/** 这句话属于哪条大方向？给了 tags 就按 tags 打分；没给就只能靠显式 id / 标题命中。 */
function matchDirection(dirs, text) {
  const t = textOf(text).toLowerCase();
  if (!t) return null;
  let best = null;
  for (const dir of dirs) {
    if (!dir.enabled) continue;
    const tags = directionTags(dir);
    const hits = tags.filter((tag) => t.includes(tag));
    const idHit = new RegExp(`(^|[^a-z0-9])${dir.id}([^0-9]|$)`, 'i').test(t);
    const title = textOf(dir.title).toLowerCase();
    const titleHit = title.length >= 4 && t.includes(title);
    const score = (idHit ? 10 : 0) + (titleHit ? 5 : 0) + hits.length;
    if (!score) continue;
    if (!best || score > best.score) best = { dir, score, hits, idHit, titleHit };
  }
  return best;
}

/** 建一条「人提的」机机条目：它归机器推进，但在机机页按人的问题来呈现。 */
function createIntakeItem(board, dir, text, via, now, sessionId, extra = {}) {
  const ask = textOf(text).trim().slice(0, 1200);
  if (!ask) return null;
  // 最后一道闸：机器会话（方向会话 / 载体 / 子代理）里的话永远不是人的诉求。
  // 放在**建条目这一处**，不管来的哪条扫描路径都拦得住（2026-11-06：扫描循环里拦过一次，
  // 但子代理那两句还是漏成了 f-224/f-227/f-230/f-231）。
  if (isMachineSession(sessionId)) return null;
  const full = textOf(extra.fullText).slice(0, 1200);
  const digest = textOf(extra.digest).slice(0, 600);
  board.seq = Number(board.seq || 0) + 1;
  const item = {
    id: `f-${board.seq}`,
    title: ask.replace(/\s+/g, ' ').slice(0, 70),
    // 「提炼出的这一段」是这次要做的事；整段原话留在 intent 里溯源 —— 人一句话常有多个需求，
    // 只有命中的那一段才进这条方向，别的段不该跟着进来。
    intent: full || ask,
    demand: ask,
    conversationDigest: digest,
    status: 'open',
    // 关键：**不把人自己的会话当成这条机机活的会话**。
    // 以前这里填了会话 id，结果机器把「自动推进」又发回人的对话里 —— 原话刚答完一轮，
    // 紧接着又收到同一件事的推进提示，等于把截流做成了重复（2026-11-05 望月指出）。
    // 留空，由 hostDispatch 落到这条大方向自己的会话里。
    sessionId: '',
    fromSessionId: textOf(sessionId),
    createdAt: now,
    updatedAt: now,
    lane: 'auto',
    directionId: dir.id,
    origin: 'human',
    intakeVia: via,
    humanAsk: ask,
    // 从对话截流来的先压 10 分钟：让人那边这一轮先跑完，机器再接手，避免同题两头发。
    holdUntil: via === 'chat' ? now + 10 * 60 * 1000 : 0,
    stall: 'machine',
    stallNote: '人提的具体问题，等机器的一轮',
    next: '先按这句原话把问题定位到具体页面/文件（对话里可能已经做过一部分，别从头再来），再改、再验；做完把结论写进 conclusion（人会在焦点页看这一条）',
    plan: [
      { title: '按人这原话定位到具体页面 / 文件', state: 'todo' },
      { title: '改 + 只读自证（build / 单测 / 截图）', state: 'todo' },
      { title: '把结论写回本条（done 或 blocked + 障碍点）', state: 'todo' },
    ],
    notes: [
      {
        at: now,
        text: `人提的（${via === 'chat' ? '对话里提的，被焦点台截流' : '在大方向面板里填的'}）：${ask.slice(0, 400)}`,
      },
    ],
    revives: 0,
  };
  board.items.push(item);
  if (board.items.length > MAX_ITEMS) board.items = board.items.slice(-MAX_ITEMS);
  return item;
}

function intakeState(board) {
  const raw = board && board.sched && typeof board.sched === 'object' ? board.sched.intake : null;
  const state = raw && typeof raw === 'object' ? raw : {};
  return {
    at: Number(state.at || 0),
    // 每条会话看到第几个 seq 了 —— 只处理比它新的人话，避免每次重扫都重复收。
    cursor: state.cursor && typeof state.cursor === 'object' ? state.cursor : {},
    hashes: Array.isArray(state.hashes) ? state.hashes : [],
    log: Array.isArray(state.log) ? state.log : [],
  };
}

/**
 * 剥掉 DSH / 插件套在人话外面的那层壳（2026-11-06 实测）：
 * 原生「自动化任务」投递过来的提醒是
 *   [SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: ...
 * 而插件自己的「自动推进」也可能是 [自动推进] 开头。以前只拦「以 This is a scheduled… 开头」，
 * 于是带方括号前缀的那一层没拦住 —— 发现轮自己的【大方向发现】提示被 intake 当成人话，生成了垃圾焦点 f-127。
 * 只剥认识的壳，不剥任意 [xxx]：人以 [BUG] 开头的正常诉求不能被误伤。
 */
const SYSTEM_ENVELOPE_RE = /^\[(SCHEDULE REMINDER|自动推进|机机|焦点台|系统|DSH)[^\]\n]*\]\s*/i;

function stripSystemEnvelope(text) {
  let t = textOf(text).trim();
  for (let i = 0; i < 3; i += 1) {
    const next = t.replace(SYSTEM_ENVELOPE_RE, '').trim();
    if (next === t) break;
    t = next;
  }
  return t;
}

/**
 * DSH 后台任务的通知不是人的诉求（f-168 实测：一小时内 5 条垃圾机机条目都长这样）：
 *   background job bash-1ac8af1005fe4ed3 (bash: cd /c/... && python x.py) finished
 *   [status: completed, exit code: 2]. Output: ...
 * 判据取「background job + 任务 id + 左括号」这个形状，别只认 background job 两个词 ——
 * 人真说「background job 那个功能挂了，帮我看看」不该被吞掉。
 */
const BACKGROUND_JOB_NOTICE_RES = [
  /^background job\s+\S+\s*\(/i,
  /^background job\s+\S+\s+(finished|completed|failed)\b/i,
];

function isBackgroundJobNotice(text) {
  const t = stripSystemEnvelope(text);
  if (!t) return false;
  return BACKGROUND_JOB_NOTICE_RES.some((re) => re.test(t));
}

/**
 * 子代理（subagent）的完成通知也不是人的诉求（f-224/f-227 实测被收成机机条目）：
 *   Agent 1789284b-… sent a message: … 结果 JSON 已写入 …/focus-board/subagents/s-f-201-4.json（status=done）
 *   产物：C:/Users/…/focus-board/subagents/s-f-221-1.json（status=done）
 * 判据收窄到「开头就是通知形状」或「开头是产物/结果 + 里面是 subagents 路径」，
 * 人在讨论这些文件（例如「这个产物是什么意思」）不会被吞。
 */
const SUBAGENT_NOTICE_RES = [
  /^Agent\s+[0-9a-f][0-9a-f-]{15,}\s+sent a message:/i,
  /^(结果 JSON 已写入|结果已写入|产物：|output:)\s*[^\n]*focus-board[\/\\]subagents[\/\\]/i,
  /^s-f-[0-9a-z-]+\s+(完成|done)/i,
];

function isSubagentNotice(text) {
  const t = stripSystemEnvelope(text);
  if (!t) return false;
  return SUBAGENT_NOTICE_RES.some((re) => re.test(t));
}

/** 是不是「人自己说的那句」：插件注入、运行时上下文、系统提示都不算。 */
function isHumanPromptText(text) {
  const t = stripSystemEnvelope(text);
  if (t.length < 6) return false;
  if (PLUGIN_MARKS.some((mark) => t.includes(mark))) return false;
  if (/^【(大方向|焦点台|机机|人工)/.test(t)) return false;
  if (/^The working directory changed/.test(t)) return false;
  if (isBackgroundJobNotice(t)) return false;
  if (isSubagentNotice(t)) return false;
  if (t.includes('## 焦点台') || t.includes('协作偏好')) return false;
  // DSH 原生「自动化任务」投递过来的提醒，长这样（f-113 实测被当成人的原话收进 unmatched，
  // 结果是 AI 拿自己发出的提醒当素材去归纳，越归纳越像自己）：
  //   This is a scheduled message from the user\nschedule_id_json: ...\noccurrence_at: ...\nreminder_prompt_json: "..."
  // 只查开头一段：万一人在讨论这段包装文本本身，也不至于把整段话丢掉。
  if (/This is a scheduled message from the user\b/i.test(t.slice(0, 400))) return false;
  if (/^(schedule_id_json|occurrence_at|reminder_prompt_json|prompt_json)\s*:/i.test(t)) return false;
  return true;
}

/** 片段级的同一道闸：unmatched 是拆句后的片段，收料与取料两边都要再拦一次。 */
function isSystemishText(text) {
  const t = stripSystemEnvelope(text);
  if (!t) return true;
  return (
    /This is a scheduled message from the user\b/i.test(t.slice(0, 400)) ||
    /^(schedule_id_json|occurrence_at|reminder_prompt_json|prompt_json)\s*:/i.test(t) ||
    /^【(大方向|焦点台|机机|人工|自动推进|重新判断)/.test(t) ||
    PLUGIN_MARKS.some((mark) => t.includes(mark)) ||
    /^\[(SCHEDULE REMINDER|自动推进)[^\]\n]*\]/i.test(t) ||
    /^The working directory changed/.test(t) ||
    isBackgroundJobNotice(t) ||
    isSubagentNotice(t)
  );
}

/**
 * 「加到大纲 / 加一句语录 / 大纲里再加一条」——这类话的目标不是业务改动，而是落一条到
 * DSH 级大纲（d-9）。命中它时条目 next 直接指向幂等的 outline append，机器不用每轮重新推导。
 * 故意只收明确的说法，避免把「再加一条规则」这类普通需求劫走。
 */
const OUTLINE_APPEND_RE =
  /加到大纲|加入大纲|进大纲|写进大纲|记进大纲|大纲(里|中)(再)?(加|新增)|加一句语录|加条语录|再加一条[^\n。]{0,12}(格言|语录|哲理|灵魂)/;

/** 一条会话尾部里「人自己发的」提示词（带 seq 与时间）。 */
function humanPromptsOf(sessionId, sinceSeq) {
  const file = sessionFiles().get(sessionId);
  if (!file) return [];
  const out = [];
  for (const line of transcriptTailLines(file, 512 * 1024)) {
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.type !== 'agent/inbox/spliced') continue;
    const seq = Number(rec.seq || 0);
    if (seq <= sinceSeq) continue;
    const inserted = rec.data && Array.isArray(rec.data.inserted) ? rec.data.inserted : [];
    if (!inserted.length) continue;
    // 只看第一段：后面的是运行时上下文（带着全账本表格，关键词全在里面，一命中就误收）。
    const head = textOf(messageSpeech(inserted[0]).text).trim();
    if (!isHumanPromptText(head)) continue;
    out.push({ seq, at: Number(rec.time || 0), text: head });
  }
  return out;
}

/**
 * 截流一轮：把「人在对话里提的、命中某条方向关键词」的话收成机机条目。
 * 五条防误收：只认人填的 tags / 显式 d-X / 标题整串；一句话只收一次（哈希去重）；
 * 只扫最近两天有动静的会话；插件注入与运行时上下文一律跳过；每条方向积压满额就不再收。
 */
function intakeScan(board, now = Date.now()) {
  const state = intakeState(board);
  if (now - state.at < INTAKE_SCAN_MS) return { created: [], state };
  const dirs = normalizeDirections(board.directions).filter((dir) => dir.enabled && dir.cwd);
  const created = [];
  const cursor = { ...state.cursor };
  let hashes = state.hashes.slice();
  if (dirs.length) {
    const openByDirection = new Map();
    for (const item of board.items) {
      if (item.lane !== 'auto' || !OPEN_STATUSES.has(item.status)) continue;
      openByDirection.set(item.directionId || '', Number(openByDirection.get(item.directionId || '') || 0) + 1);
    }
    const recent = [];
    for (const [sid, file] of sessionFiles()) {
      try {
        const stat = fs.statSync(file);
        if (now - stat.mtimeMs > 2 * DAY_MS) continue;
        recent.push({ sid, file, mtime: stat.mtimeMs });
      } catch (error) {
        /* 读不到就跳过 */
      }
    }
    recent.sort((a, b) => b.mtime - a.mtime);
    for (const entry of recent.slice(0, INTAKE_SESSION_MAX)) {
      // 机器会话（方向会话 / 载体 / 子代理）里的话不是人的诉求：
      // 2026-11-06 实测，子代理收尾那句「产出 JSON：…」被收成了 6 条焦点（f-215…f-220）。
      if (isMachineSession(entry.sid)) {
        cursor[entry.sid] = Math.max(Number(cursor[entry.sid] || 0), 1);
        continue;
      }
      const since = Number(cursor[entry.sid] || 0);
      let prompts = [];
      try {
        prompts = humanPromptsOf(entry.sid, since);
      } catch (error) {
        continue;
      }
      if (!prompts.length) continue;
      cursor[entry.sid] = Math.max(since, ...prompts.map((prompt) => prompt.seq));
      for (const prompt of prompts) {
        // 一句话可能有好几个需求：拆开逐个判归属，只有命中的那几段进方向。
        const segments = splitDemands(prompt.text);
        if (!segments.length) continue;
        // 对话那边这一轮已经答到哪 —— 机器接手时从这儿接着做，而不是从头重来。
        let digest = '';
        try {
          const answers = transcriptAnswers(entry.sid).filter((answer) => Number(answer.seq || 0) > prompt.seq);
          if (answers.length) digest = textOf(answers[answers.length - 1].text).slice(0, 500);
        } catch (error) {
          digest = '';
        }
        const unmatched = [];
        let taken = 0;
        // 人的每一句诉求都留档（含被方向接住的）——「归纳人的言行」需要全量样本，
        // 只看「没被接住的」会把「已经反复出现、但每次都恰好落进某条方向」的规律漏掉。
        const utterRows = [];
        for (const segment of segments) {
          if (taken >= 3) break;
          // 片段级再拦一次：外层包装被剥掉后，里面可能还剩 schedule_id_json 这类行，
          // 它们既不参与归属判断，也不该进「该归纳成新方向」的素材池。
          if (isSystemishText(segment)) continue;
          const hit = matchDirection(dirs, segment);
          if (!hit) {
            // 存长一点：方向 discovery 要让 AI 看懂诉求，60 字常把条件截掉。
            unmatched.push(segment.slice(0, 240));
            utterRows.push({ at: now, text: segment.slice(0, 240), directionId: '', sessionId: textOf(entry.sid) });
            continue;
          }
          utterRows.push({ at: now, text: segment.slice(0, 240), directionId: hit.dir.id, sessionId: textOf(entry.sid) });
          if (Number(openByDirection.get(hit.dir.id) || 0) >= AUTO_ITEMS_PER_DIRECTION) break;
          const hash = `${hit.dir.id}:${segment.replace(/\s+/g, '').slice(0, 80)}`;
          if (hashes.includes(hash)) continue;
          const item = createIntakeItem(board, hit.dir, segment, 'chat', now, entry.sid, {
            fullText: prompt.text,
            digest,
          });
          if (!item) continue;
          if (OUTLINE_APPEND_RE.test(segment)) {
            // 不做「猜名字」：保留原话，让机器轮按口径解析后走 append（幂等，重复说也不会写两遍）。
            item.outlineAppend = { raw: textOf(prompt.text).slice(0, 2000) };
            item.next = '从原话解析出 {section, name, line, judge}（带「判据/因为」进灵魂，否则格言），调用 focus action=outline sub=append；同名归一后已存在会返回 existed 且不写；落库后回读 outline.md 与 /focus-board/outline 的条数。';
            item.plan = [
              { title: '从原话解析条目（灵魂 vs 格言）', state: 'todo' },
              { title: 'focus action=outline sub=append（幂等+留痕）', state: 'todo' },
              { title: '回读文件与 payload 条数', state: 'todo' },
            ];
          }
          hashes = [...hashes, hash].slice(-INTAKE_HASH_MAX);
          openByDirection.set(hit.dir.id, Number(openByDirection.get(hit.dir.id) || 0) + 1);
          created.push({
            itemId: item.id,
            directionId: hit.dir.id,
            why: hit.hits.slice(0, 3).join('、') || hit.dir.id,
            demand: segment.slice(0, 60),
          });
          taken += 1;
        }
        if (utterRows.length) {
          const rawU = board.sched && typeof board.sched === 'object' ? board.sched : {};
          const keptU = (Array.isArray(rawU.utterances) ? rawU.utterances : []).filter(
            (row) => now - Number(row.at || 0) < 30 * 24 * 60 * 60 * 1000,
          );
          board.sched = { ...rawU, utterances: [...keptU, ...utterRows].slice(-400) };
        }
        // 不归任何方向的那几段：不收，但记下来 —— 人得知道「这句里哪些被接管、哪些没被接管」。
        if (unmatched.length) {
          created.push({ skipped: unmatched.length, demands: unmatched.map((text) => text.slice(0, 60)), why: '不属于任何方向，没建条目' });
          // 这些是「该归纳成新大方向」的原始素材：人提的诉求没被任何方向接住。
          // 只记原话（不推断），留给方向发现那一轮去做归纳 —— 由 AI 总结规律，而不是人手工建。
          const raw = board.sched && typeof board.sched === 'object' ? board.sched : {};
          const kept = (Array.isArray(raw.unmatched) ? raw.unmatched : []).filter(
            (row) => now - Number(row.at || 0) < 14 * 24 * 60 * 60 * 1000,
          );
          const fresh = unmatched
            .filter((text) => !isSystemishText(text))
            .map((text) => ({ at: now, text: textOf(text).slice(0, 240), sessionId: textOf(entry.sid) }));
          board.sched = { ...raw, unmatched: [...kept, ...fresh].slice(-200) };
        }
      }
    }
  }
  const next = {
    at: now,
    cursor,
    hashes,
    log: [...created.map((entry) => ({ at: now, ...entry })), ...state.log].slice(0, 40),
  };
  board.sched = { ...(board.sched && typeof board.sched === 'object' ? board.sched : {}), intake: next };
  return { created, state: next };
}

function normalizeDirections(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry) => entry && typeof entry.id === 'string')
    .slice(0, DIRECTION_MAX)
    .map((entry) => {
      // 状态：proposed=AI 归纳出来的候选（不启用、不派活，等人一键采纳或自动采纳）；
      // active=生效；paused=人手动暂停；retired=已退役（f-332：不再派活，保留历史与条目，可恢复）。
      // 老数据没有 status，一律当 active，行为不变。
      // 这里以前只认 proposed / paused，于是 retired 写进库、下一次 loadBoard 就被抹成 active
      // （面板显示「已暂停」，点一下启用就静默复活）—— 退役等于没发生。
      const status = ['proposed', 'paused', 'retired'].includes(textOf(entry.status))
        ? textOf(entry.status)
        : 'active';
      return {
      id: entry.id,
      title: textOf(entry.title).slice(0, 120),
      prompt: textOf(entry.prompt).slice(0, 8000),
      status,
      // 来源：human=人写的；ai=AI 从人的提示词里归纳出来的。
      origin: textOf(entry.origin) === 'ai' ? 'ai' : 'human',
      confidence: Math.max(0, Math.min(1, Number(entry.confidence) || 0)),
      evidence: (Array.isArray(entry.evidence) ? entry.evidence : [])
        .map((line) => textOf(line).slice(0, 240))
        .filter(Boolean)
        .slice(0, 20),
      proposedAt: Number(entry.proposedAt || 0),
      acceptedAt: Number(entry.acceptedAt || 0),
      // 退役时间（f-332）：与 status 同一原因 —— 不在归一化结果里的字段，读盘一轮就没了。
      retiredAt: Number(entry.retiredAt || 0),
      // 原生「自动化任务」的 id：有它就说明这条方向的周期唤醒交给宿主了（焦点台不再自己排）。
      nativeScheduleId: textOf(entry.nativeScheduleId),
      // 建原生任务时用的时间表指纹（f-145）：**必须落盘再读回来**。以前这里没保留它，
      // loadBoard 每次都把它丢掉，于是对账永远看到「空」：既判不出节奏漂移，也会让
      // 每次保存时间表都删旧建新（d-9 就停在 daily 00:30 一天只跑一次）。
      nativeTiming: textOf(entry.nativeTiming).slice(0, 200),
      // 原生投递写回（f-180/f-337）：这两个字段不在白名单里，applyNativeDelivery 写进去、
      // 下一轮 loadBoard 就被抹掉 —— 面板永远显示「没跑过」，autotune 也永远看不到它。
      nativeDeliveredAt: Number(entry.nativeDeliveredAt || 0),
      nativeNextAt: Number(entry.nativeNextAt || 0),
      // f-339：上次自适应调节奏的时刻（30 分钟滞后用）。不进白名单就会被读盘抹掉（l-395）。
      tunedAt: Number(entry.tunedAt || 0),
      // f-695：方向自己的「最近一次产出」（条目建/收/搁时写）。不进白名单会被读盘抹掉（l-395）。
      producedAt: Number(entry.producedAt || 0),
      // 退役 / 候选一律不启用：只信 enabled 会被旧账本里的 true 顶回来，出现「已退役却在跑」。
      enabled: entry.enabled !== false && status !== 'proposed' && status !== 'retired',
      schedule: normalizeDirectionSchedule(entry.schedule),
      // BE WATER 的基准节奏：自适应只在这个基准上收紧/放松，不动人手动设的值。
      baseIntervalMin: Number(entry.baseIntervalMin || 0),
      // 机器会话用哪个 agent preset 建（空=profile 默认；cordis=创造模式）。
      // 必须在这个白名单里，否则 save/load 一轮就被抹掉（2026-11-06 实测踩到）。
      agentPreset: textOf(entry.agentPreset).slice(0, 40),
      // 工作空间（必填）：机器会话的 cwd。hostSessionCwd 记录「建会话时用的是哪个目录」，
      // 两者不一致就说明换过目录，旧会话不能复用（会话的 cwd 建的时候就定死了）。
      cwd: textOf(entry.cwd).slice(0, 300),
      hostSessionCwd: textOf(entry.hostSessionCwd).slice(0, 300),
      // 关键词：焦点台靠它把「人在对话里随口提的方向内问题」截流进这条方向。
      // 只认人写下来的词，不靠推断 —— 猜错了就是误收，比漏收更烦人。
      tags: (Array.isArray(entry.tags) ? entry.tags : [])
        .map((tag) => textOf(tag).slice(0, 20))
        .filter(Boolean)
        .slice(0, 20),
      sessionId: textOf(entry.sessionId),
      hostSessionId: textOf(entry.hostSessionId),
      createdAt: Number(entry.createdAt || 0),
      updatedAt: Number(entry.updatedAt || 0),
      lastRunAt: Number(entry.lastRunAt || 0),
      lastRunDay: textOf(entry.lastRunDay),
      lastResult: textOf(entry.lastResult).slice(0, 200),
      runs: Array.isArray(entry.runs) ? entry.runs.slice(-20) : [],
      };
    });
}

const WEEKDAY_CN = ['一', '二', '三', '四', '五', '六', '日'];

/**
 * 把「为什么停」归成同一种说法：同一句报错在不同条目上出现 N 次，才算得上「障碍点」。
 * 只做确定性归类，不猜原因。
 */
function blockerSignature(text) {
  const raw = textOf(text);
  if (!raw) return '';
  // 同一件事常被写成好几种说法（「等 workspace 能起 shell」/「等 shell 恢复」/「按…恢复后收口」），
  // 所以这里按「根因」归类，而不是按字面。
  if (/could not be started|workspace preparation|WRITE_OWNER|sandbox|沙箱|\bshell\b|bash|\bterminal\b|终端/i.test(raw)) {
    return '环境：shell / workspace 起不来（命令跑不了，只能读写文件）';
  }
  if (/没带来新回答|空转/.test(raw)) return '空转：上一轮没有产生新回答（多半是做完没 focus close）';
  if (/授权|权限不足|403/.test(raw)) return '缺授权：要人放开某个动作';
  if (/复核|过期|依据已变/.test(raw)) return '依据过期：结论要重新核对';
  if (/部署|重启|deploy/i.test(raw)) return '部署/重启还没做';
  return raw.replace(/\s+/g, ' ').slice(0, 28);
}

/* ------------------------------------------------------------------ */
/* 大方向的「评」：退役信号（f-333）                                    */
/* ------------------------------------------------------------------ */

// 默认阈值：0 条未收尾 + 已收尾 ≥3 条 + 龄期 ≥7 天 + 闲置 ≥7 天。
// 只做「候选」判定，不自动退役 —— 完成度是语义判断，交回方向自己或人；这里给的是可核对的数字。
const RETIRE_MIN_CLOSED = 3;
const RETIRE_MIN_AGE_DAYS = 7;
const RETIRE_MIN_IDLE_DAYS = 7;
// f-557：「已完成」通路 —— 机制交付完就是「优化到一定程度」，不该再等 7 天龄期。
// 判据只留「没有未收尾 + 已收尾够数 + 最近 N 小时没有新产出」，与 7 天龄期路取 OR。
const RETIRE_COMPLETE_IDLE_HOURS = 12;

function daysBetween(at, now) {
  const ms = Number(now) - Number(at);
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.round((ms / 86400000) * 10) / 10;
}

/**
 * 一条方向「是不是已经优化到该退役」的确定性信号。
 *
 * 只算账本事实：条目状态、最后活动时间、方向龄期。
 * candidate 只是「值得看一眼」，不是自动退役依据（误杀一条还在演进的方向比晚退更贵）。
 * 阈值走 opts，默认常量；与 setDirectionRetired 保持同一口径：open / doing / blocked 才算未收尾，
 * pending 是「搁置但没放弃」，不挡退役但会单独报出来。
 */
function directionRetireSignal(dir, items, now = Date.now(), opts = {}) {
  const minClosed = Number(opts.minClosed ?? RETIRE_MIN_CLOSED);
  const minAgeDays = Number(opts.minAgeDays ?? RETIRE_MIN_AGE_DAYS);
  const minIdleDays = Number(opts.minIdleDays ?? RETIRE_MIN_IDLE_DAYS);
  const mine = (Array.isArray(items) ? items : []).filter(
    (it) => it && textOf(it.directionId) === textOf(dir && dir.id),
  );
  const status = { open: 0, doing: 0, blocked: 0, pending: 0, done: 0, dropped: 0 };
  // f-695：产出时钟用 producedAt / createdAt，不看 item.updatedAt（doctor 修复会写它）。
  let lastActivityAt = Math.max(Number((dir && dir.producedAt) || 0), Number((dir && dir.createdAt) || 0));
  for (const it of mine) {
    const key = ['open', 'doing', 'blocked', 'pending', 'done', 'dropped'].includes(textOf(it.status))
      ? textOf(it.status)
      : 'open';
    status[key] += 1;
    lastActivityAt = Math.max(lastActivityAt, Number(it.createdAt || 0));
  }
  const open = status.open + status.doing + status.blocked;
  const bornAt = Number((dir && (dir.acceptedAt || dir.createdAt)) || 0);
  const ageDays = bornAt ? daysBetween(bornAt, now) : 0;
  const idleDays = lastActivityAt ? daysBetween(lastActivityAt, now) : ageDays;
  // 小时数直接用毫秒算：idleDays 只保留 1 位小数，13 小时会被量化成 0.5 天 = 12 小时，
  // 「已完成通路」的 12h 门槛就分不清 12h 与 13h 了（f-557 单测抓到）。
  const idleHours = lastActivityAt
    ? Math.round(((Number(now) - lastActivityAt) / 3600000) * 10) / 10
    : Math.round(ageDays * 24 * 10) / 10;
  const alreadyRetired = textOf(dir && dir.status) === 'retired';
  const completeIdleHours = Number(opts.completeIdleHours ?? RETIRE_COMPLETE_IDLE_HOURS);
  // 已完成通路（f-557）：条目全收尾 + 收尾数够 + 最近 N 小时没有新产出。
  const completedIdle = open === 0 && status.done >= minClosed && idleHours >= completeIdleHours;
  const agePath = open === 0 && status.done >= minClosed && ageDays >= minAgeDays && idleDays >= minIdleDays;
  const reasons = [];
  const unmet = [];
  if (open > 0) unmet.push(`${open} 条未收尾`);
  else reasons.push('0 条未收尾');
  if (status.done >= minClosed) reasons.push(`已收尾 ${status.done} 条`);
  else unmet.push(`已收尾 ${status.done} 条（< ${minClosed}）`);
  if (completedIdle) {
    // 走「已完成」通路时，龄期不再是门槛：别把「龄期 0.7 天（< 7）」当成未满足条件报出来。
    reasons.push(`已完成且 ${idleHours} 小时无新产出`);
  } else {
    if (ageDays >= minAgeDays) reasons.push(`龄期 ${ageDays} 天`);
    else unmet.push(`龄期 ${ageDays} 天（< ${minAgeDays}）`);
    if (idleDays >= minIdleDays) reasons.push(`闲置 ${idleDays} 天`);
    else unmet.push(`闲置 ${idleDays} 天（< ${minIdleDays}）`);
  }
  const candidate = !alreadyRetired && (completedIdle || agePath);
  if (alreadyRetired) reasons.unshift('已退役');
  return {
    candidate,
    ageDays,
    idleDays,
    idleHours,
    closed: status.done,
    dropped: status.dropped,
    pending: status.pending,
    open,
    items: mine.length,
    lastActivityAt,
    reasons,
    unmet,
    completedIdle,
    thresholds: { minClosed, minAgeDays, minIdleDays, completeIdleHours },
  };
}

// 退役候选留痕的去重窗口：同一条方向 10 分钟内只记一次，避免每小时维护刷出一堆重复动作。
const RETIRE_CANDIDATE_LOG_GAP_MS = 10 * 60 * 1000;

/**
 * 每小时维护时把退役候选写进动作日志（f-334）——只提示，不自动退役。
 *
 * 去重靠 actions 里已有的记录，不往 board 上加新键：账本顶层新键不加进 saveSched 就会
 * 读盘即丢（l-395 同一个坑）。纯函数，便于单测。
 */
function logDirectionRetireCandidates(board, now = Date.now()) {
  const dirs = normalizeDirections(board && board.directions);
  const items = board && Array.isArray(board.items) ? board.items : [];
  const recent = ((board && board.actions) || []).filter(
    (entry) => entry && entry.type === 'direction-retire-candidate' && now - Number(entry.at || 0) < RETIRE_CANDIDATE_LOG_GAP_MS,
  );
  const seen = new Set(recent.map((entry) => textOf(entry.directionId)));
  const logged = [];
  for (const dir of dirs) {
    if (seen.has(dir.id)) continue;
    const signal = directionRetireSignal(dir, items, now);
    if (!signal.candidate) continue;
    logAction(board, 'scheduler', 'direction-retire-candidate', {
      directionId: dir.id,
      title: dir.title,
      idleDays: signal.idleDays,
      closed: signal.closed,
      reasons: signal.reasons.slice(0, 4).join(' / ').slice(0, 200),
    });
    logged.push(dir.id);
  }
  return logged;
}

// 机器自己退役：退役候选（f-333）以前只在卡片上提示，得有人来点「退役」——
// 一件纯账本事实的判定却要人来做，就是「机不找人」的反面（望月 2026-11-07 截图指出）。
// 口径：候选**持续** RETIRE_AUTO_AFTER_MS 才算确认，过时由机器自己退；
// 停用（enabled=false）与候选态（proposed）一律不动 —— 那是人自己的意图，机器不去覆盖。
const RETIRE_AUTO_AFTER_MS = 24 * 60 * 60 * 1000;

function autoRetireDirections(board, now = Date.now()) {
  const dirs = normalizeDirections(board && board.directions);
  const items = (board && board.items) || [];
  const sched = board && board.sched && typeof board.sched === 'object' ? board.sched : {};
  const prev =
    sched.retireCandidateSeen && typeof sched.retireCandidateSeen === 'object' ? sched.retireCandidateSeen : {};
  const seen = { ...prev };
  const retired = [];
  let changed = false;
  // 已经不在账本里的方向（删了/被并了）不能永远占着这张表。
  const alive = new Set(dirs.map((dir) => dir.id));
  for (const id of Object.keys(seen)) {
    if (!alive.has(id)) {
      delete seen[id];
      changed = true;
    }
  }
  for (const dir of dirs) {
    const signal = directionRetireSignal(dir, items, now);
    const eligible = signal.candidate && dir.status === 'active' && dir.enabled === true;
    if (!eligible) {
      if (seen[dir.id]) {
        delete seen[dir.id];
        changed = true;
      }
      continue;
    }
    const first = Number(seen[dir.id] || 0);
    if (!first) {
      seen[dir.id] = now;
      changed = true;
      continue;
    }
    if (now - first < RETIRE_AUTO_AFTER_MS) continue;
    const result = setDirectionRetired(board, dir, true, now, 'machine');
    if (!result || result.ok !== true) {
      // 退不了（例如刚好又冒出未收尾条目）：清掉候选计时，下一轮重新计。
      delete seen[dir.id];
      changed = true;
      continue;
    }
    dir.runs = [
      ...(Array.isArray(dir.runs) ? dir.runs : []),
      {
        at: now,
        kind: 'retired',
        note: `机器自动退役：闲置 ${signal.idleDays} 天 / 已收尾 ${signal.closed} 条（候选持续 ${RETIRE_AUTO_AFTER_MS / 3600000}h）`,
      },
    ].slice(-20);
    delete seen[dir.id];
    changed = true;
    retired.push(dir.id);
    logAction(board, 'machine', 'direction-auto-retired', {
      directionId: dir.id,
      title: dir.title,
      idleDays: signal.idleDays,
      closed: signal.closed,
      reasons: signal.reasons.slice(0, 4).join(' / ').slice(0, 200),
    });
  }
  if (changed) {
    board.directions = dirs;
    board.sched = { ...sched, retireCandidateSeen: seen };
  }
  return retired;
}

/**
 * 大方向的每日汇报：成功/失败/受阻各多少、障碍点与矛盾点排前几、建议人做什么。
 * 全部从账本事实里算，不编数；没有的就不写。
 */
function directionReport(board, now = Date.now()) {
  const day = localDayKey(now);
  const dayStart = (() => {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
  })();
  const dirs = normalizeDirections(board.directions);
  const items = Array.isArray(board.items) ? board.items : [];
  const runs = (board.sched && board.sched.runs) || {};

  const machineOf = (dirId) => items.filter((item) => item.lane === 'auto' && item.directionId === dirId);
  const rows = dirs.map((dir) => {
    const todayRuns = (dir.runs || []).filter((run) => Number(run.at || 0) >= dayStart);
    const sent = todayRuns.filter((run) => textOf(run.kind) === 'done').length;
    const failed = todayRuns.filter((run) => /fail|stale|dropped|skipped/.test(textOf(run.kind))).length;
    const mine = machineOf(dir.id);
    const createdToday = mine.filter((item) => Number(item.createdAt || 0) >= dayStart).length;
    const status = { open: 0, doing: 0, blocked: 0, done: 0, pending: 0 };
    for (const item of mine) status[item.status] = (status[item.status] || 0) + 1;
    const rounds = mine.reduce((sum, item) => sum + Number((runs[item.id] && runs[item.id].autoRounds) || 0), 0);
    const blockers = new Map();
    for (const item of mine) {
      if (item.status !== 'blocked') continue;
      const key = blockerSignature(item.next);
      if (!key) continue;
      if (!blockers.has(key)) blockers.set(key, []);
      blockers.get(key).push(item.id);
    }
    return {
      id: dir.id,
      title: dir.title,
      scheduleLabel: directionScheduleText(dir.schedule),
      enabled: dir.enabled,
      // 工作空间状态一起报：方向没指定 / 目录没了，是「一运作就受阻」的常见根因。
      cwd: dir.cwd,
      cwdOk: workspaceCheck(dir.cwd).ok,
      cwdReason: dir.cwd ? workspaceCheck(dir.cwd).reason : '还没有指定工作空间',
      // f-783：空壳方向 —— 生效 + 却一条提示词都没有。原生定时任务照样按点唤醒机器，
      // 但「留档原话」是空白，人关心的事一句都带不上（2026-11-08 实测 d-18/d-19/d-26/d-27）。
      promptChars: textOf(dir.prompt).length,
      shell: !textOf(dir.prompt),
      runsToday: todayRuns.length,
      sent,
      failed,
      createdToday,
      rounds,
      items: mine.length,
      status,
      // 「评」：龄期 / 闲置 / 完成率 / 退役候选（f-333）。只给信号，不自动退役。
      retire: directionRetireSignal(dir, items, now),
      blockers: [...blockers.entries()].map(([reason, ids]) => ({ reason, count: ids.length, ids: ids.slice(0, 5) })),
      lastRunAt: dir.lastRunAt,
      lastResult: dir.lastResult,
    };
  });

  // 障碍点汇总：跨所有大方向，按出现次数排。
  const obstacleMap = new Map();
  for (const row of rows) {
    for (const blocker of row.blockers) {
      if (!obstacleMap.has(blocker.reason)) obstacleMap.set(blocker.reason, { reason: blocker.reason, count: 0, ids: [] });
      const entry = obstacleMap.get(blocker.reason);
      entry.count += blocker.count;
      entry.ids = [...entry.ids, ...blocker.ids].slice(0, 6);
    }
  }
  const obstacles = [...obstacleMap.values()].sort((a, b) => b.count - a.count).slice(0, 5);

  // 矛盾点：同一件事被两边都说成不同结论（目前只认「同一方向的活既存在 done 又有 blocked」这种）。
  const contradictions = [];
  for (const row of rows) {
    if (row.status.done > 0 && row.status.blocked > 0) {
      contradictions.push(`${row.id} 里既有已收尾又有受阻：同一批活对「完成」的判断不一致`);
    }
    if (row.runsToday === 0 && row.enabled) {
      contradictions.push(`${row.id} 说好要到点跑，今天一次都没跑起来`);
    }
    if (row.createdToday === 0 && row.runsToday > 0) {
      contradictions.push(`${row.id} 跑了 ${row.runsToday} 轮，但没派出一条新活`);
    }
    // f-783：空壳方向 —— 生效着、原生任务按点唤醒，但留档原话是空白。
    if (row.enabled && row.shell) {
      contradictions.push(`${row.id} 是空壳方向：提示词为空，原生任务却按点唤醒（机器读不到人到底要什么）`);
    }
  }

  // 建议：只针对算出来的障碍，每条都写清「做这件事能解开什么」。
  // 顺序按「解开它能救回多少条」排：环境 > 空转 > 授权 > 其它 —— 环境不通时后面都是次要的。
  const advice = [];
  // f-783：空壳方向排第一 —— 它比环境/空转更根本：机器被叫醒，却不知道要干什么。
  const shells = rows.filter((row) => row.enabled && row.shell);
  if (shells.length) {
    advice.push({
      text: `给 ${shells.map((row) => row.id).join('、')} 补提示词（或者先停用），别让它们按点唤醒`,
      why: `${shells.length} 条方向提示词为空：原生定时任务照旧唤醒机器，但「留档原话」是空白，人关心的事一句都带不上（2026-11-08 实测 d-18/d-19/d-26/d-27 四条全空）`,
    });
  }
  const rank = (reason) => (/环境：shell/.test(reason) ? 0 : /空转/.test(reason) ? 1 : /缺授权/.test(reason) ? 2 : 3);
  // 方向自己没指定工作空间（或目录没了）时，环境建议要指名道姓说哪一条。
  const badWorkspace = rows.filter((row) => !row.cwdOk);
  for (const obstacle of [...obstacles].sort((a, b) => rank(a.reason) - rank(b.reason) || b.count - a.count)) {
    if (/环境：shell/.test(obstacle.reason)) {
      advice.push({
        text: badWorkspace.length
          ? `给 ${badWorkspace.map((row) => row.id).join('、')} 指定一个「属主是你自己的目录」作工作空间（例如 C:\\Users\\tieshou\\supertrend_array\\array）`
          : '把这几条大方向的工作空间从「阵列根」换成它下面的 array\\ 或具体仓库（属主是你的目录），机器会话就在那儿跑',
        why: `${obstacle.count} 条机机活卡在「shell 起不来」上（${obstacle.ids.join('、')}）：它们能读能改文件，但一条命令都跑不了。根因是会话的工作空间根属主不是当前用户，换目录比改属主更省事、也不用放宽沙箱`,
      });
      continue;
    }
    if (/空转/.test(obstacle.reason)) {
      advice.push({
        text: '给相关大方向的提示词加一句「做完就 focus close、做不动就把卡点写进 next」',
        why: `${obstacle.count} 条被判定为空转（${obstacle.ids.join('、')}）：机器以为还在跑，其实那几轮已经没动静了`,
      });
      continue;
    }
    if (/缺授权/.test(obstacle.reason)) {
      advice.push({
        text: '在这些条目要动的那类授权上定个机制（always / timed / ask），别一直留在「总是询问」',
        why: `${obstacle.count} 条缺授权（${obstacle.ids.join('、')}）：机器按规矩不能自己放开，只能等你`,
      });
      continue;
    }
    advice.push({
      text: `看一眼 ${obstacle.ids.slice(0, 2).join('、')} 的「看全貌」，确认是不是同一处卡点`,
      why: `${obstacle.count} 条停在同一个说法上：${obstacle.reason}`,
    });
  }
  if (badWorkspace.length && !advice.some((entry) => /工作空间/.test(entry.text))) {
    advice.push({
      text: `给 ${badWorkspace.map((row) => `${row.id}（${row.cwdReason}）`).join('、')} 指定工作空间`,
      why: '机器会话是按方向的工作空间建的；没指定就退回阵列根，那里 shell 起不来，机器只能读不能跑',
    });
  }
  const blockedTotal = rows.reduce((sum, row) => sum + row.status.blocked, 0);
  if (blockedTotal === 0 && rows.some((row) => row.runsToday > 0)) {
    advice.push({ text: '今天没有受阻项，让它们自己跑就行', why: '所有机机条目都不在 blocked 状态' });
  }
  if (!dirs.some((dir) => dir.enabled)) {
    advice.push({ text: '把所有大方向都打开了？现在一条都没启用', why: '一条启用的大方向都没有，到点不会有任何动作' });
  }

  const maxMachine = Number(pluginConfig().machineLanePerDirection) || AUTO_ITEMS_PER_DIRECTION;
  return {
    day,
    at: now,
    totals: {
      directions: rows.length,
      enabled: rows.filter((row) => row.enabled).length,
      runsToday: rows.reduce((sum, row) => sum + row.runsToday, 0),
      sent: rows.reduce((sum, row) => sum + row.sent, 0),
      failed: rows.reduce((sum, row) => sum + row.failed, 0),
      createdToday: rows.reduce((sum, row) => sum + row.createdToday, 0),
      rounds: rows.reduce((sum, row) => sum + row.rounds, 0),
      blocked: blockedTotal,
      // 工作空间没配好 / 配了但目录没了：这两个数就是「明早该点哪里」的入口。
      noWorkspace: badWorkspace.length,
      workspaceOk: rows.length - badWorkspace.length,
      machineOpen: items.filter((item) => item.lane === 'auto' && isOpen(item)).length,
      // 「评」的总数：候选只提示，不自动退役（f-333）。
      retireCandidates: rows.filter((row) => row.retire && row.retire.candidate).length,
    },
    directions: rows,
    // 面板的「可退役候选」直接读这一份，不占 advice 的 3 条预算。
    retireCandidates: rows
      .filter((row) => row.retire && row.retire.candidate)
      .map((row) => ({
        id: row.id,
        title: row.title,
        idleDays: row.retire.idleDays,
        closed: row.retire.closed,
        dropped: row.retire.dropped,
        pending: row.retire.pending,
        reasons: row.retire.reasons,
      })),
    obstacles,
    contradictions: contradictions.slice(0, 4),
    advice: advice.slice(0, 3),
    limits: { perDirection: maxMachine, perDay: null, note: '不再按轮次限流：省成本靠「每轮必须有产出」，见 waste' },
  };
}


function directionScheduleText(schedule) {
  const s = normalizeDirectionSchedule(schedule);
  if (s.type === 'interval') {
    return s.intervalMin >= 60 && s.intervalMin % 60 === 0
      ? `每 ${s.intervalMin / 60} 小时`
      : `每 ${s.intervalMin} 分钟`;
  }
  if (s.type === 'weekly') {
    return `每周${s.weekdays.map((day) => WEEKDAY_CN[day - 1]).join('、')} ${s.time}`;
  }
  return `每天 ${s.time}`;
}

/** 下一次该跑的时间（给面板显示 + 排序用；过期未跑就是「现在」）。 */
function directionNextAt(dir, now) {
  const s = dir.schedule;
  if (s.type === 'interval') {
    const base = Number(dir.lastRunAt || dir.createdAt || 0);
    if (!base) return now;
    const next = base + s.intervalMin * 60 * 1000;
    return next <= now ? now : next;
  }
  const target = clockMinutes(s.time);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const todayAt = today.getTime() + target * 60 * 1000;
  const todayOk = s.type === 'weekly' ? s.weekdays.includes(localWeekday(now)) : true;
  if (todayOk && todayAt > now) return todayAt;
  if (todayOk && dir.lastRunDay !== localDayKey(now)) return now;
  // 今天这个点已经过了（或者今天不在每周几里）：往后找最近的那一天。
  for (let step = 1; step <= 8; step += 1) {
    const day = new Date(today.getTime());
    day.setDate(day.getDate() + step);
    if (s.type === 'weekly' && !s.weekdays.includes(day.getDay() === 0 ? 7 : day.getDay())) continue;
    return day.getTime() + target * 60 * 1000;
  }
  return now + 24 * 60 * 60 * 1000;
}

function directionIsDue(dir, now) {
  const s = dir.schedule;
  if (s.type === 'interval') {
    const base = Number(dir.lastRunAt || dir.createdAt || 0);
    if (!base) return false;
    return now - base >= s.intervalMin * 60 * 1000;
  }
  // 同日只跑一次：哪怕上一轮失败也不在当天反复重试（否则就是 60 秒一次的空转）。
  if (dir.lastRunDay === localDayKey(now)) return false;
  if (s.type === 'weekly' && !s.weekdays.includes(localWeekday(now))) return false;
  return localMinutes(now) >= clockMinutes(s.time);
}

/**
 * 发给 agent 的那段提示词。留档原文一字不动地夹在中间，前后是「怎么干活」的硬约束。
 * 计划列表不在这里硬性解析：agent 有 focus 工具，直接让它把计划落成焦点条目，
 * 这样计划自然带 id / stall / next / plan，和账本其余部分同构。
 */
function composeDirectionPrompt(dir, now, opts = {}) {
  const day = localDayKey(now);
  const brief = dir.prompt.replace(/\s+/g, ' ').trim();
  const ws = directionWorkspace(dir);
  // f-236：同一条方向今天已经跑过，就换紧凑守则（全文 1293 字，每天重复十几次纯属烧钱）。
  // 首轮仍给全文——新一天的第一轮最需要完整判据。
  // f-277：原生定时任务每 30 分钟投递一次，本质就是重复轮 —— 一律 compact。
  // （原来靠 dir.runs 判断，但原生投递不写 runs，于是恒为全文；opts.compact 显式压过它。）
  const ranToday =
    opts.compact === true ||
    (Array.isArray(dir.runs) ? dir.runs : []).some(
      (run) => run && run.at && localDayKey(Number(run.at)) === day,
    );
  return [
    // f-484：不再把「守则 4 条 + 授权现状」贴进方向提示词 —— 每步固定注入已经给了同一段
    // （creedBlock compact 314 字 + 授权摘要，`/focus-board/budget` 可核）。实测每个方向
    // 的定时任务 prompt 里这部分原样重复 314 字（d-18 占 10.6%，d-16 占 21.2%，d-19 占 13.8%），
    // d-19 每 30 分钟一轮 ≈ 15k 字/天纯重复。这里只留一句指针。
    '【规则与授权】见每步固定注入（守则 16 条摘要 + 授权台账），此处不重复。',
    '',
    `【大方向 ${dir.id}】${dir.title}`,
    '',
    `留档原话（${day}）：${brief}`,
    '',
    '具体指什么自己查（代码 / 文档 / 记忆 / 网络，给 file:line 或链接），别回来问我点哪一块；先定位范围再往下走。',
    '',
    `工作空间：${ws}（只在这里干活；别去上级目录，那里 shell 起不来。要新目录就在它下面建。）`,
    '',
    '本轮按序做：',
    '0. 先看机机页 origin=\'human\' 的条目（人写下的具体问题优先），做完写 conclusion。',
    '1. 先调查再动手：项目代码与文档（给 file:line）、DSH 记忆（hindsight / engram / 历史会话 / 账本）、最近提交与相关条目；需要外部信息就查网络并给链接。',
    '2. 压成计划清单：每项写「现状 / 缺口 / 这轮做什么 / 改哪些文件 / 怎么验」，判据要具体，别写空话。',
    `2.5 自评：direction list 标可退役就先 close/drop 未收尾或转交（focus update <id> direction=<另一条>），再 focus direction mode=retire id=${dir.id}。`,
    `3. 落成机机条目：focus open lane:'auto' direction:'${dir.id}' stall:'machine'，next / plan 写清；一次 ≤3 条，先 focus list 别重复建。不建 choice / clarify、不向人要东西（守则 26 / 30）；必须授权的动作就绕开，绕不过就停下写清。`,
    '4. 确实没有值得做的，直说「这轮不用动」并给理由，别硬造。',
    '4.5 推到完善：收尾前对照 plan/verify，缺证据先补；plan 还有 todo/doing 就别 close。',
    '5. 收口（守则 3 / 5）：继续 → 只追加 note；停下 → status=blocked + stallNote / next；收尾 → close + conclusion + artifact。只写 note 不改状态 = 空转。',
    '6. 本轮只调查 + 列计划 + 派活：不改代码、不 push、不部署、不写生产库；改动交给 auto 条目。',
    '7. 不提权（不传 sandbox_permissions / 不 runas）；绕不过就写进条目停下。',
    '8. 回一句：这轮看到什么、建了哪几条（带 id）。',
    '9. 一轮做不完用 create_goal 建原生目的（maxGoalRounds 6-12）；做到 update_goal complete。',
  ].join('\n');
}

/**
 * f-277：原生任务 prompt 的刷新判据。
 *
 * 宿主的 schedule 是「创建时把 prompt 存下来」的；插件以前只在时间表变化时重建
 * （2026-11-06 实测 d-13 / d-14 的 prompt 里还是 15 条信条全文）。所以改守则、改文案
 * 都不影响已建的任务 —— 优化永远看不出生效。
 *
 * 判据：catalog 行带 prompt → 与期望文本逐字比；不带 prompt（旧宿主）→ 只按我们记下的
 * 字数判断（刷过一次就不再重复刷）。纯函数，便于单测。
 */
function nativePromptNeedsRefresh(dir, row, wantPrompt) {
  const have = textOf(row && row.prompt);
  const want = textOf(wantPrompt);
  if (!want) return false;
  if (have) return have !== want;
  return Number((dir && dir.nativePromptChars) || 0) !== want.length;
}

/** f-277：把原生任务的 prompt 改成期望版本（只改 prompt，不动节奏）。 */
async function refreshNativePrompt(svc, dir, wantPrompt) {
  const id = textOf(dir && dir.nativeScheduleId);
  const want = textOf(wantPrompt);
  if (!id) return { ok: false, reason: 'no-native-schedule' };
  if (!want) return { ok: false, reason: 'empty-prompt' };
  if (!svc || typeof svc.catalog !== 'function') return { ok: false, reason: 'no-catalog-api' };
  let row = null;
  try {
    const rows = await svc.catalog();
    row = (Array.isArray(rows) ? rows : []).find((entry) => textOf(entry && entry.id) === id) || null;
  } catch (error) {
    return { ok: false, reason: `catalog:${errorText(error, 90)}` };
  }
  if (!row) return { ok: false, reason: 'schedule-gone' };
  const have = textOf(row.prompt);
  if (have === want) return { ok: true, skipped: 'same', chars: want.length };
  if (typeof svc.edit !== 'function') return { ok: false, reason: 'no-edit-api' };
  const actor = textOf(dir.hostSessionId);
  // 宿主契约（dsh-schedule/lib/index.js edit）：{ id, action:'update', patch:{…} }；
  // 老宿主是平铺字段。两种都试，都失败就保留旧 prompt（绝不动节奏）。
  const attempts = [
    { via: 'v2', call: () => svc.edit({ id, action: 'update', patch: { prompt: want } }, actor) },
    { via: 'v1', call: () => svc.edit({ id, prompt: want }, actor) },
  ];
  const errors = [];
  for (const attempt of attempts) {
    try {
      await attempt.call();
      return { ok: true, refreshed: true, chars: want.length, from: have.length, via: attempt.via };
    } catch (error) {
      errors.push(`${attempt.via}:${errorText(error, 80)}`);
    }
  }
  return { ok: false, reason: errors.join(' | ').slice(0, 220) };
}

function publicDirections(board, now = Date.now()) {
  const jobs = Array.isArray(board && board.sched && board.sched.jobs) ? board.sched.jobs : [];
  const pending = new Set(jobs.filter((job) => job && job.kind === 'direction').map((job) => job.directionId));
  return normalizeDirections(board && board.directions)
    .map((dir) => ({
      id: dir.id,
      title: dir.title,
      prompt: dir.prompt,
      status: dir.status,
      // 退役时间：面板「已退役」区与恢复按钮靠它显示「什么时候退的」。
      retiredAt: Number(dir.retiredAt || 0) || null,
      // 「评」的实时信号（f-333）：卡片上的「可退役 · 闲置 N 天」用它，不依赖每天重算的 dirBrief。
      // autoRetireAt：候选第一次被记下的时刻 +24h —— 过了这个点机器自己退（f-528），人不用再点。
      retire: (() => {
        const signal = directionRetireSignal(dir, board.items || [], now);
        const seenMap = board && board.sched && board.sched.retireCandidateSeen;
        const first = Number((seenMap && seenMap[dir.id]) || 0);
        return { ...signal, autoRetireAt: first ? first + RETIRE_AUTO_AFTER_MS : 0 };
      })(),
      origin: dir.origin,
      confidence: dir.confidence,
      evidence: dir.evidence,
      nativeScheduleId: dir.nativeScheduleId,
      // f-773：面板/接口要能看到「这条方向跑在哪个预设」——否则人无法核对
      // 「自己优化自己的机机任务」到底吃的是创造模式还是 profile 默认（实测 22 条方向里 3 条是空的）。
      agentPreset: textOf(dir.agentPreset),
      enabled: dir.enabled,
      schedule: dir.schedule,
      scheduleLabel: directionScheduleText(dir.schedule),
      // 工作空间：cwd 是设定的目录；cwdState 是当下能不能用（不存在 / 没权限要当面说清）。
      cwd: dir.cwd,
      cwdState: dir.cwd ? workspaceCheck(dir.cwd) : { ok: false, path: '', reason: '还没有指定工作空间' },
      hostSessionCwd: dir.hostSessionCwd,
      tags: dir.tags,
      sessionId: dir.sessionId,
      hostSessionId: dir.hostSessionId,
      createdAt: dir.createdAt,
      updatedAt: dir.updatedAt,
      lastRunAt: dir.lastRunAt,
      lastRunDay: dir.lastRunDay,
      lastResult: dir.lastResult,
      nextAt: dir.enabled ? directionNextAt(dir, now) : 0,
      pending: pending.has(dir.id),
      runs: dir.runs.slice(-8).reverse(),
    }))
    .sort((a, b) => Number(a.nextAt || 0) - Number(b.nextAt || 0));
}

const DISCOVER_MIN_FRAGMENTS = 3;
const DISCOVER_GAP_MS = 6 * 60 * 60 * 1000;   // 6 小时一轮：人的「反复诉求」不必等一天才被归纳
const DISCOVER_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * 方向发现那一轮的提示词：把「人提了、但没被任何方向接住」的原话摊给 AI 看，
 * 让它归纳成 0-3 条候选方向。这一步只归纳与提议，不改代码 —— 和方向自己的那一轮同构。
 */
function composeDiscoverPrompt(fragments, now, utterances = []) {
  const rows = fragments
    .slice(-40)
    .map((entry) => `- ${localDayKey(entry.at)} ${entry.text}`)
    .join('\n');
  // 全量人话：连「被某条方向接住」的也列出来 —— 反复出现却被拆散吸收的规律只有在这里才看得见。
  const utterRows = (Array.isArray(utterances) ? utterances : [])
    .slice(-60)
    .map((entry) => `- ${localDayKey(entry.at)} 【${entry.directionId || '未归属'}】${entry.text}`)
    .join('\n');
  return [
    '【大方向发现】这一轮不是干活，是归纳。',
    '',
    `A. 人提了、但没被任何一条大方向接住的（${fragments.length} 条原话）：`,
    rows || '（无）',
    '',
    `B. 最近全部人话（含已被某条方向接住的，标了归属；共 ${(utterances || []).length} 条）：`,
    utterRows || '（无）',
    '',
    '重点看 B：如果同一类诉求散落在不同方向（每条都「接住了」但没人管整体），那本身就是一条缺失的大方向。',
    '',
    '请判断：这里面有没有反复出现的诉求，足以成为一条新的「大方向」（一个会持续演进的方向，而不是一次性任务）？',
    '',
    '做法：',
    '1. 先 focus direction list 看现有方向，别重复。',
    '2. 把能归成一类的诉求归纳成 0-3 条候选方向；每条用 focus direction propose 写入，必须给：',
    '   - title：一句话方向名（≤20 字，像「品牌推广-小红书」那样是持续演进的事）；',
    '   - prompt：一句话目标，用人的原话复述，不要自己发挥；',
    '   - tags：2-5 个关键词（人以后提到它们时，同类问题会自动截流进这条方向）；',
    '   - evidence：支撑它的用户原话片段（原样引用，不要改写）；',
    '   - confidence：0-1，你有多大把握这是「反复出现的规律」而不是一次性任务。',
    '3. 找不到规律就直说「这轮没有值得建的方向」，不要硬造。',
    '4. 只做归纳与提议：不改代码、不 push、不部署、不花钱。',
    '',
    `今天是 ${localDayKey(now)}。`,
  ].join('\n');
}

/**
 * 方向发现：人提的诉求连续几次没被任何方向接住，就该让 AI 归纳出一条新方向。
 * 不为此新建会话：借一条已经在跑的、有宿主会话的方向，把素材塞给它（省一次冷启动）。
 * 门：至少 3 条新素材、距上一次 ≥24h、队列里没有同类任务。
 */
/**
 * 方向 job 该发什么提示词（f-235）：job.prompt 是「排队那一刻」按当时状态写好的，
 * 排久了（>10 分钟）里面的 current 步骤 / 失败次数 / 卡点都已过时 —— 那就是望月说的「不合时宜」。
 * 陈旧 job 一律按当下的方向状态重写，只有刚排上的才复用原文本。纯函数，便于单测。
 */
function directionPromptFor(job, dir, now = Date.now()) {
  const ageMin = Math.round((now - Number((job && job.at) || 0)) / 60000);
  const fresh = textOf(job && job.prompt);
  if (ageMin > 10 || !fresh) {
    return { text: composeDirectionPrompt(dir, now), recomposed: ageMin > 10 };
  }
  return { text: fresh, recomposed: false };
}

function directionDiscovery(board, cfg, now = Date.now()) {
  const raw = board && board.sched && typeof board.sched === 'object' ? board.sched : {};
  // 机器自己写给方向的那段提示词不算「人的原话」：人只看到标题，派活时喂给会话的却是整段 prompt。
  // 不拦的话，发现轮会拿自己写过的派活提示去归纳，越归纳越像自己（2026-11-06 实测 d-6 的提示词
  // 就被 intake 拆成片段收进了 unmatched）。
  const ownPrompts = normalizeDirections(board.directions)
    .map((dir) => textOf(dir.prompt).replace(/\s+/g, ''))
    .filter((text) => text.length >= 20);
  const isOwnPrompt = (text) => {
    const norm = textOf(text).replace(/\s+/g, '');
    if (norm.length < 12) return false;
    return ownPrompts.some((prompt) => prompt.includes(norm) || norm.includes(prompt));
  };
  const usable = (entry) =>
    entry &&
    now - Number(entry.at || 0) < DISCOVER_WINDOW_MS &&
    textOf(entry.text) &&
    // 历史里已经混进来的系统包装文本（DSH 提醒 / 插件自己发的）不再当素材。
    !isSystemishText(entry.text) &&
    !isOwnPrompt(entry.text);
  const pool = (Array.isArray(raw.unmatched) ? raw.unmatched : []).filter(usable);
  const empty = { jobs: [], pool };
  if ((cfg && Array.isArray(cfg.jobs) ? cfg.jobs : []).some((job) => job && job.kind === 'discover')) return empty;
  const lastAt = Number(raw.lastDiscoverAt || 0);
  if (lastAt && now - lastAt < DISCOVER_GAP_MS) return empty;
  const cursor = Number(raw.discoverCursor || 0);
  const fresh = pool.filter((entry) => Number(entry.at || 0) > cursor);
  // 全量人话（含被方向接住的）：用来找「反复出现却被分散吸收」的规律。
  // 老账本没有 utterances（这个字段是 2026-11-06 才加的）：用 unmatched 兜底，
  // 别让「过去被提过、却没被接住」的历史在升级后凭空消失。
  const utterSource = Array.isArray(raw.utterances) && raw.utterances.length
    ? raw.utterances
    : (Array.isArray(raw.unmatched) ? raw.unmatched.map((row) => ({ ...row, directionId: '' })) : []);
  const utterPool = utterSource.filter(usable);
  const freshUtter = utterPool.filter((entry) => Number(entry.at || 0) > cursor);
  // 触发条件：没被接住的 ≥3 条；或全量人话里出现了 ≥5 条新样本（够归纳一次规律）。
  const enough = fresh.length >= DISCOVER_MIN_FRAGMENTS || freshUtter.length >= 5;
  if (!enough) return empty;
  const target = normalizeDirections(board.directions)
    .filter((dir) => dir.enabled && dir.status === 'active' && dir.hostSessionId)
    .sort((a, b) => Number(b.lastRunAt || 0) - Number(a.lastRunAt || 0))[0];
  if (!target) return empty;
  const job = {
    id: `j-${Number((cfg && cfg.seq) || 0) + 1}`,
    kind: 'discover',
    at: now,
    directionId: target.id,
    sessionId: target.hostSessionId,
    executor: 'host',
    prompt: composeDiscoverPrompt(fresh, now, freshUtter),
  };
  board.sched = {
    ...raw,
    discoverCursor: Math.max(...fresh.map((entry) => Number(entry.at || 0))),
    lastDiscoverAt: now,
  };
  return { jobs: [job], pool };
}

/**
 * 到点了就排一条 direction 任务。返回新的 directions 与 jobs —— 由 schedTick 落盘。
 * 一天最多起两条，避免五条大方向全卡在 0 点同一秒往会话里灌提示词。
 */
/**
 * f-262：方向停摆的判据与自愈。
 *
 * 实测背景（2026-11-06 21:0x）：8 条大方向全部 enabled=false，整整两小时 `direction-done` = 0，
 * 账本里一条告警都没有 —— 自动化静默归零，人只在查 token 时才发现。
 * 判据三条同时满足才算停摆：
 *   ① 调度本身是开的（sched.enabled）；
 *   ② 有 active 方向，但全部 enabled=false；
 *   ③ 距上一次方向活动 ≥30 分钟（没有 direction-queued/done 可看时退回 sched.lastDirectionAt）。
 * 处理：留痕 `directions-all-paused`（10 分钟去重）；对「有人提的未收尾条目」所属方向自动恢复，
 * 留痕 `direction-auto-resumed`。没有人提的条目时只告警不恢复 —— 不为自动化而自动化。
 */
const DIRECTION_STALL_MIN = 30;
const DIRECTION_STALL_DEDUPE_MS = 10 * 60 * 1000;

function lastDirectionActivityAt(board, now = Date.now()) {
  const acts = Array.isArray(board && board.actions) ? board.actions : [];
  let last = 0;
  for (const a of acts) {
    if (!a) continue;
    if (a.type !== 'direction-queued' && a.type !== 'direction-done' && a.type !== 'host-direction-scheduled') continue;
    last = Math.max(last, Number(a.at || 0));
  }
  const schedAt = Number((board && board.sched && board.sched.lastDirectionAt) || 0);
  return Math.max(last, schedAt);
}

function directionsStalled(board, now = Date.now()) {
  const sched = board && board.sched && typeof board.sched === 'object' ? board.sched : {};
  if (sched.enabled === false) return { stalled: false, active: 0, enabled: 0, lastAt: 0 };
  const dirs = normalizeDirections(board && board.directions);
  const active = dirs.filter((dir) => dir && dir.status === 'active');
  if (!active.length) return { stalled: false, active: 0, enabled: 0, lastAt: 0 };
  const enabled = active.filter((dir) => dir.enabled).length;
  const lastAt = lastDirectionActivityAt(board, now);
  const quiet = now - lastAt >= DIRECTION_STALL_MIN * 60 * 1000;
  return { stalled: enabled === 0 && quiet, active: active.length, enabled, lastAt };
}

/** 把「有人提的未收尾条目」所属的方向打开；返回被恢复的 id 列表。 */
function resumeDirectionsForHumanWork(board, now = Date.now()) {
  const dirs = normalizeDirections(board && board.directions);
  const want = new Set();
  for (const item of Array.isArray(board && board.items) ? board.items : []) {
    if (!item) continue;
    if (item.origin !== 'human') continue;
    if (!OPEN_STATUSES.has(item.status)) continue;
    const id = textOf(item.directionId);
    if (id) want.add(id);
  }
  const resumed = [];
  for (const dir of dirs) {
    if (!dir || dir.status !== 'active') continue;
    if (!want.has(textOf(dir.id))) continue;
    if (dir.enabled) continue;
    dir.enabled = true;
    dir.updatedAt = now;
    resumed.push(dir.id);
  }
  if (resumed.length) board.directions = dirs;
  return resumed;
}

/**
 * f-313：停等理由与授权台账对账。
 *
 * 实测背景（2026-11-07 00:08）：13 条 blocked 里，f-285/f-300 写着「等望月在生产库建资源」，
 * 但授权台账 g-3（db-write-prod）是**永久授权** —— 这些活机器本来能做，却按「等人」的形状停着；
 * 而 f-161/f-162/f-284 卡的是 g-23（db-migrate-prod，ASK），那几条停下是对的。
 * 机器没有区分两者，结果是整批一起停。这里把它变成判据：一条 blocked 若「卡点文案指向某类动作」
 * 且「该类授权是 always」，就记一条 stall-grant-mismatch，提示「这条其实机器能做」。
 */
// 「等人」的措辞：没有它就不是误判（等窗口/等数据/等重载都是机器自己的节奏）。
const PERSON_WAIT_RE = /等望月|等人|待授权|需要授权|需授权|人工|由望月|须望月/;
// 明确不是等人的形状：命中就放过（避免把「等到 09:05」「等 0–9 点窗口」判成等人）。
const NON_PERSON_WAIT_RE = /等(到)?\s*\d|等.{0,4}(窗口|重载|数据|批次|定时|上游|首次|次日)/;

const STALL_GRANT_RULES = [
  { category: 'db-write-prod', re: /生产库|写库|落库|补建|建.{0,12}资源|授组|改库/i },
  { category: 'db-migrate-prod', re: /迁移|migration|migrate/i },
  { category: 'git-push', re: /push|推送/i },
  { category: 'deploy', re: /部署|deploy|发版/i },
  { category: 'api-spend', re: /花钱|付费|采购|投放/i },
];

function grantModeOf(grants, category) {
  const rows = Array.isArray(grants) ? grants : [];
  const hit = rows.find((g) => g && g.category === category);
  if (!hit) return 'none';
  const mode = textOf(hit.mode) || 'ask';
  if (mode === 'timed') {
    const until = Number(hit.until || 0) || (Number(hit.days || 0) ? Number(hit.updatedAt || 0) + Number(hit.days) * 86400000 : 0);
    return until && until < Date.now() ? 'ask' : 'always';
  }
  return mode;
}

/** 一条 blocked 条目「卡在哪类动作上」；判不出来返回空串（不强判）。 */
function stallGrantCategory(item) {
  const stall = item && item.stall && typeof item.stall === 'object' ? item.stall : {};
  const blob = `${textOf(stall.note)} ${textOf(item.next)}`;
  if (!blob.trim()) return '';
  // 只处理「等人/等授权」这种形状：等窗口、等重载、等数据、等定时都不是误判，放过。
  if (!PERSON_WAIT_RE.test(blob)) return '';
  if (NON_PERSON_WAIT_RE.test(blob)) return '';
  for (const rule of STALL_GRANT_RULES) {
    if (rule.re.test(blob)) return rule.category;
  }
  return '';
}

/** 停等与授权不一致的条目：卡在某类动作、而该类是 always 授权。 */
function findStallGrantMismatch(board, grants) {
  const out = [];
  for (const item of Array.isArray(board && board.items) ? board.items : []) {
    if (!item || item.status !== 'blocked') continue;
    if (item.lane !== 'auto' && item.origin !== 'human') continue;
    const category = stallGrantCategory(item);
    if (!category) continue;
    if (grantModeOf(grants, category) !== 'always') continue;
    out.push({ id: item.id, category, title: textOf(item.title).slice(0, 40) });
  }
  return out;
}

/**
 * 读授权台账（只读；没有就返回空数组 —— 判不出来时不报警，避免误报）。
 */
function readGrantsForStallCheck() {
  try {
    const file = path.join(path.dirname(boardPath()), 'grants.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rows = data && Array.isArray(data.grants) ? data.grants : [];
    return rows.map((g) => ({ category: textOf(g && g.category), mode: textOf(g && g.mode), days: g && g.days, updatedAt: g && g.updatedAt }));
  } catch {
    return [];
  }
}

function directionDue(board, cfg, now = Date.now()) {
  const dirs = normalizeDirections(board && board.directions);
  const jobs = [];
  const pending = (cfg && Array.isArray(cfg.jobs) ? cfg.jobs : []).filter((job) => job && job.kind === 'direction');
  const pendingIds = new Set(pending.map((job) => job.directionId));
  // 一轮只发一条：上一条还没被面板执行掉，就别再往里塞，否则几条大方向会在同一分钟里互相踩。
  if (pending.length >= DIRECTION_MAX_PENDING) return { directions: dirs, jobs };
  // 两条大方向之间留间隔：0 点撞车的五条 → 0:00 / 0:10 / 0:20 …，各自跑各自的。
  const lastAt = Number((board && board.sched && board.sched.lastDirectionAt) || 0);
  if (lastAt && now - lastAt < DIRECTION_GAP_MIN * 60 * 1000) return { directions: dirs, jobs };
  // 每条大方向手头还压着多少活：积压太多就先不派新的（见 AUTO_ITEMS_PER_DIRECTION）。
  const openByDirection = new Map();
  for (const item of board && Array.isArray(board.items) ? board.items : []) {
    if (item.lane !== 'auto') continue;
    if (!OPEN_STATUSES.has(item.status)) continue;
    openByDirection.set(item.directionId || '', Number(openByDirection.get(item.directionId || '') || 0) + 1);
  }
  // 排队顺序：先按「原定几点」（早的优先），同一时刻的按创建顺序 —— 每天轮到的次序都是可预期的。
  const clockOf = (dir) => (dir.schedule.type === 'interval' ? 24 * 60 : clockMinutes(dir.schedule.time));
  const due = dirs
    // 已经交给宿主原生「自动化任务」的方向，焦点台不再自己排 —— 否则会一天跑两遍。
    .filter((dir) => dir.enabled && dir.prompt && !dir.nativeScheduleId && !pendingIds.has(dir.id) && directionIsDue(dir, now))
    .filter((dir) => Number(openByDirection.get(dir.id) || 0) < AUTO_ITEMS_PER_DIRECTION)
    .sort((a, b) => clockOf(a) - clockOf(b) || Number(a.createdAt || 0) - Number(b.createdAt || 0));
  for (const dir of due) {
    if (jobs.length >= DIRECTION_PER_TICK) break;
    const jobId = `j-${Number((cfg && cfg.seq) || 0) + jobs.length + 1}`;
    jobs.push({
      id: jobId,
      kind: 'direction',
      directionId: dir.id,
      at: now,
      title: dir.title,
      sessionId: dir.sessionId,
      // 谁去发：默认宿主自己发（不需要浏览器）；关掉 hostExec 才交回面板。
      executor: hostExecEnabled() ? 'host' : 'client',
      prompt: composeDirectionPrompt(dir, now),
    });
    dir.lastRunAt = now;
    dir.lastRunDay = localDayKey(now);
    dir.lastResult = 'queued';
    dir.runs = [...dir.runs, { at: now, kind: 'queued', jobId }].slice(-20);
  }
  return { directions: dirs, jobs };
}

/**
 * f-783：保存方向时 prompt 的取值口径（纯函数，便于单测）。
 *
 * 以前是 `dir.prompt = textOf(body.prompt)` 无条件覆盖：只改 agentPreset / 时间表的 save
 * 会把留档原话抹成空串。实测 2026-11-08：给 d-18/d-19/d-26/d-27 写 cordis 之后四条
 * promptlen 全变 0，而原生定时任务照旧每小时唤醒，「留档原话」永远是空白。
 *
 * 口径：① 这次没带 prompt 字段 → 沿用旧值；② 带了但是空白 → 沿用旧值并把 ignored 报给调用方
 * （留痕用，不静默）；③ 带了有内容 → 覆盖（≤8000 字）。
 */
function promptAfterSave(current, body) {
  const cur = textOf(current);
  const has = Boolean(body) && Object.prototype.hasOwnProperty.call(body, 'prompt');
  if (!has) return { prompt: cur, ignored: false };
  const next = textOf(body.prompt).slice(0, 8000);
  if (!next) return { prompt: cur, ignored: true };
  return { prompt: next, ignored: false };
}

async function directionRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const board = loadBoard();
  const now = Date.now();
  if (req.method === 'GET') {
    return sendJson(res, 200, {
      directions: publicDirections(board, now),
      workspaces: candidateWorkspaces(),
      sched: { enabled: !(board.sched && board.sched.enabled === false) },
    });
  }
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const action = textOf(body && body.action) || 'save';
  const dirs = normalizeDirections(board.directions);
  const reply = (payload) =>
    sendJson(res, 200, {
      ok: true,
      ...payload,
      directions: publicDirections({ ...board, directions: dirs }, now),
      workspaces: candidateWorkspaces(),
      sched: { enabled: !(board.sched && board.sched.enabled === false) },
    });

  if (action === 'save') {
    const id = textOf(body.id);
    const title = textOf(body.title).slice(0, 120);
    if (!title) return sendJson(res, 400, { error: '大方向得有个标题' });
    let dir = id ? dirs.find((entry) => entry.id === id) : null;
    // f-783：prompt 只在这次真的带了新值时才覆盖。
    // 以前是 `dir.prompt = textOf(body.prompt)` 无条件写 —— 只改 agentPreset / 时间表的 save
    // （2026-11-08 给 d-18/d-19/d-26/d-27 写 cordis 就是这么写的）会把留档原话抹成空串，
    // 而原生定时任务照旧按点唤醒，「留档原话」永远是空白。
    const promptPick = promptAfterSave(dir && dir.prompt, body);
    if (id && !dir) return sendJson(res, 404, { error: 'unknown direction' });
    // 工作空间必填：没有它就等于让机器在阵列根里干活 —— 那里 shell 起不来。
    // 编辑时留空则沿用原值，不然改个标题还得重填目录。
    const rawCwd = textOf(body.cwd) || textOf(dir && dir.cwd);
    const cwdCheck = workspaceCheck(rawCwd);
    if (!cwdCheck.ok) {
      return sendJson(res, 400, {
        error: `工作空间不合格：${cwdCheck.reason}。要写一个存在的绝对路径，例如 C:\\Users\\tieshou\\supertrend_array\\array`,
      });
    }
    const created = !dir;
    if (!dir) {
      if (dirs.length >= DIRECTION_MAX) return sendJson(res, 400, { error: `最多留档 ${DIRECTION_MAX} 条大方向` });
      board.dirSeq = Number(board.dirSeq || 0) + 1;
      dir = {
        id: `d-${board.dirSeq}`,
        createdAt: now,
        updatedAt: now,
        enabled: true,
        lastRunAt: 0,
        lastRunDay: '',
        lastResult: '',
        runs: [],
      };
      dirs.push(dir);
    }
    dir.title = title;
    dir.prompt = promptPick.prompt;
    // 带了 prompt 但只有空白：沿用旧值并留痕 —— 别让人以为「我清空了」，也别静默把原话弄丢。
    if (promptPick.ignored) {
      logAction(board, 'human', 'direction-save-empty-prompt-ignored', { directionId: textOf(dir.id) });
    } else if (created && !textOf(dir.prompt)) {
      logAction(board, 'human', 'direction-save-empty-prompt', { directionId: textOf(dir.id) });
    }
    dir.schedule = normalizeDirectionSchedule(body.schedule);
    // agentPreset：让「焦点台自身优化」这类方向跑在更有自省能力的模式里（如 cordis = 创造模式）。
    // 空字符串表示回到 profile 默认预设。
    if (body.agentPreset !== undefined) {
      const preset = textOf(body.agentPreset).slice(0, 40);
      const before = textOf(dir.agentPreset);
      dir.agentPreset = preset;
      // f-773：预设变更要留痕 —— 否则「这条方向为什么突然变聪明/变笨」事后查不到。
      if (before !== preset) {
        logAction(board, 'machine', 'direction-preset-set', {
          directionId: textOf(dir.id),
          from: before || '(profile 默认)',
          to: preset || '(profile 默认)',
        });
      }
    }
    dir.sessionId = textOf(body.sessionId) || dir.sessionId || '';
    // 关键词：逗号 / 顿号 / 空格分开都认；一个都没填就等于「不截流」，只能显式写 d-X。
    if (body.tags !== undefined) {
      const raw = Array.isArray(body.tags) ? body.tags : String(body.tags || '').split(/[,，、;；\s]+/);
      dir.tags = raw.map((tag) => textOf(tag).slice(0, 20)).filter(Boolean).slice(0, 20);
    }
    // 换了目录就丢掉旧宿主会话：会话的 cwd 是 create 时定死的，复用等于继续卡住。
    if (textOf(dir.cwd) !== cwdCheck.path) {
      dir.hostSessionId = '';
      dir.hostSessionCwd = '';
    }
    dir.cwd = cwdCheck.path;
    if (body.enabled !== undefined) dir.enabled = Boolean(body.enabled);
    // 新建当天若「今天这个点已经过了」，就别立刻补跑：傍晚存一条「每天 0 点」，
    // 不该在保存的那一秒静默花掉一轮 token。明天按点开始；今天想跑就点「立即执行一次」。
    if (created && dir.schedule.type !== 'interval') {
      const clock = clockMinutes(dir.schedule.time);
      const todayOk = dir.schedule.type !== 'weekly' || dir.schedule.weekdays.includes(localWeekday(now));
      if (todayOk && localMinutes(now) >= clock) dir.lastRunDay = localDayKey(now);
    }
    dir.updatedAt = now;
    board.directions = dirs;
    saveBoard(board);
    logAction(board, 'human', 'direction-save', { directionId: dir.id, title: dir.title });
    return reply({ id: dir.id });
  }

  const dir = dirs.find((entry) => entry.id === textOf(body.id));
  if (!dir) return sendJson(res, 404, { error: 'unknown direction' });

  if (action === 'accept') {
    if (!dir.prompt) return sendJson(res, 400, { error: '这条方向还没有提示词' });
    const check = workspaceCheck(dir.cwd);
    if (!check.ok) return sendJson(res, 400, { error: `工作空间不可用：${check.reason}` });
    dir.status = 'active';
    dir.enabled = true;
    dir.acceptedAt = now;
    dir.updatedAt = now;
    board.directions = dirs;
    saveBoard(board);
    logAction(board, 'human', 'direction-accept', { directionId: dir.id, confidence: dir.confidence });
    syncDirectionNative(dir.id);
    return reply({ id: dir.id, accepted: true });
  }

  if (action === 'remove') {
    if (dir.origin !== 'ai' || dir.status === 'active') {
      return sendJson(res, 400, { error: '只删 AI 提、还没采纳的候选；已生效的方向用「删除」' });
    }
    board.directions = dirs.filter((entry) => entry.id !== dir.id);
    saveBoard(board);
    logAction(board, 'human', 'direction-remove', { directionId: dir.id, title: dir.title });
    return reply({ removed: dir.id });
  }

  if (action === 'intake') {
    // 人在卡片里填「我有个具体问题」：直接收成这条方向的机机条目，不走对话。
    const ask = textOf(body.text).trim().slice(0, 1200);
    if (ask.length < 4) return sendJson(res, 400, { error: '写具体一点：哪个页面 / 哪个操作 / 什么现象' });
    const item = createIntakeItem(board, dir, ask, 'panel', now, textOf(body.sessionId));
    if (!item) return sendJson(res, 400, { error: '没建出条目' });
    saveBoard(board);
    logAction(board, 'human', 'direction-intake', { directionId: dir.id, itemId: item.id });
    return reply({ itemId: item.id });
  }

  if (action === 'probe') {
    // 工作空间体检：真的在这个目录里建一个会话、真的跑一条命令，再把过程摊开给人看。
    // 为什么值得单独做：属主 / 权限问题只有真跑才暴露，而机器一轮里未必用到 shell，
    // 人就一直以为「配好了，只是它还没开始跑」——2026-11-05 就是这么误判的。
    const controller = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('sessionController') : null;
    if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
      return sendJson(res, 400, { error: '宿主没有 sessionController（插件没重载？）' });
    }
    const check = workspaceCheck(dir.cwd);
    if (!check.ok) return sendJson(res, 400, { error: `先修好工作空间：${check.reason}` });
    let probeSessionId = '';
    try {
      const wsProbePreset = machinePresetOf(board, null, dir);
      const created = await controller.create(wsProbePreset ? { cwd: check.path, agentPreset: wsProbePreset } : { cwd: check.path });
      probeSessionId = textOf(created && created.sessionId);
      if (!probeSessionId) throw new Error('宿主没建出会话');
      const accepted = await controller.prompt(
        {
          requestId: `fb-probe-${dir.id}-${Date.now()}`,
          sessionId: probeSessionId,
          mode: 'queue',
          content: [
            {
              type: 'text',
              text: [
                '这是「工作空间体检」，只做一件事，别的都不要做：',
                `用 bash 工具跑一句 \`node --version\`（工作目录就是它），把输出原样回给我。`,
                '如果 bash 起不来，把它报的错原样贴出来；不要换别的办法，也不要申请提权。',
                '不要改任何文件，也不要建焦点条目。',
              ].join('\n'),
            },
          ],
        },
        new AbortController().signal,
      );
      if (!accepted || accepted.accepted !== true) throw new Error('会话没有接收');
    } catch (error) {
      return sendJson(res, 400, { error: `体检没跑起来：${String((error && error.message) || error)}` });
    }
    dir.runs = [...dir.runs, { at: now, kind: 'probe', sessionId: probeSessionId }].slice(-20);
    board.directions = dirs;
    saveBoard(board);
    logAction(board, 'human', 'direction-probe', { directionId: dir.id, sessionId: probeSessionId });
    return reply({ probe: true, probeSessionId });
  }

  if (action === 'retire' || action === 'restore') {
    const wantRetired = action === 'retire';
    const result = setDirectionRetired(board, dir, wantRetired, now, 'human');
    if (!result.ok) return sendJson(res, 400, { error: result.text });
    board.directions = dirs;
    saveBoard(board);
    if (!wantRetired) {
      try {
        syncDirectionNative(dir.id);
      } catch {
        /* 原生任务同步失败不影响恢复本身：下一 tick 会再对账 */
      }
    }
    return reply({ id: dir.id, status: dir.status, enabled: dir.enabled });
  }

  if (action === 'toggle') {
    const wantEnabled = body.enabled !== undefined ? Boolean(body.enabled) : !dir.enabled;
    dir.enabled = wantEnabled;
    // 从「已退役」里点启用 = 恢复：不能留下 status=retired + enabled=true 这种自相矛盾的状态。
    if (wantEnabled && dir.status === 'retired') {
      dir.status = 'active';
      dir.retiredAt = null;
    }
    if (!dir.enabled) {
      // 停用就按标题前缀清扫该方向的全部原生任务（不依赖 nativeScheduleId，那个指向可能已丢）。
      const snapshot = { id: dir.id };
      dir.nativeScheduleId = '';
      Promise.resolve()
        .then(() => dropNativeSchedulesOfDirection(snapshot))
        .then((result) => {
          if (!result || result.ok !== true) {
            logAction(loadBoard(), 'human', 'direction-native-drop-failed', {
              directionId: snapshot.id,
              reason: textOf(result && result.reason).slice(0, 120),
            });
          } else if (Number(result.deleted || 0) > 0) {
            logAction(loadBoard(), 'human', 'direction-native-dropped', {
              directionId: snapshot.id,
              deleted: Number(result.deleted || 0),
            });
          }
        })
        .catch(() => {});
    }
    dir.updatedAt = now;
    board.directions = dirs;
    saveBoard(board);
    return reply({ id: dir.id, enabled: dir.enabled, status: dir.status });
  }

  if (action === 'delete') {
    // 删除方向：按标题前缀清扫它的原生任务（不依赖 nativeScheduleId，避免留下无主的定时唤醒）。
    Promise.resolve().then(() => dropNativeSchedulesOfDirection({ id: dir.id })).catch(() => {});
    board.directions = dirs.filter((entry) => entry.id !== dir.id);
    // 就地删掉，别让下面 reply() 里闭包捕获的 dirs 还带着它。
    const at = dirs.indexOf(dir);
    if (at >= 0) dirs.splice(at, 1);
    saveBoard(board);
    logAction(board, 'human', 'direction-delete', { directionId: dir.id, title: dir.title });
    return reply({ deleted: dir.id });
  }

  if (action === 'run') {
    if (!dir.prompt) return sendJson(res, 400, { error: '先写提示词，再执行' });
    const cfg = schedCfg(board);
    if (cfg.jobs.some((job) => job.kind === 'direction' && job.directionId === dir.id)) {
      return reply({ queued: false, note: '这条已经有一轮在队列里，等它先发出去' });
    }
    cfg.seq += 1;
    const jobId = `j-${cfg.seq}`;
    cfg.jobs.push({
      id: jobId,
      kind: 'direction',
      directionId: dir.id,
      at: now,
      title: dir.title,
      sessionId: dir.sessionId,
      // 手动这一轮也交给宿主：不然它会发进「人自己的对话」，还在浏览器关着时干等。
      // 宿主执行会用它自己的会话（= 这条方向的工作空间），和人机对话互不打扰。
      executor: hostExecEnabled() ? 'host' : 'client',
      prompt: composeDirectionPrompt(dir, now),
    });
    dir.lastRunAt = now;
    dir.lastRunDay = localDayKey(now);
    dir.lastResult = 'queued(manual)';
    dir.runs = [...dir.runs, { at: now, kind: 'queued', jobId, manual: true }].slice(-20);
    board.directions = dirs;
    const raw = board.sched && typeof board.sched === 'object' ? board.sched : {};
    board.sched = { ...raw, jobs: cfg.jobs, seq: cfg.seq };
    saveBoard(board);
    logAction(board, 'human', 'direction-run', { directionId: dir.id, jobId });
    return reply({ queued: true, jobId });
  }

  return sendJson(res, 400, { error: `unknown action ${action}` });
}

/* ------------------------------------------------------------------ */
/* 调度器：唯一的「什么时候该跑什么」的权威                              */
/* 宿主决定该跑哪些动作（重新判断 / 发送），客户端只是执行器并回报结果；   */
/* 每条都受「最小间隔 + 每小时上限 + 同一代去重」约束，从根上防自激循环。  */
/* ------------------------------------------------------------------ */

const SCHED_DEFAULT = {
  enabled: true,
  cascade: true,
  tickSec: 60,
  maxPerTick: 3,
  minGapMin: 10,
  maxPerHour: 2,
  jobs: [],
  runs: {},
  lastTick: 0,
  seq: 0,
};

function schedCfg(board) {
  const raw = board && board.sched && typeof board.sched === 'object' ? board.sched : {};
  // 只有望月显式设过的才写进 overrides；节奏本身由当期模式推导，别把推出来的数当配置存回去。
  const ov = raw.overrides && typeof raw.overrides === 'object' ? raw.overrides : {};
  const activity = activityState(board);
  // f-225：总闸从「collab 60 次/小时、最小间隔 1 分钟」收紧。实测机机轮次约 15 次/小时、
  // 方向约 10 次/小时，60 的上限等于不设防；改成 20 次/小时 + 5 分钟最小间隔，
  // 让「同一件事刚派完又被叫起来」这类空转先冷却。空闲态比协作态更轻，不是更松。
  const eff =
    activity.mode === 'collab'
      ? { tickSec: 30, minGapMin: 5, maxPerHour: 20, maxPerTick: 4 }
      : { tickSec: 60, minGapMin: 8, maxPerHour: 12, maxPerTick: 4 };
  return {
    enabled: raw.enabled !== false,
    cascade: raw.cascade !== false,
    tickSec: Math.max(15, Math.min(7200, Number(ov.tickSec) || eff.tickSec)),
    maxPerTick: Math.max(1, Math.min(20, Number(ov.maxPerTick) || eff.maxPerTick)),
    minGapMin: Math.max(1, Math.min(240, Number(ov.minGapMin) || eff.minGapMin)),
    maxPerHour: Math.max(1, Math.min(30, Number(ov.maxPerHour) || eff.maxPerHour)),
    overrides: ov,
    // 大方向的活跃窗口（f-231）：默认 0–9 点，只在官方空闲时段派活。
    // 必须从 raw 里透出来 —— saveSched 是 {...cfg}，不进这份 cfg 就会被整段抹掉
    // （和 intake / subagents 同一个形状的坑）。
    directionWindow:
      raw.directionWindow && typeof raw.directionWindow === 'object'
        ? raw.directionWindow
        : ov.directionWindow && typeof ov.directionWindow === 'object'
          ? ov.directionWindow
          : undefined,
    // 机器车道的静默窗口（f-251 / f-247）：默认全天（0–24）＝行为不变；
    // 人设成 {startHour:9,endHour:19} 就只在工作时段派机机活，夜里彻底安静。
    machineWindow:
      raw.machineWindow && typeof raw.machineWindow === 'object'
        ? raw.machineWindow
        : ov.machineWindow && typeof ov.machineWindow === 'object'
          ? ov.machineWindow
          : undefined,
    // 部署窗口（f-237/f-240）：默认全天；真正的约束是串行 + 同服务 20 分钟冷却。
    deployWindow:
      raw.deployWindow && typeof raw.deployWindow === 'object'
        ? raw.deployWindow
        : ov.deployWindow && typeof ov.deployWindow === 'object'
          ? ov.deployWindow
          : undefined,
    jobs: Array.isArray(raw.jobs) ? raw.jobs : [],
    runs: normalizeRuns(raw.runs),
    lastTick: Number(raw.lastTick || 0),
    seq: Number(raw.seq || 0),
    // 新增回答检测的进度（每条焦点看到第几条回答）与上一轮扫描结果。
    seen: raw.seen && typeof raw.seen === 'object' ? raw.seen : {},
    scan: raw.scan && typeof raw.scan === 'object' ? raw.scan : null,
    // 截流进度（每条会话看到第几个 seq + 已收过哪些话的哈希）。不放进这里就会被
    // saveSched 的 {...cfg} 抹掉 —— 这是「账本顶层字段别只认老的几个」那个坑的同一个形状。
    intake: raw.intake && typeof raw.intake === 'object' ? raw.intake : null,
    // 子代理台账、机器会话登记、命名表、墓碑：都属于「不在这份 cfg 里就会被整段抹掉」的旁路数据。
    // 2026-11-06 实测：一次 POST /sched 后 sched.subagents 直接变空，派出去的子代理失联。
    subagents: raw.subagents && typeof raw.subagents === 'object' ? raw.subagents : {},
    machineSessions: raw.machineSessions && typeof raw.machineSessions === 'object' ? raw.machineSessions : {},
    sessionLabels: raw.sessionLabels && typeof raw.sessionLabels === 'object' ? raw.sessionLabels : {},
    labelTombstones: Array.isArray(raw.labelTombstones) ? raw.labelTombstones : [],
    // f-649：blocked 到点复查的记录（blockedAuditTick 每 10 分钟写）。不在这份白名单里，任何一次
    // saveBoard 都会把它抹掉 —— 实测 02:15:37 写进去、02:19 已经不见了（mergeSchedFromDisk 那层
    // 也挡不住，因为 save 走的是 schedCfg → saveSched({...cfg})）。同一族坑第 N 次。
    blockedAuditAt: Number(raw.blockedAuditAt || 0),
    blockedAudit: raw.blockedAudit && typeof raw.blockedAudit === 'object' ? raw.blockedAudit : null,
    // f-664：补给通道节流键（同族白名单坑）—— 不在这份 cfg 里，saveSched 一写就被抹掉。
    laneFillAt: Number(raw.laneFillAt || 0),
    laneStalledAt: Number(raw.laneStalledAt || 0),
    // f-667：恢复判据探针（同族白名单坑）
    restoreProbeAt: Number(raw.restoreProbeAt || 0),
    restoreProbe: raw.restoreProbe && typeof raw.restoreProbe === 'object' ? raw.restoreProbe : null,
    laneWakeAt: Number(raw.laneWakeAt || 0),
    // f-709：defer 去重键/时间（同族白名单 —— 不进来就会被旧快照抹掉，于是又变成每 tick 一条）
    laneDeferKey: textOf(raw.laneDeferKey),
    laneDeferredAt: Number(raw.laneDeferredAt || 0),
    // f-687：doctor 的七品质结果也是「tick 写的度量」—— 不在这份白名单里，一次快照重建 /
    // POST /sched 就把它抹掉，报告于是永远看到「尝试过但没结果」（03:57 实测 qualityAt 缺失）。
    doctorErr: textOf(raw.doctorErr),
    qualityAt: Number(raw.qualityAt || 0),
    quality: raw.quality && typeof raw.quality === 'object' ? raw.quality : null,
    machineSessionsBootstrapped: Boolean(raw.machineSessionsBootstrapped),
    humanSessionsRestored: Boolean(raw.humanSessionsRestored),
    mode: activity.mode,
    modeLabel: activity.mode === 'collab' ? '人机协同' : '人类休息（自主推进）',
    lastSessionAt: activity.lastSessionAt,
    lastPluginSendAt: activity.lastPluginSendAt,
  };
}

/**
 * 落盘前与磁盘合并「只增不减」的调度计数（f-60）。
 * 长耗时写者（hostDispatch / giteeAutoTick / 面板 POST /sched）手里那份板可能是几十秒前的，
 * 整份覆盖会把别人刚写进去的代次盖回旧值 —— 2026-11-05 就因此让 seen 回到基线、
 * 机机闸门（rounds > 0 && generation <= lastGeneration）永远成立，条目一路空转到判死；
 * lastDirectionAt 也被写回 0，几条大方向撞车。
 * 只合并这三个只增不减的量：runs / jobs / items 是真队列与真状态，合并要另立一步。
 */
function mergeSchedFromDisk(local) {
  const out = {
    seen: { ...(local.seen && typeof local.seen === 'object' ? local.seen : {}) },
    autoDay: local.autoDay || null,
    lastDirectionAt: Number(local.lastDirectionAt || 0),
    // f-225：并发写盘（HTTP 路由 / focus 工具 / 清扫闭包各自 loadBoard→saveBoard）
    // 会把本轮 push 进 machineSent 的时间戳整段盖回旧值 —— 实测 21:03 派了两轮、盘上仍是空数组。
    // 所以跟 seen 一样按「只增不减」合并：取并集，保留最近一小时、最多 200 条。
    machineSent: Array.isArray(local.machineSent) ? [...local.machineSent] : [],
    // f-503：超级焦点的专用会话 id 也在这个坑里 —— 它不在 schedCfg 的白名单里，而一趟 tick 里的
    // board 是「建会话之前」的快照：hostDispatch 建了会话并落盘，tick 收尾整份覆盖又把它抹掉。
    // 实测 17:34 有 super-session-created 留痕、`sched.superSessionId` 却是空 → 下一轮再建一条，
    // 「专用会话」退化成「每次新开」。跟 seen 一样以盘上为准合并（盘上更晚就用盘上的）。
    superSessionId: textOf(local.superSessionId),
    superSessionAt: Number(local.superSessionAt || 0),
    superSessionCwd: textOf(local.superSessionCwd),
    // f-629：轮换下来的旧超焦会话（superRetired）也在这个坑里 —— 同一类坑第三次了。
    // ensureSuperSession 建完会话写盘时，tick 手里还是「建会话之前」的快照，收尾整份覆盖就把它抹掉
    // （真机证据：23:11:56 有 super-session-rotated 留痕，sched.superRetired 却是 null）。
    // 与 seen / machineSent 同口径：只增不减，同 id 去重，留最近 5 条。
    superRetired: Array.isArray(local.superRetired) ? [...local.superRetired] : [],
    // f-649：blocked 到点复查的结果由 60s 定时器写，不在 tick 的快照里 —— 不进这个白名单就会被
    // tick 收尾整份覆盖（l-717 同坑第 N 次）。默认空，下面按「盘上更晚就用盘上的」合并。
    blockedAuditAt: Number(local.blockedAuditAt || 0),
    blockedAudit: local.blockedAudit && typeof local.blockedAudit === 'object' ? local.blockedAudit : null,
    // f-664：补给通道的两个节流键也在同一族坑里 —— 它们不在白名单就每 tick 被 tick 的
    // schedSnapshot 抹掉，于是「6 小时只补一条」从不生效：实测 8 分钟内为同一条 f-627
    // 连开 5 条「解封」条目（f-656/657/661/662/664）。这是同坑第 5 次。
    laneFillAt: Number(local.laneFillAt || 0),
    laneStalledAt: Number(local.laneStalledAt || 0),
    // f-667：恢复判据探针的节流/结果键（同族白名单坑 —— 不进来就被 tick 的旧快照抹掉）
    restoreProbeAt: Number(local.restoreProbeAt || 0),
    restoreProbe: local.restoreProbe && typeof local.restoreProbe === 'object' ? local.restoreProbe : null,
    // f-671：补给通道的「到点才补」时刻（同族白名单坑 —— 不进来就被 tick 旧快照抹掉）
    laneWakeAt: Number(local.laneWakeAt || 0),
    laneDeferKey: textOf(local.laneDeferKey),
    laneDeferredAt: Number(local.laneDeferredAt || 0),
    // f-687：doctor 度量（同族白名单坑第 8 次 —— doctorAt/doctorTriedAt 早就在保护名单里，
    // 唯独结果本身 quality/qualityAt/doctorErr 没有，于是「心跳在、结果永远缺」）。
    doctorErr: textOf(local.doctorErr),
    qualityAt: Number(local.qualityAt || 0),
    quality: local.quality && typeof local.quality === 'object' ? local.quality : null,
  };
  let disk = null;
  try {
    disk = JSON.parse(fs.readFileSync(boardPath(), 'utf8'));
  } catch {
    return out; // 读不到盘就按本轮的写（第一次落盘 / 文件坏了）
  }
  const sched = disk && disk.sched && typeof disk.sched === 'object' ? disk.sched : null;
  if (!sched) return out;

  // seen：代次只许前进。磁盘 seq 更大就采磁盘那条；一样大时取 at 更晚的（命中词/分数一起带走）。
  const diskSeen = sched.seen && typeof sched.seen === 'object' ? sched.seen : {};
  for (const [itemId, mark] of Object.entries(diskSeen)) {
    if (!mark || typeof mark !== 'object') continue;
    const mine = out.seen[itemId];
    const diskSeq = Number(mark.seq || 0);
    const mineSeq = Number((mine && mine.seq) || 0);
    if (!mine || diskSeq > mineSeq || (diskSeq === mineSeq && Number(mark.at || 0) > Number(mine.at || 0))) {
      out.seen[itemId] = mark;
    }
  }

  // autoDay：同一天取较大的 count；跨天不合并（别把昨天的预算带进今天，否则一天能跑两倍）。
  const diskDay = sched.autoDay && typeof sched.autoDay === 'object' ? sched.autoDay : null;
  const mineDay = out.autoDay && typeof out.autoDay === 'object' ? out.autoDay : null;
  if (diskDay && mineDay && diskDay.day === mineDay.day) {
    out.autoDay = {
      day: mineDay.day,
      count: Math.max(Number(diskDay.count || 0), Number(mineDay.count || 0)),
    };
  }

  // lastDirectionAt：单调递增，谁大用谁（防把大方向之间的 10 分钟间隔写回 0 而让几条方向撞车）。
  out.lastDirectionAt = Math.max(Number(sched.lastDirectionAt || 0), out.lastDirectionAt);

  // f-503 / f-629 / f-663：专用会话 id 与轮换记录交给 mergeSchedAppendOnly（与写界同一份实现，l-702）。
  mergeSchedAppendOnly({ sched: out }, sched);

  // f-649：blocked 到点复查（blockedAudit/blockedAuditAt）同理 —— 取「复查时间更晚」的那份。
  const diskAudit = sched.blockedAudit && typeof sched.blockedAudit === 'object' ? sched.blockedAudit : null;
  const mineAuditAt = Number((out.blockedAudit && out.blockedAudit.checkedAt) || 0);
  if (diskAudit && Number(diskAudit.checkedAt || 0) >= mineAuditAt) out.blockedAudit = diskAudit;
  out.blockedAuditAt = Math.max(Number(sched.blockedAuditAt || 0), Number(out.blockedAuditAt || 0));

  // f-664：补给通道节流键同理 —— 取「更晚的那次」，别让 tick 的旧快照把它们写回 0。
  out.laneFillAt = Math.max(Number(sched.laneFillAt || 0), Number(out.laneFillAt || 0));
  out.laneStalledAt = Math.max(Number(sched.laneStalledAt || 0), Number(out.laneStalledAt || 0));
  // f-671：laneWakeAt 取「更晚的」没有意义（它是「最早可执行时刻」），以本轮写入为准、盘上兜底。
  out.laneWakeAt = Number(out.laneWakeAt || 0) || Number(sched.laneWakeAt || 0);

  // f-667：探针记录同理 —— 取「复查时间更晚」的那份。
  const diskProbe = sched.restoreProbe && typeof sched.restoreProbe === 'object' ? sched.restoreProbe : null;
  const mineProbeAt = Number((out.restoreProbe && out.restoreProbe.at) || 0);
  if (diskProbe && Number(diskProbe.at || 0) >= mineProbeAt) out.restoreProbe = diskProbe;
  out.restoreProbeAt = Math.max(Number(sched.restoreProbeAt || 0), Number(out.restoreProbeAt || 0));

  // f-687：quality 按「qualityAt 更新者胜」，doctorErr 跟它一起走（失败时 doctorErr 非空、qualityAt 为空）。
  const diskQualityAt = Number(sched.qualityAt || 0);
  if (diskQualityAt >= Number(out.qualityAt || 0)) {
    out.qualityAt = diskQualityAt;
    if (sched.quality && typeof sched.quality === 'object') out.quality = sched.quality;
    out.doctorErr = textOf(sched.doctorErr);
  }

  // f-225：machineSent 取并集并收敛到最近一小时。并发写盘（HTTP 路由 / focus 工具 / 清扫闭包
  // 各自 loadBoard→saveBoard）会把本轮 push 的时间戳整段盖回旧值 —— 实测 21:03 派了两轮、盘上仍是空。
  const diskSent = Array.isArray(sched.machineSent) ? sched.machineSent : [];
  const cutoff = Date.now() - 60 * 60 * 1000;
  const sentSet = new Set(
    [...(Array.isArray(out.machineSent) ? out.machineSent : []), ...diskSent]
      .map((t) => Number(t || 0))
      .filter((t) => t > cutoff),
  );
  out.machineSent = [...sentSet].sort((a, b) => a - b).slice(-200);
  return out;
}

/** 一条 item 这一小时跑了几次（用 runs[itemId].at 数组算）。 */
function runsWithinHour(run, now) {
  const at = Array.isArray(run && run.at) ? run.at : [];
  return at.filter((stamp) => now - Number(stamp) < 60 * 60 * 1000);
}

/** 调度一轮：只产出 jobs，不直接发任何东西。 */
/**
 * 会话兜底：机器车道（lane=auto）的条目如果没记会话，就不可能被发出去 ——
 * 面板上会显示「没有会话归属，发不出去」，调度器也只能跳过（2026-11-06 f-140/f-141 实测）。
 * 它自己的方向一定有一条宿主会话，所以每轮 tick 先补齐：条目借方向的会话，
 * 不比人工点一次「新起会话」差，而且不需要人。
 */
/**
 * BE WATER：方向节奏不写死，按「当前有多忙」自动调。
 *
 *   · 有积压（机器条目多、队列里有活）→ 收紧到 base/2（下限 30 分钟），赶紧推。
 *   · 长时间空闲（没有积压且 3 小时没跑）→ 放松到 base*2（上限 240 分钟），别空转烧 token。
 *   · 中间态 → 回到 base。
 *
 * base 只记一次（dir.baseIntervalMin），所以「被人手动改过节奏」不会被这条逻辑吃掉：
 * 改了 intervalMin 就等于换了新基准。每次调整都记 action `direction-autotune`，可回看。
 */
const TUNE_MIN_GAP_MS = 30 * 60 * 1000;

function directionAutoTune(board, now = Date.now()) {
  const cfg = board.sched && typeof board.sched === 'object' ? board.sched : {};
  // f-485：队列积压也按「这条方向自己的 job」算。原来用全局 job 数，
  // 别的方向一排队，所有方向都被收紧到 base/2 —— d-16 自身 0 条活仍每 30 分钟被翻一次
  // （14:13/14:43/15:17/15:47 四条 autotune，openAuto 全是 0，全是 queued 触发的）。
  const jobs = Array.isArray(cfg.jobs) ? cfg.jobs : [];
  const itemById = new Map((board.items || []).map((item) => [textOf(item.id), item]));
  const queuedOf = (dirId) => jobs.filter((job) => {
    if (!job) return false;
    if (textOf(job.kind) === 'direction') return textOf(job.directionId) === dirId;
    const owner = itemById.get(textOf(job.itemId));
    return Boolean(owner) && textOf(owner.directionId) === dirId;
  }).length;
  // f-337：只数「还能被派活」的条目。blocked / pending 是不会自己往前走的
  // （等条件 / 等授权 / 主动搁置），把它们算进积压会让方向永久停在收紧档 ——
  // 实测 13 条 openAuto 里 10 条 blocked，autotune 因此从没放松过。
  // f-339：积压按**这条方向自己的**条目算。原来用全局面板上的 open/doing —— 只要别的
  // 方向有 ≥3 条在跑，所有方向都被收紧到 base/2，谁也无法进入「空闲放松」档。
  const openAutoOf = (dirId) => (board.items || []).filter(
    (item) => textOf(item.lane) === 'auto'
      && (item.status === 'open' || item.status === 'doing')
      && textOf(item.directionId) === dirId,
  ).length;
  // normalizeDirections 产出的是**副本**：必须按 id 写回 board.directions，
  // 否则改了内存里的副本、saveBoard 存的是原对象，等于什么都没调（2026-11-06 实测）。
  const dirs = normalizeDirections(board.directions);
  const byId = new Map((board.directions || []).map((entry) => [textOf(entry.id), entry]));
  let changed = 0;
  for (const dir of dirs) {
    if (!dir.enabled || dir.status !== 'active') continue;
    if (dir.schedule.type !== 'interval') continue;
    const base = Math.max(30, Math.min(240, Number(dir.baseIntervalMin || dir.schedule.intervalMin) || 60));
    dir.baseIntervalMin = base;
    // f-339：idle 看「最近一次产出」（该方向名下条目的 createdAt/updatedAt），不看「最近一次跑」。
    // 原生任务每 30–60 分钟都会唤醒一次并刷新 lastRun/nativeDeliveredAt —— 按那些字段算，
    // 一个每轮都无事可做的方向永远「不闲」，「空闲 3h+ 放松」这一档永不触发（实测 d-16）。
    // f-695：用方向自己的 producedAt + 条目的 createdAt（创建时间是不可变的），
    // 不再看 item.updatedAt —— doctor 修悬空引用会把它刷成当前，方向被当成刚干完活。
    let lastProduced = Math.max(Number(dir.producedAt || 0), Number(dir.createdAt || 0));
    for (const item of Array.isArray(board.items) ? board.items : []) {
      if (textOf(item.directionId) !== dir.id) continue;
      lastProduced = Math.max(lastProduced, Number(item.createdAt || 0));
    }
    const idleHours = lastProduced ? (now - lastProduced) / 3600000 : 0;
    const openAuto = openAutoOf(dir.id);
    const queued = queuedOf(dir.id);
    let target = base;
    if (openAuto >= 3 || queued >= 2) target = Math.max(30, Math.round(base / 2));
    else if (openAuto === 0 && queued === 0 && idleHours >= 3) target = Math.min(240, base * 2);
    const raw = byId.get(dir.id);
    if (raw) raw.baseIntervalMin = base;
    // f-194：from 必须在覆盖之前读。原来先写 dir.schedule 再读它当 from，
    // 日志里就永远是 from==to（30→30），「调了还是没调」从日志上看不出来。
    const before = Number(dir.schedule.intervalMin) || 0;
    if (target === before) continue;
    // f-339：同一条方向 30 分钟内只调一次。open/doing 在阈值 3 附近抖动时，
    // 原来每 tick 都能调：05:23:46 60→30、05:24:46 又 30→60，每次都触发一次原生任务重排。
    if (Number(dir.tunedAt || 0) && now - Number(dir.tunedAt || 0) < TUNE_MIN_GAP_MS) continue;
    dir.tunedAt = now;
    if (raw) {
      raw.schedule = { ...(raw.schedule || {}), intervalMin: target };
      raw.tunedAt = now;
      raw.updatedAt = now;
    }
    dir.schedule = { ...dir.schedule, intervalMin: target };
    changed += 1;
    logAction(board, 'machine', 'direction-autotune', {
      directionId: dir.id,
      from: before,
      to: target,
      base,
      openAuto,
      queued,
      why: target < base ? '有积压，收紧' : target > base ? '空闲 3h+，放松' : '回到基准',
    });
  }
  return changed;
}

function backfillItemSessions(board) {
  const dirs = normalizeDirections(board.directions);
  let changed = 0;
  for (const item of board.items || []) {
    if (!isOpen(item)) continue;
    if (textOf(item.sessionId)) continue;
    const dir = dirs.find((entry) => entry.id === textOf(item.directionId));
    const host = textOf(dir && dir.hostSessionId);
    if (!host) continue;
    item.sessionId = host;
    item.sessionCwd = textOf(dir && dir.workspace) || item.sessionCwd || '';
    item.updatedAt = item.updatedAt || Date.now();
    changed += 1;
    logAction(board, 'machine', 'item-session-backfilled', {
      itemId: item.id,
      directionId: item.directionId,
      sessionId: host,
    });
  }
  return changed;
}

/* ------------------------------------------------------------------ */
/* 子代理派发（fanout，2026-11-06）：用宿主原生 ctx.subagents 开子会话。   */
/*                                                                     */
/* 硬规矩（写在方案 docs/焦点台-子代理派发.md）：                         */
/*   · 只有父轮次写 board.json —— 子代理只写一份结果 JSON，              */
/*     由 collectSubagentResults() 扫回来合并，避免多写手互相覆盖；       */
/*   · 子代理禁止 push / tag / 生产库写 / 部署（和 _我.md 的 C 类一致）；   */
/*   · 单父最多 3 个、全局最多 4 个、20 分钟超时即中断。                  */
/* ------------------------------------------------------------------ */

const SUBAGENT_MAX_PER_PARENT = 3;
const SUBAGENT_MAX_ACTIVE = 4;
const SUBAGENT_TIMEOUT_MS = 20 * 60 * 1000;

function subagentDir() {
  return path.join(path.dirname(boardPath()), 'subagents');
}

function ensureSubagentDir() {
  const dir = subagentDir();
  try {
    fs.mkdirSync(path.join(dir, 'done'), { recursive: true });
  } catch {
    /* 目录建不出来就让调用方失败，别假装成功 */
  }
  return dir;
}

function subagentResultPrompt(subId, resultFile, task) {
  const file = resultFile.replace(/\\/g, '/');
  return [
    `你是焦点台的子代理 ${subId}。只做这一件事：`,
    task,
    '',
    '硬要求：',
    '1. 不要碰焦点台账（board.json）、不要 push/tag、不要写生产库、不要部署；',
    '2. 干完（或确认干不了）**必须**把结果写成一份 JSON 到下面这个路径，然后结束本轮：',
    `   ${file}`,
    '   schema：{"status":"done"|"failed","conclusion":"一句话结论","artifact":"产出路径或链接","evidence":"命令输出/文件:行/SQL 结果摘录","note":"可选补充"}',
    '3. 结论只给证据与结论，不写过程感想；`conclusion` 会被直接追加到父条目里。',
    '4. 如果 20 分钟内做不完，就在 JSON 里写 "status":"failed" 并说明卡在哪，不要留空文件。',
  ].join('\n');
}

/** 当前能不能派子代理：服务在不在、有没有 provider。 */
function subagentAvailability() {
  if (!pluginCtx || typeof pluginCtx.get !== 'function') return { ok: false, reason: 'no-ctx' };
  const service = pluginCtx.get('subagents');
  if (!service || typeof service.startActivation !== 'function') return { ok: false, reason: 'no-service' };
  let providers = [];
  try {
    providers = typeof service.list === 'function' ? service.list() : [];
  } catch {
    providers = [];
  }
  if (!providers.length) return { ok: false, reason: 'no-provider', service };
  return { ok: true, service, provider: providers[0], providers };
}

function agentForSession(sessionId) {
  if (!pluginCtx || typeof pluginCtx.get !== 'function') return null;
  const agents = pluginCtx.get('agents');
  if (!agents || typeof agents.get !== 'function') return null;
  try {
    return agents.get(textOf(sessionId)) || null;
  } catch {
    return null;
  }
}

function activeSubagentCount(board) {
  const all = (board.sched && board.sched.subagents) || {};
  return Object.values(all).filter((entry) => entry && entry.status === 'running').length;
}

/**
 * 同文件冲突扫描（纯函数，可单测）：几路一起改同一个文件，写盘必然互相覆盖
 * （后写者赢，且没人知道丢了什么）。约定：任务可声明 `files: ['a.js', …]`；
 * 两路声明里出现同一文件就算冲突，整批拒绝，不做「先派了再说」。
 * 没声明 files 的改码类任务（implement/fix/edit/code）不算冲突，但记进 undeclared 提示补声明。
 */
function scanFanoutConflicts(tasks) {
  const fileOwners = new Map();
  const conflicts = [];
  const undeclared = [];
  for (const task of (Array.isArray(tasks) ? tasks : []).slice(0, SUBAGENT_MAX_PER_PARENT)) {
    if (!task) continue;
    const label = textOf(task.task).slice(0, 80);
    const files = (Array.isArray(task.files) ? task.files : []).map((entry) => textOf(entry)).filter(Boolean);
    if (!files.length && /^(implement|fix|edit|code)$/i.test(textOf(task.kind))) undeclared.push(label);
    for (const file of new Set(files)) {
      const owner = fileOwners.get(file);
      if (owner) conflicts.push({ file, tasks: [owner, label] });
      else fileOwners.set(file, label);
    }
  }
  return { conflicts, undeclared };
}
/**
 * 把条目上写好的 fanout 列表派出去。auto 分支与 `/sched {"fanoutAuto":true}` 都走这里，
 * 保证「自测跑的」就是「生产跑的」同一段代码。
 */
async function dispatchItemFanout(board, item) {
  const tasks = (Array.isArray(item && item.fanout) ? item.fanout : []).filter((entry) => entry && textOf(entry.task));
  if (!tasks.length) return { okCount: 0, dispatched: [], reason: 'no-fanout' };

  const { conflicts, undeclared } = scanFanoutConflicts(tasks);
  if (conflicts.length) {
    logAction(loadBoard(), 'machine', 'subagent-file-conflict', { parentItemId: item.id, conflicts });
    return { okCount: 0, dispatched: [], reason: 'file-conflict', conflicts, undeclared };
  }
  const fanoutDir = normalizeDirections(board.directions).find((d) => d.id === textOf(item.directionId));
  const parentSessionId = textOf(item.sessionId) || textOf(fanoutDir && fanoutDir.hostSessionId);
  const dispatched = [];
  for (const task of tasks.slice(0, SUBAGENT_MAX_PER_PARENT)) {
    const result = await dispatchSubagent({
      parentSessionId,
      item,
      kind: textOf(task.kind) || 'probe',
      task: textOf(task.task),
      cwd: textOf(item.cwd),
    });
    dispatched.push(result);
  }
  const okCount = dispatched.filter((entry) => entry && entry.ok).length;
  if (okCount) {
    item.fanout = [];
    item.updatedAt = Date.now();
    saveBoard(board);
  }
  return { okCount, dispatched, parentSessionId, conflicts: [], undeclared };
}

/** 载体 Agent 缓存：一个父会话一个，活到宿主退出。 */
const carrierAgents = new Map();

/**
 * 给一个「不在内存里」的父会话造一个载体 Agent：只提供父身份，不跑自己的轮次。
 * 为什么需要：ctx.subagents.startActivation 要求 request.parent 是 live Agent，
 * 而方向会话平时是空闲的（2026-11-06 实测：直接传方向 sessionId 得到 parent-agent-not-live）。
 */
async function ensureCarrierAgent(parentSessionId, cwd) {
  const key = textOf(parentSessionId) || 'root';
  if (carrierAgents.has(key)) return carrierAgents.get(key);
  const agents = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('agents') : null;
  const controller = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('sessionController') : null;
  if (!agents || typeof agents.create !== 'function') return null;
  const workDir = textOf(cwd) || configText('arrayRoot') || process.cwd();
  let sessionId = '';
  try {
    sessionId = await mintSessionId();
  } catch {
    return null;
  }
  try {
    const handle = await agents.create({
      sessionId,
      meta: { cwd: workDir, origin: 'subagent' },
    });
    const agent = handle && handle.agent ? handle.agent : null;
    if (agent) {
      carrierAgents.set(key, agent);
      markMachineSession(textOf(agent.id), { origin: 'carrier' });
      logAction(loadBoard(), 'machine', 'subagent-carrier-created', {
        parentSessionId: key,
        carrierSessionId: textOf(agent.id),
      });
    }
    return agent;
  } catch (error) {
    logAction(loadBoard(), 'machine', 'subagent-carrier-failed', {
      parentSessionId: key,
      error: String((error && (error.message || error.code)) || error).slice(0, 160),
    });
    return null;
  }
}

/** 新会话 id：优先用宿主 controller 的生成器，退化为 uuid。 */
async function mintSessionId() {
  const controller = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('sessionController') : null;
  if (controller && typeof controller.create === 'function') {
    // 借一个临时会话拿 id 太重；直接按宿主 id 形状生成即可（宿主只校验形状）。
  }
  const { randomUUID } = require('node:crypto');
  return `session-${randomUUID()}`;
}

/**
 * 派一个子代理。parentSessionId 必须能拿到活的 Agent（没有就建载体）。
 * 返回 { ok, subId, childSessionId, fallback? }。
 */
async function dispatchSubagent({ parentSessionId, item, kind = 'probe', task = '', cwd = '' }) {
  const board = loadBoard();
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const subs = sched.subagents && typeof sched.subagents === 'object' ? sched.subagents : {};
  const parentId = textOf(item && item.id);
  // 子代理要挂在一个**活的** Agent 下面。方向会话平时是空闲的（不在内存里），
  // 所以这里给每个父会话惰性建一个「载体 Agent」：它只作为父身份存在，不跑轮次。
  // 好处是子代理获得真实父子关系（可 listChildren / interrupt / 超时回收），
  // 而父会话（d-X / f-N 的对话）本身不需要被唤醒。
  const parent = agentForSession(parentSessionId) || (await ensureCarrierAgent(parentSessionId, textOf(cwd) || textOf(item && item.cwd)));
  if (!parent) return { ok: false, reason: 'parent-agent-not-live' };
  const mine = Object.values(subs).filter((entry) => entry.parentItemId === parentId && entry.status === 'running');
  if (mine.length >= SUBAGENT_MAX_PER_PARENT) return { ok: false, reason: 'parent-quota' };
  if (activeSubagentCount(board) >= SUBAGENT_MAX_ACTIVE) return { ok: false, reason: 'global-quota' };

  const avail = subagentAvailability();
  if (!avail.ok) return { ok: false, reason: avail.reason };

  const seq = Object.keys(subs).filter((id) => id.startsWith(`s-${parentId}-`)).length + 1;
  const subId = `s-${parentId}-${seq}`;
  ensureSubagentDir();
  const resultFile = path.join(subagentDir(), `${subId}.json`);
  const workDir = textOf(cwd) || textOf(item && item.cwd) || configText('arrayRoot') || process.cwd();
  const label = `🤖 子 · ${subId} ${kind}`.slice(0, 80);

  let activation;
  try {
    // 注意：AbortSignal 要放**顶层 spec.signal**（resolveDirectory 读它），
    // 只放 request.signal 会报 "Cannot read properties of undefined (reading 'throwIfAborted')"
    // —— 2026-11-06 实测踩到。
    const signal = AbortSignal.timeout(SUBAGENT_TIMEOUT_MS);
    activation = await avail.service.startActivation({
      provider: avail.provider,
      label,
      signal,
      request: {
        cwd: workDir,
        prompt: [{ type: 'text', text: subagentResultPrompt(subId, resultFile, task) }],
        parent,
        signal,
        label,
      },
      delivery: 'parent',
    });
  } catch (error) {
    const message = String((error && (error.message || error.code)) || error).slice(0, 400);
    // 失败原因写文件（action 的 detail 在这个宿主版本里不落盘，靠日志查不到，2026-11-06 实测）。
    try {
      ensureSubagentDir();
      fs.writeFileSync(path.join(subagentDir(), 'last-error.txt'), `${new Date().toISOString()} ${subId}\n${message}\n${(error && error.stack) || ''}`, 'utf8');
    } catch {
      /* 写不了就算了 */
    }
    logAction(loadBoard(), 'machine', 'subagent-start-failed', { subId, parentItemId: parentId, error: message });
    return { ok: false, reason: 'start-failed', error: message };
  }

  const childSessionId = textOf(activation && activation.childId);
  markMachineSession(childSessionId, { origin: 'subagent', directionId: textOf(item && item.directionId) });
  const fresh = loadBoard();
  const fsched = fresh.sched && typeof fresh.sched === 'object' ? fresh.sched : {};
  const fsubs = fsched.subagents && typeof fsched.subagents === 'object' ? fsched.subagents : {};
  fsubs[subId] = {
    id: subId,
    parentItemId: parentId,
    parentSessionId: textOf(parentSessionId),
    childSessionId,
    kind,
    task: textOf(task).slice(0, 300),
    cwd: workDir,
    status: 'running',
    startedAt: Date.now(),
    finishedAt: 0,
    resultFile,
    conclusion: '',
    artifact: '',
    evidence: '',
  };
  fresh.sched = { ...fsched, subagents: fsubs };
  saveBoard(fresh);
  logAction(loadBoard(), 'machine', 'subagent-dispatched', {
    subId,
    parentItemId: parentId,
    childSessionId,
    kind,
  });
  return { ok: true, subId, childSessionId };
}

/**
 * 把子代理的结果文件扫回账本。只有这里写 items/结论 —— 子代理从不直接写。
 * 顺带处理超时：running 超过 20 分钟且没回填 → 中断并标 timeout。
 */
async function collectSubagentResults(now = Date.now()) {
  const dir = subagentDir();
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    files = [];
  }
  const board = loadBoard();
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const subs = sched.subagents && typeof sched.subagents === 'object' ? { ...sched.subagents } : {};
  if (!Object.keys(subs).length && !files.length) return 0;
  let changed = 0;

  for (const name of files) {
    const subId = name.replace(/\.json$/, '');
    const meta = subs[subId];
    // 认不出的文件（可能是别的会话写的垃圾）：留在原地，别静默删。
    if (!meta) continue;
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (Number(meta.collectedAt || 0)) continue; // 另一个收集器已经并过了
    const status = textOf(payload.status) === 'failed' ? 'failed' : 'done';
    meta.status = status;
    meta.collectedAt = now;
    meta.finishedAt = now;
    meta.conclusion = textOf(payload.conclusion).slice(0, 600);
    meta.artifact = textOf(payload.artifact).slice(0, 400);
    meta.evidence = textOf(payload.evidence).slice(0, 800);
    const item = board.items.find((entry) => entry.id === meta.parentItemId);
    if (item) {
      const stamp = new Date(now).toLocaleString('zh-CN');
      item.note = [
        textOf(item.note),
        `【子代理 ${subId} · ${status} · ${stamp}】${meta.conclusion || '（无结论）'}${
          meta.evidence ? `\n证据：${meta.evidence}` : ''
        }`,
      ]
        .filter(Boolean)
        .join('\n');
      item.updatedAt = now;
      if (status === 'done' && meta.conclusion && !textOf(item.conclusion)) item.conclusion = meta.conclusion;
    }
    try {
      fs.renameSync(path.join(dir, name), path.join(dir, 'done', name));
    } catch {
      /* 归档失败不影响合并结果 */
    }
    changed += 1;
    logAction(board, 'machine', 'subagent-collected', { subId, parentItemId: meta.parentItemId, status });
  }

  // 超时回收：只有 running 且超时才算；回填了的上面已经改过状态了。
  for (const [subId, meta] of Object.entries(subs)) {
    if (!meta || meta.status !== 'running') continue;
    if (now - Number(meta.startedAt || 0) < SUBAGENT_TIMEOUT_MS) continue;
    const service = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('subagents') : null;
    if (service && typeof service.interrupt === 'function' && meta.childSessionId) {
      try {
        service.interrupt(meta.childSessionId, { kind: 'user', parentSessionId: textOf(meta.parentSessionId) });
      } catch {
        /* 中断不到就只记账 */
      }
    }
    meta.status = 'timeout';
    meta.finishedAt = now;
    const item = board.items.find((entry) => entry.id === meta.parentItemId);
    if (item) {
      item.note = [textOf(item.note), `【子代理 ${subId} · timeout】超过 20 分钟未回填，已中断。`]
        .filter(Boolean)
        .join('\n');
      item.updatedAt = now;
    }
    changed += 1;
    logAction(board, 'machine', 'subagent-timeout', { subId, parentItemId: meta.parentItemId });
  }

  if (changed) {
    board.sched = { ...sched, subagents: subs };
    saveBoard(board);
  }
  return changed;
}

/**
 * 大方向的活跃窗口（望月 2026-11-06）：「0 点开始」，且只在官方「空闲时段」里跑。
 *
 * 官方价目表（api-docs.deepseek.com 模型&价格）：北京时间 **周一至周五（非法定节假日）
 * 9:00–12:00、14:00–18:00 是高峰时段**，其余时段（夜间、午休、周末、节假日）都是空闲时段，
 * 单价是高峰的一半。所以默认窗口取 00:00–09:00 —— 望月点名的 0 点起点，正好落在最便宜的一段，
 * 白天 9 点以后整段不派方向活，把贵的时段留给人的对话。
 *
 * 要改窗口就写 board.sched.directionWindow = { startHour: 0, endHour: 9 }（小时，本地北京时）。
 */
function directionWindowOf(cfg) {
  const raw = (cfg && cfg.directionWindow) || {};
  // f-240（望月 2026-11-06）：默认全天开，不再把 9–24 点整段挡掉。
  // 保守的代价是「机器等人起床」，而真正该做的省法是按价调节奏（见 peakHourCap），不是停手。
  const startHour = Number.isInteger(raw.startHour) ? raw.startHour : 0;
  const endHour = Number.isInteger(raw.endHour) ? raw.endHour : 24;
  return { startHour, endHour };
}

/** 现在是不是大方向窗口内（按北京时间算，不依赖机器时区）。 */
function inDirectionWindow(now, cfg) {
  const { startHour, endHour } = directionWindowOf(cfg);
  const hour = new Date(now + 8 * 60 * 60 * 1000).getUTCHours();
  return startHour <= endHour ? hour >= startHour && hour < endHour : hour >= startHour || hour < endHour;
}

/**
 * 部署窗口（望月 2026-11-06 二次定调：**不要保守，全时段都可以部署**）。
 *
 * 第一版按时钟把部署挡到 18–24 点，望月否了 —— 他要的是大胆 + 智能，不是「几点不能动」。
 * 所以默认窗口改成**全天**；真正的约束换成两道按状态的闸（写在下面对派发循环里）：
 *   ① 部署串行：同一条队列里只允许一个部署类 job 在途（并发部署会互相覆盖）；
 *   ② 部署冷却：同一服务 20 分钟内不重复重启（防止连环重启把线上搅乱）。
 * 时钟窗口保留成配置口子（`board.sched.deployWindow`），真需要收紧时填小时区间即可。
 */
/**
 * 机器车道的静默窗口（f-251 / f-247）：望月下班要能关电脑，夜里就不该有机器活被派出来。
 * 默认 0–24（全天）＝现状不变；他设 `board.sched.machineWindow = { startHour: 9, endHour: 19 }`
 * 就只在工作时段派机机活。窗口判定与方向窗口同一套小时逻辑（北京时间，不依赖机器时区）。
 */
function machineWindowOf(cfg) {
  const raw = (cfg && cfg.machineWindow) || {};
  const startHour = Number.isInteger(raw.startHour) ? raw.startHour : 0;
  const endHour = Number.isInteger(raw.endHour) ? raw.endHour : 24;
  return { startHour, endHour };
}

function inMachineWindow(now, cfg) {
  const { startHour, endHour } = machineWindowOf(cfg);
  const hour = new Date(now + 8 * 60 * 60 * 1000).getUTCHours();
  return startHour <= endHour ? hour >= startHour && hour < endHour : hour >= startHour || hour < endHour;
}

function deployWindowOf(cfg) {
  const raw = (cfg && cfg.deployWindow) || {};
  const startHour = Number.isInteger(raw.startHour) ? raw.startHour : 0;
  const endHour = Number.isInteger(raw.endHour) ? raw.endHour : 24;
  return { startHour, endHour };
}

function inDeployWindow(now, cfg) {
  const { startHour, endHour } = deployWindowOf(cfg);
  const hour = new Date(now + 8 * 60 * 60 * 1000).getUTCHours();
  return startHour <= endHour ? hour >= startHour && hour < endHour : hour >= startHour || hour < endHour;
}

/**
 * 这条活是不是「部署类」。只看账本上的文字（标题 / 下一步 / 结论），不猜会话里的内容：
 * 误判的代价是「晚几小时部署」，漏判的代价是「夜里重启打断批次」，宁严勿宽。
 */
const DEPLOY_HINT_RE =
  /部署|上线|发布上线|重启(后端|前端|服务)|deploy|re-?deploy|apply.*migrat|migration.*apply|pm2 restart|systemctl restart/i;

function looksLikeDeploy(item) {
  const hay = [item && item.title, item && item.next, item && item.conclusion]
    .map((value) => textOf(value))
    .filter(Boolean)
    .join(' ');
  return DEPLOY_HINT_RE.test(hay);
}

/**
 * f-407：sched 快照必须「保底不丢」。
 *
 * 原来 saveSched 用白名单重建 `board.sched = { ...cfg, seen, scan, runs, ... }`，
 * 任何不在这张名单里的键（waste 轮次台账 / doctorAt 节流 / machineQuietAt）都会被下一次
 * tick 抹掉 —— 写了等于没写，而且完全静默：不报错、日志还说写了。后果是
 * 「有效轮次率」恒为 null、doctor 的 6 小时节流退化成每 tick 一次（f-407）。
 *
 * 口径：live（磁盘上那一份，含未知键）打底 → cfg（归一后的已知配置）覆盖 → over（本轮现算的字段）最后覆盖。
 * 以后新加 sched 字段不用再回来改这张表。
 */
function schedSnapshot(live, cfg, over) {
  return {
    ...(live && typeof live === 'object' ? live : {}),
    ...(cfg && typeof cfg === 'object' ? cfg : {}),
    ...(over && typeof over === 'object' ? over : {}),
  };
}

/**
 * f-409：机机队列的排序依据 —— 「不做的代价」，不是先来先到。
 *
 * d-19 判据④：超级焦点 > 被 blocks 引用的条目 > 正在推进的 > 其它；同一档里**停滞越久越优先**。
 * 以前只有 `superFirst`：超焦第一，其余按 `autoSentAt` 升序（纯轮转），
 * 于是「停了 6 小时的条目」要排在「2 分钟前刚派过的条目」后面 —— 与判据相反。
 *
 * 返回 { rank, why, stallMs }：rank 越小越先；why 会跟着 job 落进账本，sched-report 直接打印，
 * 让「为什么这么排」可核对（以前报告里一行都没有）。
 */
function machinePriority(item, ctx = {}) {
  const id = textOf(item && item.id);
  const superFocusId = textOf(ctx.superFocusId);
  const stillNeeded = ctx.stillNeeded instanceof Set ? ctx.stillNeeded : new Set();
  const runs = ctx.runs && typeof ctx.runs === 'object' ? ctx.runs : {};
  const now = Number(ctx.now || Date.now());
  const run = runs[id] || {};
  const updatedAt = Number((item && item.updatedAt) || 0);
  const createdAt = Number((item && item.createdAt) || 0);
  // 停滞 = 账本最后一次被改写（= 上一轮有产出）到现在；从没改写过就退回 createdAt。
  const lastProgressAt = Math.max(updatedAt, createdAt);
  const stallMs = Math.max(0, now - lastProgressAt);
  if (superFocusId && id === superFocusId) return { rank: 0, why: '超级焦点（零等待）', stallMs };
  if (stillNeeded.has(id)) return { rank: 1, why: '被 blocks 引用（下游在等）', stallMs };
  const autoUpdatedAt = Number(run.autoUpdatedAt || 0);
  if (Number(run.autoSentAt || 0) && autoUpdatedAt && updatedAt > autoUpdatedAt) {
    return { rank: 2, why: '上一轮有产出，趁热推进', stallMs };
  }
  return { rank: 3, why: '其它（停滞越久越先）', stallMs };
}

/** 排序比较器：rank 升序 → 停滞时长降序 → id 升序（保证同输入同顺序，报告可复现）。 */
function compareMachinePriority(a, b) {
  const pa = (a && a.priority) || { rank: 9, stallMs: 0 };
  const pb = (b && b.priority) || { rank: 9, stallMs: 0 };
  if (pa.rank !== pb.rank) return pa.rank - pb.rank;
  if (pa.stallMs !== pb.stallMs) return pb.stallMs - pa.stallMs;
  return textOf(a && a.item && a.item.id).localeCompare(textOf(b && b.item && b.item.id));
}

/**
 * f-483：这条活会改哪些文件/服务 —— 拿它做「同目标串行」，避免两个 agent 同时改一处。
 *
 * 今天（2026-11-07）实测代价：`plugins/dsh-focus-board/index.js` 在 55 分钟内被 10 次提交改动，
 * 造成 3 次实际事故（改动被别人的 `git add -A` 带走 / 测试因他人改动变红 / 每次要重载时文件又被改了）。
 *
 * 口径：只认**带扩展名的文件路径**（`x.js`、`src/App.vue`…），归一到「仓:文件名」；
 * 抓不到就返回空数组 = 不加锁（宁可不锁，也别把不相关的活串行掉）。
 */
const TARGET_FILE_RE = /(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:js|mjs|cjs|ts|vue|css|scss|sql|py|md|json|yaml|yml)/g;
const TARGET_REPO_HINTS = [
  'superportal',
  'supercompute',
  'superingest',
  'supergate',
  'superkite',
  'superfocus',
  'superassets',
  'supertune',
  'dsh-focus-board',
];

function targetKeysOf(item) {
  const hay = [textOf(item && item.title), textOf(item && item.next), textOf(item && item.conclusion)]
    .filter(Boolean)
    .join(' ');
  if (!hay) return [];
  const lower = hay.toLowerCase();
  const repo = TARGET_REPO_HINTS.find((name) => lower.includes(name)) || '';
  const keys = new Set();
  for (const match of hay.matchAll(TARGET_FILE_RE)) {
    const base = textOf(match[0]).split('/').pop().toLowerCase();
    if (!base) continue;
    keys.add(repo ? `${repo}:${base}` : base);
  }
  return [...keys];
}

/** 本条目要的文件里，有没有已经被别的条目占住的（返回命中的那个键，没有就是空串）。 */
function firstClashingTarget(item, busyTargets) {
  const id = textOf(item && item.id);
  const keys = targetKeysOf(item);
  const clash = keys.find((key) => busyTargets.has(key) && busyTargets.get(key) !== id);
  return { keys, clash: clash || '' };
}

// f-624：进程内节流状态。板上 `sched.autoReloadAt` 会被并发写者整份覆盖（真机 70 秒触发 3 次），
// 所以真正的闸在这里；进程重启（= 重载成功）后自然归零，正好等价于「新代码已载入，可以再判一次」。
let AUTO_RELOAD_ATTEMPT_AT = 0;
let AUTO_RELOAD_ATTEMPTS = 0;

/**
 * f-701：自动重载「跳过」的归因留痕。
 *
 * 现场（2026-11-08 06:40）：载入比磁盘旧 55 分钟、05:07 之后 92 分钟没有一条 `reload-auto`，
 * 而 tick 明明在跑（lastTick 每 10 秒一跳）。**六道闸按账面都该放行** —— 说明有一处判断在真机上
 * 恒为真，但它一个字段都不留，只能靠猜。这条函数就是给每个 early-return 挂一个 reason + 关键数值。
 *
 * 节流：同一个 reason 10 分钟最多写一条（tick 10 秒一次，不节流会把 8000 条动作环吃光）。
 * 写入 `sched.reloadSkipLog[reason]` 与最近一次的 `reloadSkipAt/reloadSkipReason/reloadSkipDetail`，
 * 报告据此打印「上次跳过：reason（数值）」。
 */
const RELOAD_SKIP_LOG_MS = 10 * 60 * 1000;
function reloadSkip(board, now, reason, detail = {}) {
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const log = sched.reloadSkipLog && typeof sched.reloadSkipLog === 'object' ? sched.reloadSkipLog : {};
  if (now - Number(log[reason] || 0) < RELOAD_SKIP_LOG_MS) return;
  board.sched = {
    ...sched,
    reloadSkipLog: { ...log, [reason]: now },
    reloadSkipAt: now,
    reloadSkipReason: reason,
    reloadSkipDetail: detail,
  };
  logAction(board, 'scheduler', 'reload-skip', { reason, ...detail });
  saveBoard(board);
}

/**
 * f-701 **真正的根因**：`import.meta.url` 指的是**被载入的那份**，而宿主是从 profile 的
 * `node_modules/dsh-focus-board/index.js`（reload-plugin 每次 sync 出来的**副本**，不是符号链接）
 * 载入的。于是 `diskMtime - loadedMtime` 永远是 0 —— 这道闸在真机上一直「拿自己跟自己比」。
 *
 * 证据（2026-11-08 06:44）：
 *   · 06:44:01 `reload-skip{reason:'not-stale', staleMin:0}`，而同一时刻报告算出的「载入比磁盘旧 96 分钟」
 *     用的是仓库里的 index.js；
 *   · profile 副本 `node_modules/dsh-focus-board/index.js` mtime=06:42:03、size=803680，
 *     仓库 `plugins/dsh-focus-board/index.js` mtime=06:44:38、size=804252 —— 两份不同字节，却只比副本自己；
 *   · 同目录里躺着一排 `index.js.bak-sync-*`，正是「副本被反复同步」的痕迹。
 *
 * 所以「磁盘」必须指向**源**（仓库那份）：从 profile 的 `package.json` 里找 `link:` 依赖解析出来。
 * 解析不到才回落到自己（并在 detail 里标 `source:'self'`，下次有人看到就知道闸仍然是自指的）。
 */
function resolveReloadSourceIndex() {
  const selfFile = fileURLToPath(import.meta.url);
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const profiles = path.join(home, 'profiles');
  const cands = [];
  try {
    for (const name of fs.readdirSync(profiles)) {
      const pkgFile = path.join(profiles, name, 'package.json');
      let pkg = null;
      try {
        pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      } catch {
        continue;
      }
      const deps = (pkg && pkg.dependencies) || {};
      for (const [dep, spec] of Object.entries(deps)) {
        if (!/dsh-focus-board/.test(dep)) continue;
        const raw = String(spec || '');
        if (!raw.startsWith('link:')) continue;
        const rel = raw.slice(5);
        const target = path.isAbsolute(rel) ? rel : path.resolve(path.dirname(pkgFile), rel);
        cands.push(path.join(target, 'index.js'));
      }
    }
  } catch {
    /* 没有 profiles 目录就走回落 */
  }
  for (const p of cands) {
    try {
      if (fs.statSync(p).isFile()) return { file: p, source: 'link-dep' };
    } catch {
      /* 试下一个 */
    }
  }
  return { file: selfFile, source: 'self' };
}

/**
 * f-610 / f-624：磁盘上的 index.js 比「载入的这一份」新出一定时间 → 自动重载一次。
 *
 * 为什么必须有它：提交代码和「它真的在跑」之间原来没有任何闸门。`reload-plugin.mjs --apply`
 * 早在 `603a627` 就修成「先同步 profile 再触发」，但**要有人记得跑**；并行会话各自提交完就走，
 * 于是「磁盘一天新十几次、载入停在几小时前」成了常态。实测 22:30：载入 21:50 / 磁盘 22:25，
 * 7 处调度修复（实质进展判定、外部等待过滤、卡住计数、在途不重派、超焦闸门）一条都没在跑，
 * 空转按旧逻辑继续烧 —— 修好的东西不生效，等于没修。
 *
 * 边界（都是「可核对、可回滚、可追责」那条线）：
 *  - 只跑本仓的 `scripts/reload-plugin.mjs --apply`（本地插件重载，不碰任何生产服务）；
 *  - 节流：每小时最多 1 次；磁盘只新不到 5 分钟不动手（那通常是正在写的中间态）；
 *  - 连续失败 2 次就停手并留痕，不再重试（可能正被并行编辑卡住，硬撞只会更乱）。
 */
function autoReloadIfStale(board, now = Date.now()) {
  const MIN_STALE_MS = 5 * 60 * 1000;
  // f-624：节流窗口 60 → 15 分钟（有了 boot 校验就不必那么保守，陈旧窗口别拖一小时）。
  const MIN_INTERVAL_MS = 15 * 60 * 1000;
  const MAX_FAILS = 2;
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  if (sched.autoReloadOff) return reloadSkip(board, now, 'off', { note: 'spawn 抛错后置的永久闩锁' });
  if (Number(sched.autoReloadFails || 0) >= MAX_FAILS) {
    return reloadSkip(board, now, 'fails', { fails: Number(sched.autoReloadFails || 0), maxFails: MAX_FAILS });
  }
  // f-624：**进程内**节流兜底。真机 70 秒里触发 3 次的原因不是公式错，而是 `sched.autoReloadAt`
  // 被并发写者整份覆盖抹掉了（board 3.7MB、秒级整份重写，谁最后写谁赢）—— 白名单那个坑的
  // 文件级版本。板上那个键只能当「跨进程提示」，真正拦住抖动的是这里的模块级变量。
  if (now - AUTO_RELOAD_ATTEMPT_AT < MIN_INTERVAL_MS) {
    return reloadSkip(board, now, 'throttle-inproc', {
      waitedMin: Math.round((now - AUTO_RELOAD_ATTEMPT_AT) / 60000), intervalMin: Math.round(MIN_INTERVAL_MS / 60000),
    });
  }
  // f-644：这里原来还有一条 `if (AUTO_RELOAD_ATTEMPTS >= MAX_FAILS) return;` —— 它把「同一陈旧
  // 状态重试 2 次」写成了「这个进程永久不再重载」：长命进程用满 2 次就自锁，实测磁盘陈旧 27 分钟、
  // 过了 15 分钟窗口 68 分钟毫无动作。删掉它：真正的闸已经是下面 f-632 的「同 pair 30 分钟 +
  // 每小时 3 次熔断（每小时自解）」，那套会自恢复；永久关闸只留给「spawn 抛错」的 autoReloadOff。
  if (now - Number(sched.autoReloadAt || 0) < MIN_INTERVAL_MS) {
    return reloadSkip(board, now, 'throttle-board', {
      waitedMin: Math.round((now - Number(sched.autoReloadAt || 0)) / 60000), intervalMin: Math.round(MIN_INTERVAL_MS / 60000),
    });
  }
  // f-632：同一 (磁盘版本@载入版本) 组合 30 分钟内只试一次；一小时最多 3 次，超了就熔断。
  // 理由：重载失败时 pair 不变，重试同一个 pair 只会反复抖动（实测 23:08–23:12 连发 4 次同 pair）。
  const PAIR_INTERVAL_MS = 30 * 60 * 1000;
  const HOUR_MS = 60 * 60 * 1000;
  const reloadPair = `${Math.round(Number(sched.autoReloadPairDisk || 0))}@${Math.round(Number(sched.autoReloadPairLoaded || 0))}`;

  let diskMtime = 0;
  // f-701：比的是**源**（仓库那份），不是被载入的副本 —— 否则就是拿自己跟自己比，永远 not-stale。
  const src = resolveReloadSourceIndex();
  try {
    diskMtime = Math.round(fs.statSync(src.file).mtimeMs);
  } catch (err) {
    // stat 失败（宿主从已被替换/删除的路径载入时就是这条）—— 原来是静默 return，无从得知。
    return reloadSkip(board, now, 'stat-failed', {
      source: src.source,
      file: src.file.slice(-60),
      error: String((err && err.message) || err).slice(0, 120),
    });
  }
  if (!diskMtime) return reloadSkip(board, now, 'no-disk-mtime', { source: src.source });
  // 「载入的这一份」= 最近一条 plugin-boot 记下的 codeMtime；没有留痕就不猜。
  let loadedMtime = 0;
  const actions = Array.isArray(board.actions) ? board.actions : [];
  for (let i = actions.length - 1; i >= 0; i -= 1) {
    const row = actions[i];
    if (row && row.type === 'plugin-boot' && Number(row.codeMtime || 0) > 0) {
      loadedMtime = Number(row.codeMtime);
      break;
    }
  }
  if (!loadedMtime) {
    // f-701：动作环里找不到带 codeMtime 的 plugin-boot（被环挤掉 / 宿主没记）—— 这条会永久卡住重载。
    return reloadSkip(board, now, 'no-loaded-mtime', { actions: Array.isArray(board.actions) ? board.actions.length : 0 });
  }
  if (diskMtime - loadedMtime < MIN_STALE_MS) {
    return reloadSkip(board, now, 'not-stale', {
      staleMin: Math.round((diskMtime - loadedMtime) / 60000),
      minStaleMin: Math.round(MIN_STALE_MS / 60000),
      source: src.source,
    });
  }
  // 同 pair 保护：磁盘与载入都没变过 → 30 分钟内不重复试（否则重载失败就变成抖动）。
  const thisPair = `${Math.round(diskMtime)}@${Math.round(loadedMtime)}`;
  if (thisPair === reloadPair && now - Number(sched.autoReloadAt || 0) < PAIR_INTERVAL_MS) {
    return reloadSkip(board, now, 'same-pair', { pair: thisPair, waitedMin: Math.round((now - Number(sched.autoReloadAt || 0)) / 60000) });
  }
  // 小时熔断（f-632 引入，f-716 改写）：原来的「窗口内试满 3 次就停手」在并行会话密集提交时
  // 会误伤 —— 磁盘每变一次本来就是一次合法重载；09:39 实测 3 次用尽后磁盘旧 8 分钟没人管，
  // 报告还喊「请手工跑」，等于把机器能自干的活推给人（违反机不找人）。
  // 现在分两层：
  //  ① **同一 (磁盘, 载入) 组合**每小时最多 2 次（防同版本抖动：重载失败时 pair 不变）；
  //  ② **不同磁盘版本不共用配额** —— 并行会话每次提交都是新版本，各自都应该能重载一次。
  //  ③ 陈旧 > 20 分钟时，即使配额用尽也 override 一次（陈旧比抖动更贵），留痕 reload-override。
  const HOUR_CAP_PER_PAIR = 2;
  const OVERRIDE_STALE_MS = 20 * 60 * 1000;
  const staleMin = Math.round((diskMtime - loadedMtime) / 60000);
  // f-716：用「显式 pair 键 + 本组合试了几次」来计配额，不依赖别处的 reloadPair 推导。
  const pairKey = `${Math.round(diskMtime)}@${Math.round(loadedMtime)}`;
  const prevPairKey = textOf(sched.autoReloadPairKey);
  const pairCount = prevPairKey === pairKey ? Number(sched.autoReloadPairTries || 0) : 0;
  const overOverride = diskMtime - loadedMtime > OVERRIDE_STALE_MS;
  if (pairCount >= HOUR_CAP_PER_PAIR) {
    if (!overOverride) {
      if (Number(sched.autoReloadBlockedAt || 0) < now - HOUR_MS) {
        sched.autoReloadBlockedAt = now;
        board.sched = { ...(board.sched && typeof board.sched === 'object' ? board.sched : {}), autoReloadBlockedAt: now };
        logAction(board, 'scheduler', 'reload-blocked', {
          attemptsForPair: pairCount,
          pair: thisPair,
          staleMin,
          note: '同一磁盘版本已试满，等下一次代码变更会自动重试（不需要人）',
        });
        saveBoard(board);
      }
      return reloadSkip(board, now, 'pair-cap', { attemptsForPair: pairCount, staleMin, pairKey });
    }
    logAction(board, 'scheduler', 'reload-override', { pair: thisPair, staleMin, attemptsForPair: pairCount });
  }
  const hourBase = now - Number(sched.autoReloadHourAt || 0) > HOUR_MS ? 0 : Number(sched.autoReloadCount || 0);

  // 到这一步才动手：先落盘「要重载了」，再 spawn（失败也能看出是它触发的）。
  AUTO_RELOAD_ATTEMPT_AT = now;
  AUTO_RELOAD_ATTEMPTS += 1;
  sched.autoReloadAt = now;
  sched.autoReloadPairDisk = Math.round(diskMtime);
  sched.autoReloadPairLoaded = Math.round(loadedMtime);
  sched.autoReloadHourAt = now - Number(sched.autoReloadHourAt || 0) > HOUR_MS ? now : Number(sched.autoReloadHourAt || now);
  // f-716：计数改成「本组合试了几次」——换磁盘版本就从 1 开始（不同版本不共用配额）。
  sched.autoReloadPairKey = pairKey;
  sched.autoReloadPairTries = pairCount + 1;
  sched.autoReloadCount = pairCount + 1;
  board.sched = {
    ...(board.sched && typeof board.sched === 'object' ? board.sched : {}),
    autoReloadAt: now,
    autoReloadPairDisk: Math.round(diskMtime),
    autoReloadPairLoaded: Math.round(loadedMtime),
    autoReloadHourAt: sched.autoReloadHourAt,
    autoReloadCount: sched.autoReloadCount,
    autoReloadPairKey: pairKey,
    autoReloadPairTries: pairCount + 1,
  };
  logAction(board, 'scheduler', 'reload-auto', {
    diskMtime,
    loadedMtime,
    staleMin: Math.round((diskMtime - loadedMtime) / 60000),
    source: src.source,
    file: src.file.slice(-60),
  });
  saveBoard(board);

  try {
    // 单测里不真的拉起重载（那会把宿主进程的插件换掉）：置 FOCUS_BOARD_NO_SPAWN=1 只留痕。
    if (process.env.FOCUS_BOARD_NO_SPAWN === '1') return;
    // f-701：脚本也取**源**目录那份 —— 载入副本旁边的这份 `scripts/` 是 sync 过去的，
    // 在里面跑会把「磁盘」解析成副本自己（06:53 实测：reload-auto 发了，但没有新 boot、没有 reload-log 条目）。
    const script = path.join(path.dirname(src.file), 'scripts', 'reload-plugin.mjs');
    const child = spawn(process.execPath, [script, '--apply'], {
      cwd: path.dirname(src.file),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch (err) {
    const failBoard = loadBoard();
    const nextSched = failBoard.sched && typeof failBoard.sched === 'object' ? failBoard.sched : {};
    nextSched.autoReloadFails = Number(nextSched.autoReloadFails || 0) + 1;
    if (nextSched.autoReloadFails >= MAX_FAILS) nextSched.autoReloadOff = true;
    failBoard.sched = nextSched;
    logAction(failBoard, 'scheduler', 'reload-auto-failed', {
      error: textOf(err && err.message).slice(0, 200),
      fails: nextSched.autoReloadFails,
    });
    saveBoard(failBoard);
  }
}

/**
 * f-651：车道接近停摆时，把「看得见」变成「有人去干」。
 *
 * 现场（02:31 实测）：可推进 1 条、blocked 6 条、近 1 小时派发 14 轮，报告已经写出
 * 「先解 blocked 或补条，别再加派发」—— 但没有任何东西去执行这句话，于是机器只能在那 1 条上反复派，
 * 有效轮次 72/466 = 15%。
 *
 * 这一版**故意保守**（不自动执行 blocked 条目 next 里的命令：那些文本里混着部署/写库，自动跑等于
 * 把「机器可自决」扩大成「无审执行」）：
 *  ① 每次判定都留痕 `lane-stalled`（含 blocked 清单与哪些条目「判据是机器可自检的」）；
 *  ② 只做一件事：如果存在「判据可自检」的 blocked 条目，就**补一条机机活**去按它的判据跑一次只读判定；
 *  ③ 同一 6 小时内只补一条（`laneFillAt`），补不出来就记 `lane-fill-barren` 并同样锁定 6 小时 ——
 *     补给通道自己不许制造空转。
 */
/**
 * f-759（望月 2026-11-08 第四次问同一件事）：「不能总让人类干预推进」。
 *
 * 病根：整个系统里**没有任何一段**负责「车道空了就立刻造下一条活」。
 *   · 方向只在它自己的时间表到点时叫醒（最快 30 分钟一次，见 normalizeDirectionSchedule 的 Math.max(30,…)）；
 *   · 机机循环只推「已经存在的 open auto 条目」；
 *   · `refillLaneIfStalled` 的触发条件是 `advanceable<=1 且 blocked>=3` —— 只要还有 2 条安静条目，
 *     它就永远 return（实测 2026-11-08 12:27：advanceable=2 / blocked=0 → 车道空转一小时没人补）。
 * 于是「活干完了 → 等下一条」这段空档只能由人来催。这就是「总让人类加速」的机器侧成因。
 *
 * 做法：本拍方向没派活、且车道上**没有一条现在就能派的 auto 活**、且已静默 ≥ lanePullMin（默认 30 分钟）
 * → 提前叫醒一条 active 方向（挑最久没跑的那条），让它按自己的 prompt 产出下一条具体活。
 *
 * 边界（都是可回读的事实，不是猜）：
 *   · 队列里已有 direction/auto 在飞 → 不插队；
 *   · 已静默时长取 machineSent 末几条的 max 与 lanePullAt 的较大者；
 *   · 冷启动（一次都没派过）不补，避免开机就炸一轮；
 *   · 一次只叫醒一条，且叫醒后 lanePullAt 立刻记账，下一拍不会重复。
 */
function pullForwardDirection(board, cfg, now = Date.now()) {
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const minIdleMs = Math.max(1, Number(sched.lanePullMin || 30)) * 60 * 1000;
  const items = Array.isArray(board.items) ? board.items : [];
  const runs = sched.runs && typeof sched.runs === 'object' ? sched.runs : {};
  const dispatchableNow = items.filter(
    (it) =>
      it &&
      it.lane === 'auto' &&
      ['open', 'doing'].includes(textOf(it.status)) &&
      !(Number((runs[it.id] || {}).autoNextAt || 0) > now),
  );
  if (dispatchableNow.length) return null;
  const jobs = Array.isArray(cfg && cfg.jobs) ? cfg.jobs : [];
  if (jobs.some((job) => job && (job.kind === 'direction' || job.kind === 'auto'))) return null;
  const sent = (Array.isArray(sched.machineSent) ? sched.machineSent : [])
    .map((t) => Number(t || 0))
    .filter((t) => t > 0);
  const lastSent = sent.length ? Math.max(...sent.slice(-5)) : 0;
  const silentSince = Math.max(lastSent, Number(sched.lanePullAt || 0) || 0);
  // 冷启动（从没派过）不补：那种情况该修的是「为什么一条都没派过」，不是硬塞一轮。
  if (!silentSince) return null;
  if (now - silentSince < minIdleMs) return null;
  const dirs = normalizeDirections(board.directions).filter(
    (dir) => dir && dir.status === 'active' && dir.enabled && textOf(dir.prompt) && textOf(dir.hostSessionId),
  );
  if (!dirs.length) return null;
  const pick = [...dirs].sort((a, b) => Number(a.lastRunAt || 0) - Number(b.lastRunAt || 0))[0];
  cfg.seq = Number(cfg.seq || 0) + 1;
  const job = {
    id: `j-${cfg.seq}`,
    kind: 'direction',
    directionId: pick.id,
    at: now,
    title: pick.title,
    sessionId: pick.sessionId,
    executor: hostExecEnabled() ? 'host' : 'client',
    prompt: composeDirectionPrompt(pick, now),
    pulledEarly: true,
  };
  pick.lastRunAt = now;
  pick.lastRunDay = localDayKey(now);
  pick.lastResult = 'queued-early';
  pick.runs = [...(Array.isArray(pick.runs) ? pick.runs : []), { at: now, kind: 'queued-early', jobId: job.id }].slice(-20);
  board.directions = dirs;
  board.sched = { ...sched, lanePullAt: now };
  return job;
}

/**
 * f-760（望月 2026-11-08：「f-747 又不是我建的，也没有需要人类决策的动作，你告诉我没人推？」）
 *
 * 病根：机机循环只认 `lane === 'auto'`（见 15247 那个 filter）。可条目被建出来时，**没有任何一段代码
 * 会判断「这条活其实机器自己就能干」并把车道补上** —— 只有 `focus open` 当场写了 lane 才会进机器车道。
 * f-747 就是这样：stall.owner=machine、verify.mode=machine、kind=task，三样都指向「机器该干」，
 * 唯独 lane 是空的 → 机器按定义不碰它 → 它 open 着一动不动，最后只能由人来问「为什么不推」。
 *
 * 判据（全部是条目上已有的字段，不猜）：
 *   · 还在 open/doing；
 *   · 不是 choice / clarify（那两类本来就要人拍板）；
 *   · verify.mode 为空或 machine（要人回填的不抢）；
 *   · stall.owner === 'machine'（明确写着卡在机器），或没有 stall 但 origin === 'machine'。
 * 命中 → lane='auto'、fast=true，并留 auto-adopted 动作日志。
 *
 * 这不是「把人的待办抢过来」：人自己建、没写 stall=机器 的条目不满足判据，仍然留在焦点页。
 */
function adoptMachineLane(board, now = Date.now()) {
  const items = Array.isArray(board.items) ? board.items : [];
  const machineSessions = (board.sched && board.sched.machineSessions) || {};
  const adopted = [];
  for (const item of items) {
    if (!item || item.lane === 'auto') continue;
    if (!['open', 'doing'].includes(textOf(item.status))) continue;
    const kind = textOf(item.kind) || 'task';
    // 只有「要人拍板」的两类留下：选择题、澄清题。
    if (kind === 'choice' || kind === 'clarify') continue;
    // 「卡在人身上」的留下：等人确认 / 等授权 / 被规则拦。其余一律是机器能干的。
    const owner = textOf(item.stall && item.stall.owner);
    if (owner && owner !== 'machine') continue;
    // 结果机器完全看不见（blind）的留下：那种活机器做完了也没法自证。
    const verifyMode = textOf(item.verify && item.verify.mode);
    if (verifyMode === 'blind') continue;
    item.lane = 'auto';
    item.fast = true;
    // 顺带把「钉在人的会话上」的归属摘掉，否则收上车的第一轮还是发进人的对话。
    if (item.sessionId && !machineSessions[item.sessionId]) {
      item.sessionId = '';
      item.sendSessionId = '';
    }
    item.updatedAt = now;
    adopted.push(textOf(item.id));
  }
  return adopted;
}

function refillLaneIfStalled(board, now = Date.now()) {
  const LANE_STALL_LOG_MS = 60 * 60 * 1000;
  const FILL_INTERVAL_MS = 6 * 60 * 60 * 1000;
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const items = Array.isArray(board.items) ? board.items : [];
  const lane = items.filter((it) => it && it.lane === 'auto' && !['done', 'dropped'].includes(textOf(it.status)));
  const advanceable = lane.filter((it) => textOf(it.status) === 'open' || textOf(it.status) === 'doing');
  const blocked = lane.filter((it) => textOf(it.status) === 'blocked');
  if (advanceable.length > 1 || blocked.length < 3) return;

  // 哪些 blocked 条目的「恢复判据」看起来是机器能自己核的（命令/字段/SQL/接口）。
  // f-761（望月 2026-11-08：「f-229 也是，很久了这条」）：原来这张表只认 python/psql/curl/…
  // **不认 `node ...` / `.mjs`** —— 而我们自己的验收脚本全是 `node scripts/verify-*.mjs`。
  // 结果：判据明明写着一句只读脚本，机器却判「不可自检」，f-229 从 02:30 挂到现在没被碰过一次
  // （blockedAudit['f-229'] 与 restoreProbe['f-229'] 都是 null）。
  const CHECKABLE_RE = /(python |psql |curl |node |select |GET |prod_ops|check_[a-z_]+\.py|verify-[a-z-]+\.mjs|\.mjs\b|\/api\/v1\/)/i;
  const checkable = blocked.filter((it) => {
    const owner = textOf(it.stall && it.stall.owner);
    if (owner && owner !== 'machine') return false;
    return CHECKABLE_RE.test(`${textOf(it.next)} ${textOf(it.stallNote)}`);
  });

  // f-671：补给通道原先不认「时间门」—— 判据写着 04:10 / 07:30 / 08:30，02:31 就派人去核，
  // 结论必然是「还没到」，条目一轮烧掉、目标仍 blocked，下一轮再补（12 条解封条目全 done）。
  // 这里复用 f-649 的 recoveryDueAt（同一份时刻解析，别再写一套）：
  //   · 只把「已到点」或「不带时间门」的条目当候选；
  //   · 全都没到点 → 记 laneWakeAt（最早那个时刻）并停手，到点那一轮才真正补。
  const gateOf = (it) => {
    const blob = `${textOf(it.next)} ${textOf(it.stall && it.stall.note)}`;
    const due = recoveryDueAt(blob, now);
    return { dueAt: due.dueAt, dueLocal: due.dueLocal, passed: due.passed };
  };
  const gated = checkable.map((it) => ({ it, gate: gateOf(it) }));
  const ready = gated.filter((row) => !row.gate.dueAt || row.gate.passed === true);
  // f-704：laneWakeAt 只当「展示 + 重算」用，不再一票否决整段逻辑。
  // 它写的是「上一批判定里最早的那个到点时刻」，可候选集合会变（新的 blocked 进来、老的到点）。
  // 实测 07:39：f-6 的门是 07:00（已过 39 分钟，判据是机器可核的 `tmall_data.brand_ad_raw > 0`），
  // 而 laneWakeAt 被另一条 08:05 的门抬到 08:05 → 原来那句 `if (wake && now < wake) return;`
  // 让整个函数在 08:05 之前不再判定，把更早的门永久挡掉。
  // 现在只重算「未来最近的到点时刻」；要不要停手，由下面「有没有 ready 候选」决定。
  const futureDue = gated
    .filter((row) => row.gate.dueAt && row.gate.passed !== true && row.gate.dueAt > now)
    .map((row) => row.gate.dueAt);
  const wakeAt = futureDue.length ? Math.min(...futureDue) : 0;

  if (now - Number(sched.laneStalledAt || 0) >= LANE_STALL_LOG_MS) {
    board.sched = { ...sched, laneStalledAt: now };
    logAction(board, 'scheduler', 'lane-stalled', {
      advanceable: advanceable.length,
      blocked: blocked.length,
      blockedIds: blocked.map((it) => textOf(it.id)).slice(0, 8),
      checkableIds: checkable.map((it) => textOf(it.id)).slice(0, 8),
    });
  }
  if (checkable.length && !ready.length) {
    // 有可自检条目，但都在时间门后面 —— 记下**未来最近**那个时刻，到点再来（不推进 laneFillAt）。
    const first = gated.filter((row) => row.gate.dueAt).sort((a, b) => a.gate.dueAt - b.gate.dueAt)[0];
    const prevWake = Number(sched.laneWakeAt || 0);
    board.sched = {
      ...(board.sched && typeof board.sched === 'object' ? board.sched : {}),
      laneWakeAt: wakeAt,
      laneWakeAtAt: now,
    };
    // f-704：wake 重算后可能每次 tick 都变（候选集合在动），但日志不能每 10 秒刷一条。
    // f-709：只比 wakeAt 还不够 —— 实测 6 分钟 4 条 f-636（门都是 08:40），因为候选集合抖动
    // 让 wakeAt 变了。真正该去重的是「同一个目标 + 同一个门」这个事实（deferKey）。
    const deferKey = `${first ? textOf(first.it.id) : ''}@${first && first.gate ? Math.round(first.gate.dueAt) : 0}`;
    const deferLogged = deferKey === textOf(sched.laneDeferKey)
      && now - Number(sched.laneDeferredAt || 0) < LANE_STALL_LOG_MS;
    if (!deferLogged) {
      board.sched.laneDeferKey = deferKey;
      board.sched.laneDeferredAt = now;
      logAction(board, 'scheduler', 'lane-fill-deferred', {
        for: first ? textOf(first.it.id) : '',
        dueLocal: first ? first.gate.dueLocal : '',
        checkable: gated.length,
        wakeAtNext: wakeAt ? new Date(wakeAt).toLocaleTimeString('zh-CN', { hour12: false }) : '',
      });
    }
    // 没记新东西就别整份重写账本（3.7MB / 次，10 秒一跳）。
    if (!deferLogged || wakeAt !== prevWake) saveBoard(board);
    return;
  }
  if (now - Number(sched.laneFillAt || 0) < FILL_INTERVAL_MS) return;

  const target = ready
    .map((row) => row.it)
    .sort((a, b) => Number(a.blockedAt || a.updatedAt || 0) - Number(b.blockedAt || b.updatedAt || 0))[0];
  if (!target) {
    board.sched = { ...(board.sched && typeof board.sched === 'object' ? board.sched : {}), laneFillAt: now };
    logAction(board, 'scheduler', 'lane-fill-barren', { blocked: blocked.length, reason: 'no-checkable-blocked' });
    // 留痕必须落盘：只在内存里 logAction 等于没记（真机验证过一次才发现）。
    saveBoard(board);
    return;
  }

  const targetId = textOf(target.id);
  // f-664：就算节流键又被抹掉（历史上被抹过 5 次），也不许为同一条目重复开「解封」票 ——
  // 判据没变，只是换号，等于拿新条目冒充进展。
  const already = items.find((it) => {
    if (!it || it.origin !== 'machine') return false;
    if (['done', 'dropped'].includes(textOf(it.status))) return false;
    return textOf(it.title).startsWith(`解封 ${targetId}`);
  });
  if (already) {
    board.sched = { ...(board.sched && typeof board.sched === 'object' ? board.sched : {}), laneFillAt: now };
    logAction(board, 'scheduler', 'lane-fill-deduped', { for: targetId, existing: textOf(already.id) });
    saveBoard(board);
    return;
  }
  board.seq = Number(board.seq || 0) + 1;
  const id = `f-${board.seq}`;
  const created = {
    id,
    title: `解封 ${targetId}：按它的恢复判据跑一次只读判定`.slice(0, 120),
    intent: `车道接近停摆（可推进 ${advanceable.length} 条 / blocked ${blocked.length} 条），f-651 的补给通道挑出最久没动的可自检条目 ${targetId}。`,
    status: 'open',
    createdAt: now,
    updatedAt: now,
    notes: [],
    next: `只读核 ${targetId} 的恢复判据（原文）：${textOf(target.next).slice(0, 300)}。成立就把 ${targetId} 拉回 open 并在它身上继续；不成立就记实测值、保持 blocked。不要在这一条里做别的事。`,
    artifacts: [],
    plan: [
      { title: '读恢复判据并跑只读判定', state: 'todo' },
      { title: '成立 → 解封目标；不成立 → 记实测值', state: 'todo' },
      { title: '收尾（conclusion + artifact）', state: 'todo' },
    ],
    links: [{ to: targetId, kind: 'relates', note: '补给通道为它而建' }],
    kind: 'task',
    options: [],
    issues: [],
    lane: 'auto',
    directionId: textOf(target.directionId),
    origin: 'machine',
    stall: { owner: 'machine' },
  };
  items.push(created);
  board.items = items;
  board.sched = {
    ...(board.sched && typeof board.sched === 'object' ? board.sched : {}),
    laneFillAt: now,
    laneWakeAt: 0,
  };
  logAction(board, 'scheduler', 'lane-fill', { for: targetId, created: id, checkable: ready.length });
  saveBoard(board);
}

function schedTick(now = Date.now()) {
  const board = loadBoard();
  const cfg = schedCfg(board);
  // f-610：磁盘比载入新 → 自动重载。d-19 那批调度修复（实质进展判定 / 外部等待过滤 / 卡住计数 /
  // 在途不重派 / 超焦闸门）全靠这条才真正在跑。没有它「修好的东西不生效」是常态：22:30 实测
  // 载入比磁盘旧 35 分钟，7 处修复一条都没在跑，空转按旧逻辑继续烧。
  autoReloadIfStale(board, now);
  // f-651：车道接近停摆时补活（先解 blocked 可自检的那些，补不出来就留痕并锁 6 小时）。
  refillLaneIfStalled(board, now);
  // 先补会话归属，再按当前负载给方向调节奏（BE WATER），最后才排活。
  if (backfillItemSessions(board)) saveBoard(board);
  // 子代理结果回收（异步：中断走 fire-and-return），每轮都扫一遍。
  Promise.resolve()
    .then(() => collectSubagentResults(now))
    .catch(() => {});

  // 一次性迁移（2026-11-06）：登记表刚引入时是空的，历史方向会话全是插件建的，
  // 按 direction.hostSessionId 补登记；**人开的会话绝不补**——它们不在这个列表里。
  {
    const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
    if (!sched.machineSessionsBootstrapped) {
      const known = { ...(sched.machineSessions && typeof sched.machineSessions === 'object' ? sched.machineSessions : {}) };
      let added = 0;
      for (const dir of normalizeDirections(board.directions)) {
        const sid = textOf(dir.hostSessionId);
        if (!sid || known[sid]) continue;
        known[sid] = { at: Number(dir.createdAt || now), origin: 'direction', directionId: dir.id };
        added += 1;
      }
      board.sched = { ...sched, machineSessions: known, machineSessionsBootstrapped: true };
      saveBoard(board);
      logAction(loadBoard(), 'machine', 'machine-sessions-bootstrapped', { added });
    }
    // 亡羊补牢（2026-11-06）：登记表之前不存在，人的对话被当成机机会话改过名。
    // 原名没法从宿主反查（rename 覆盖了），所以退回**人自己的话**（条目 intent 优先），
    // 至少让人一眼认回来；并且从命名表里摘掉，今后不再动它。
    if (!sched.humanSessionsRestored) {
      const controller =
        pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('sessionController') : null;
      const live = board.sched && typeof board.sched === 'object' ? board.sched : sched;
      const labels = { ...(live.sessionLabels && typeof live.sessionLabels === 'object' ? live.sessionLabels : {}) };
      const machine = live.machineSessions && typeof live.machineSessions === 'object' ? live.machineSessions : {};
      const byItem = new Map(
        (board.items || [])
          .filter((item) => textOf(item.sessionId) && labels[textOf(item.sessionId)])
          .map((item) => [textOf(item.sessionId), item]),
      );
      const restored = [];
      for (const sid of Object.keys(labels)) {
        if (machine[sid]) continue;
        const item = byItem.get(sid);
        const title = textOf(item && (item.intent || item.title)).slice(0, 80);
        if (controller && typeof controller.rename === 'function' && title) {
          Promise.resolve()
            .then(() => controller.rename({ sessionId: sid, title }))
            .then(() => {
              logAction(loadBoard(), 'machine', 'human-session-title-restored', { sessionId: sid, title });
            })
            .catch(() => {});
        }
        delete labels[sid];
        restored.push(sid);
      }
      board.sched = { ...live, sessionLabels: labels, humanSessionsRestored: true };
      saveBoard(board);
      logAction(loadBoard(), 'machine', 'human-sessions-untouched', { count: restored.length });
    }
  }

  refreshCodeStale();
  // f-262：方向全关 + 长时间没有方向轮 = 自动化静默归零，至少要有人知道；有人提的活还要自愈。
  try {
    const stall = directionsStalled(board, now);
    if (stall.stalled) {
      const lastLog = Number((board.sched && board.sched.directionStallLoggedAt) || 0);
      if (!lastLog || now - lastLog >= DIRECTION_STALL_DEDUPE_MS) {
        const resumed = resumeDirectionsForHumanWork(board, now);
        board.sched = {
          ...(board.sched && typeof board.sched === 'object' ? board.sched : {}),
          directionStallLoggedAt: now,
          directionStallLast: { active: stall.active, enabled: stall.enabled, quietMin: Math.round((now - stall.lastAt) / 60000), resumed },
        };
        logAction(board, 'scheduler', 'directions-all-paused', {
          active: stall.active,
          quietMin: Math.round((now - stall.lastAt) / 60000),
          resumed,
        });
        if (resumed.length) logAction(board, 'scheduler', 'direction-auto-resumed', { directions: resumed });
        saveBoard(board);
      }
    }
  } catch {
    /* 判据失败不妨碍调度 */
  }
  if (directionAutoTune(board, now)) saveBoard(board);

  // f-313：停等理由与授权台账对账（同一批 10 分钟只记一条，避免刷日志）。
  try {
    const mismatch = findStallGrantMismatch(board, readGrantsForStallCheck());
    if (mismatch.length) {
      const last = Number((board.sched && board.sched.stallGrantLoggedAt) || 0);
      if (!last || now - last >= 10 * 60 * 1000) {
        board.sched = { ...(board.sched && typeof board.sched === 'object' ? board.sched : {}), stallGrantLoggedAt: now };
        logAction(board, 'scheduler', 'stall-grant-mismatch', { count: mismatch.length, sample: mismatch.slice(0, 6) });
        saveBoard(board);
      }
    }
  } catch {
    /* 对账失败不影响调度 */
  }
  // 已收尾 / 已不存在的条目不该再占着队列：否则每轮都空跑一次，人还会以为「它还在跑」。
  if (Array.isArray(cfg.jobs) && cfg.jobs.length) {
    const known = new Set(board.items.map((item) => item.id));
    const alive = new Set(board.items.filter((item) => isOpen(item)).map((item) => item.id));
    const kept = [];
    const dropped = [];
    for (const job of cfg.jobs) {
      // auto 也算：条目录已收尾了还排着机机轮次，就会出现「很久以后又冒出一条自动提示」（2026-11-05 望月遇到）。
      const needsItem = job && job.itemId && (job.kind === 'rejudge' || job.kind === 'send' || job.kind === 'auto');
      if (needsItem && (!known.has(job.itemId) || !alive.has(job.itemId))) {
        dropped.push(job);
        continue;
      }
      kept.push(job);
    }
    if (dropped.length) {
      cfg.jobs = kept;
      // 立刻落盘：这一轮很可能因为「没到盘点节奏」提前 return，不能指望后面的 saveSched。
      board.sched = { ...(board.sched && typeof board.sched === 'object' ? board.sched : {}), jobs: kept };
      for (const job of dropped) {
        logAction(board, 'scheduler', 'job-dropped', { id: job.id, itemId: job.itemId, kind: job.kind, reason: '条目已收尾或不存在' });
      }
      saveBoard(board);
    }
  }
  // f-53：宿主侧也要有过期出队。以前只有客户端会清（client.js 的 RUNNER_DEAD_JOB_MS = 30 分钟），
  // 浏览器关着 / 执行器没起来时，陈旧 job 会一直占着 maxPerTick，把人的车道直接 break 掉
  // （2026-11-06 之前实测：j-24/j-25 两条 rejudge 躺了 2 小时多，晨报点名「队列有货却没人执行」）。
  // 判据与客户端一致：direction 24 小时（0 点排的活，人早上打开照样该跑）、其余 30 分钟。
  if (Array.isArray(cfg.jobs) && cfg.jobs.length) {
    // f-235：非方向 job 的「还能不能发」窗口从 30 分钟收到 10 分钟。提示词是排队那一刻按当时状态写好的，
    // 排队半小时再发，内容多半已经不合时宜（望月 2026-11-06 的原话）。方向 job 仍留 24 小时（0 点排、早上发的场景）。
    const staleLimitOf = (job) => (job && job.kind === 'direction' ? 24 * 60 * 60 * 1000 : 10 * 60 * 1000);
    const stale = cfg.jobs.filter((job) => job && now - Number(job.at || 0) > staleLimitOf(job));
    if (stale.length) {
      const keptLive = cfg.jobs.filter((job) => !stale.includes(job));
      cfg.jobs = keptLive;
      // 立刻落盘：这一轮很可能因为「没到盘点节奏」提前 return，不能指望后面的 saveSched。
      board.sched = { ...(board.sched && typeof board.sched === 'object' ? board.sched : {}), jobs: keptLive };
      for (const job of stale) {
        logAction(board, 'scheduler', 'job-stale', {
          id: job.id,
          itemId: job.itemId,
          kind: job.kind,
          ageMin: Math.round((now - Number(job.at || 0)) / 60000),
        });
      }
      saveBoard(board);
    }
  }
  // 自动维护四个台账（工具 / 经验 / 授权 / 凭证）：一小时一次，只从「已经发生的事实」登记。
  const autoAt = Number((board.sched && board.sched.autoAt) || 0);
  let autoReport = null;
  if (now - autoAt >= 60 * 60 * 1000) {
    try {
      autoReport = autoMaintain(board, now);
    } catch {
      autoReport = null;
    }
  }
  const open = board.items.filter((item) => isOpen(item));
  // 截流：人这两分钟里在对话中提的、命中方向关键词的话，先收成机机条目。
  // 放在扫描之前：这一轮就能把它们排进机器队列，人不用等到下一小时。
  let intake = { created: [], state: null };
  try {
    intake = intakeScan(board, now);
  } catch (error) {
    intake = { created: [], state: null };
  }
  for (const entry of intake.created) {
    logAction(board, 'scheduler', 'intake', entry);
  }
  // 回答扫描比「盘点」便宜得多（warm 状态 2ms/会话），但也没必要每 60 秒全量扫一遍。
  const scanAt = Number((board.sched && board.sched.scanAt) || 0);
  const needScan = now - scanAt >= SCAN_EVERY_MS;
  const scan = needScan
    ? scanAnswers(board, open, now)
    : { seen: (board.sched && board.sched.seen) || {}, matched: [], scan: (board.sched && board.sched.scan) || null };
  const seen = scan.seen;
  const pending = new Set(cfg.jobs.map((job) => `${job.itemId}:${job.kind}`));
  // f-696：哪些会话「正排着方向原生活」—— 队列里还没发出去的 direction job 指向的方向宿主会话。
  // 用它来避免机机轮次与方向活共用同一会话（两条流互相等，机机那轮必然没产出）。
  // f-703：**这个集合不能在这里算** —— 本轮新排的方向 job 是下面 directionDue 之后才并进 cfg.jobs 的，
  // 在这儿建集合等于「真正发生的那一刻看不见它」。实测 07:0x：`sched.directionBusySkipped` 一直是
  // undefined，护栏一次都没拦过（载入的 06:54 版已含 f-696）。改成机机循环前现算（见 busyTargets 之后）。
  let directionBusySessions = new Set();
  let skippedDirectionBusy = 0;
  // f-769：同会话在途闸的计数与常量（判据只用账本事实：autoSentAt 窗口 + generation 未前进）。
  const SESSION_INFLIGHT_MS = 30 * 60 * 1000;
  let skippedSessionInflight = 0;
  let sessionInflightChecked = 0;
  const sessionInflightSeen = new Set();
  const allItemsForInflight = Array.isArray(board.items) ? board.items : [];
  const runs = { ...cfg.runs };
  const enqueued = [];

  // ── 大方向：到点就是到点，不受 tickSec 拖累（0 点不能拖到 1 点才发）。
  const dir = directionDue(board, cfg, now);
  board.directions = dir.directions;
  // 窗口外（白天贵时段）不派方向活：nextAt 已经被推到下一个点，所以不会在开窗那一刻一次性炸出来。
  const windowOpen = inDirectionWindow(now, cfg);
  if (!windowOpen && dir.jobs.length) {
    const lastDeferAt = Number((board.sched && board.sched.lastDeferAt) || 0);
    if (now - lastDeferAt >= 15 * 60 * 1000) {
      logAction(board, 'scheduler', 'direction-deferred', {
        dropped: dir.jobs.length,
        window: directionWindowOf(cfg),
      });
      if (board.sched) board.sched.lastDeferAt = now;
    }
    dir.jobs = [];
  }
  const lastDirectionAt = dir.jobs.length ? now : Number((board.sched && board.sched.lastDirectionAt) || 0);
  if (dir.jobs.length) {
    cfg.seq = Number(cfg.seq || 0) + dir.jobs.length;
    cfg.jobs = [...cfg.jobs, ...dir.jobs];
    logAction(board, 'scheduler', 'direction-queued', {
      jobs: dir.jobs.map((job) => `${job.id}:${job.directionId}`),
    });
  } else if (windowOpen) {
    // f-759：方向这一拍没派活，且车道上一条现在就能派的 auto 活都没有 → 提前叫醒一条方向。
    // 这一段就是「不等人催」的那颗齿轮：以前它是空的，空档只能由人补。
    const pulled = pullForwardDirection(board, cfg, now);
    if (pulled) {
      cfg.jobs = [...cfg.jobs, pulled];
      logAction(board, 'scheduler', 'direction-pulled-early', {
        jobId: pulled.id,
        directionId: pulled.directionId,
        silentMin: Math.round((now - Number((board.sched && board.sched.lanePullAt) || now)) / 60000),
      });
    }
  }

  // ── 方向发现：人提的诉求连续几次没被任何方向接住 → 让 AI 归纳出候选方向。
  // 这不是「人忘了建方向」的补丁，而是把「方向该长什么样」交给看过全部原话的 AI 去总结。
  const discover = directionDiscovery(board, cfg, now);
  if (discover.jobs.length && windowOpen) {
    cfg.seq = Number(cfg.seq || 0) + discover.jobs.length;
    cfg.jobs = [...cfg.jobs, ...discover.jobs];
    logAction(board, 'scheduler', 'direction-discover-queued', {
      jobId: discover.jobs[0].id,
      fragments: discover.pool.length,
    });
  }

  // ── 原生「自动化任务」对账（10 分钟一次）：人可能在面板里删了某条方向的任务。
  const nativeAt = Number((board.sched && board.sched.nativeCheckAt) || 0);
  if (now - nativeAt >= 10 * 60 * 1000) {
    board.sched = { ...(board.sched && typeof board.sched === 'object' ? board.sched : {}), nativeCheckAt: now };
    Promise.resolve()
      .then(() => {
        const t0 = Date.now();
        return reconcileNativeSchedules().then(
          (result) => {
            try {
              const after = loadBoard();
              const entry = reconcileLogEntry(result, t0, Date.now(), null);
              logAction(after, 'scheduler', entry.type, entry.payload);
              saveBoard(after);
            } catch {
              /* 留痕失败不影响调度 */
            }
          },
          (error) => {
            try {
              const after = loadBoard();
              const entry = reconcileLogEntry(null, t0, Date.now(), error);
              if (!shouldLogReconcileFailure(after, entry.payload.reason, Date.now())) return;
              logAction(after, 'scheduler', entry.type, entry.payload);
              saveBoard(after);
            } catch {
              /* 同上 */
            }
          },
        );
      })
      .catch(() => {});
  }

  // ── 机机车道：大方向派出来的活自己往下跑。
  // 判据不是「人回没回话」，而是「上一轮有没有带来新回答」；每轮是一条独立任务，
  // 所以多条大方向可以交替推进，不抢客户端那个单例连发。
  const dayKey = localDayKey(now);
  const autoDay =
    board.sched && board.sched.autoDay && board.sched.autoDay.day === dayKey
      ? { day: dayKey, count: Number(board.sched.autoDay.count || 0) }
      : { day: dayKey, count: 0 };
  // f-225：机机小时窗（跨条目）—— 只留最近一小时的发送时刻，用来做 MACHINE_PER_HOUR 闸。
  const machineSent = (Array.isArray(board.sched && board.sched.machineSent) ? board.sched.machineSent : [])
    .filter((t) => now - Number(t || 0) < 60 * 60 * 1000);
  // 机器车道规矩：不向人要授权、不建选择题、不进待定。
  // 注意要扫全部条目（不是只扫未收尾的）—— 被误放进「待定」的机机条目本来就不在 open 里。
  // f-760：先把「机器该干却没上车」的条目收上车（f-747 就是这么躺了一小时的）。
  const adoptedToLane = adoptMachineLane(board, now);
  if (adoptedToLane.length) {
    for (const id of adoptedToLane.slice(0, 8)) {
      logAction(board, 'scheduler', 'auto-adopted', { itemId: id, why: 'stall=machine 且无人工决策点' });
    }
    // 立刻落盘：这一拍后面可能因为「没到盘点节奏」提前 return，别把车道改动丢了。
    saveBoard(board);
  }
  for (const item of board.items) {
    if (item.lane === 'auto' && enforceMachineLane(item)) {
      logAction(board, 'scheduler', 'auto-normalized', { itemId: item.id });
    }
  }
  // 机机不看人机节奏（夜里 minGap 是 60 分钟，那会把机器活拖成一天两轮）。
  // 人提的机机条目（origin=human）用短间隔：让「我接下来会做什么」更快看到行动，
  // 其余机机活保持 8 分钟，避免 token 全面变大。
  // 快节奏判定：人提的截流条目（origin=human）与 agent 按人要求当场建的机机条目（fast=true）。
  // f-147：这里原来是写死的 0.5 分钟（30 秒），而设计/注释一直是「3 分钟一轮」（见下方 dependency-boost）。
  // 30 秒的后果是同一焦点 1 分钟被派两轮（2026-11-06 实测 f-138/f-139/f-140 各连派两轮）。
  const isFastAuto = (item) => Boolean(item && (item.origin === 'human' || item.fast === true));
  // f-749：陈旧推进（stale nudge）—— 没有新回答时也给一次机会。
  // 现场（望月原话「就是不行动、没有机器发提示词」）：可推进 4 条、blocked 0、jobs 0，一小时只派 9 轮。
  // 机械原因：派发只由「有实质进展 / 新回答」触发；会话静默时条目永远落在空转分支，参数怎么调都没用。
  // 这条通道允许在**静默超过 30 分钟**时主动推一轮，理由记 nudge；连续 3 次 nudge 无产出就退避。
  const STALE_NUDGE_MS = 30 * 60 * 1000;
  const STALE_NUDGE_MAX = 3;
  const staleNudgeEligible = (item, run, now) => {
    if (!item || !run) return false;
    if (textOf(item.lane) !== 'auto') return false;
    if (!['open', 'doing'].includes(textOf(item.status))) return false;
    if (Number(run.nudges || 0) >= STALE_NUDGE_MAX) return false;
    if (Number(run.autoIdle || 0) >= AUTO_IDLE_STOP) return false;
    const lastTouch = Math.max(Number(run.autoSentAt || 0), Number(item.updatedAt || 0));
    if (!lastTouch || now - lastTouch < STALE_NUDGE_MS) return false;
    return true;
  };
  const gapOf = (item) => (isFastAuto(item) ? AUTO_FAST_GAP_MIN : AUTO_GAP_MIN) * 60 * 1000;
  // f-538：空转必须退避 —— 判据①写的是「连续 3 轮无产出 → 下次间隔翻倍」，但这里过去直接
  // 用 gapOf(item)，等于把 idle 代次完全忽略。实测（waste.recent）：f-530 在 5 分钟里被判空转
  // 5 次、sentAgo 恒为 1/1/2/2/3 分钟 = 间隔一直是 60 秒，5 轮白烧。
  // 口径：base × 2^idle，封顶 60 分钟；超级焦点不在这里退避（它零等待）。
  const AUTO_BACKOFF_MAX_MIN = 60;
  const backoffOf = (item, idle = 0) => {
    const base = isFastAuto(item) ? AUTO_FAST_GAP_MIN : AUTO_GAP_MIN;
    const grown = base * Math.pow(2, Math.max(0, Number(idle) || 0));
    return Math.min(Math.max(grown, base), AUTO_BACKOFF_MAX_MIN) * 60 * 1000;
  };
  let autoQueued = 0;
  // f-698：本 tick 真正排进队列的条目（谁、排第几、为什么、派给哪个会话）——
  // 只给动作日志用，最多留 8 条（见 logAction 那处），账本 4.8MB 不允许每人一份全文。
  const queuedDetail = [];
  // 机机循环会改 runs（空转计数 / 下一次时间）：多数 tick 走「未到盘点时间」早退，
  // 那条路径原来不 saveSched，于是这些改动每次都被丢掉 —— 现象就是轮间隔越拖越长。
  let machineDirty = false;
  // 机机车道：多条大方向派出来的活轮着来 —— 上一次推进得最早的先排，别让一条霸占预算。
  // 「被需要」就该跑：别的未收尾条目用 links kind=blocks 指着它，说明下游在等它。
  // 这类条目自动 fast=true（3 分钟一轮），不用人点，也不用等它自己撞上节奏。
  const stillNeeded = new Set();
  for (const owner of open) {
    for (const link of Array.isArray(owner.links) ? owner.links : []) {
      if (textOf(link && link.kind) === 'blocks' && textOf(link.to)) stillNeeded.add(textOf(link.to));
    }
  }
  for (const item of board.items) {
    if (item.lane !== 'auto' || item.status !== 'open') continue;
    if (stillNeeded.has(item.id) && item.fast !== true) {
      item.fast = true;
      logAction(board, 'scheduler', 'dependency-boost', { itemId: item.id });
    }
  }
  // 超级焦点（f-368）：调度上的最高优先 —— 望月 2026-11-07 定：
  // 「拥有最高的调度优先权，以无冷静、零等待的极高效率，一路推进解决」。
  // 落到代码就是：它不受静默窗 / 白天窗口 / 小时上限 / 每日上限 / 轮次上限 / 冷却时间影响，
  // 每轮之间不等待（下一轮马上排）。仍然保留三道闸，因为那是安全不是冷静：
  //   ① 只推 open / doing（已收尾的不许再派）；
  //   ② 部署类仍走串行与部署时段（并发部署会互相覆盖，这是事故不是效率）；
  //   ③ 连续 N 轮没推进仍然停（超像素级连发会把 token 烧穿，那不是快是失控）。
  // f-537：同一出口取「生效中的」超焦 —— 否则 raw 指着已收尾条目时，超焦与人车道提权一起失效。
  const superState = effectiveSuperFocus(board, now);
  const superFocusId = textOf(superState && superState.id);
  // f-409：按「不做的代价」排，不再按「上次派发时间」轮转（见 machinePriority 注释）。
  const priorityOf = (item) => machinePriority(item, { superFocusId, stillNeeded, runs, now });
  const machineQueue = open
    // 超级焦点即使是「人的待办（lane 非 auto）」也进调度队列（f-374）：
    // 望月把它指定为超级焦点，就是要机器一路推到解决，而不是等他自己去点连发。
    .filter((item) => item.lane === 'auto' || (superFocusId && item.id === superFocusId))
    .map((item) => ({ item, priority: priorityOf(item) }))
    .sort(compareMachinePriority);
  // 部署串行的计数起点：队列里已经在途的部署类 job 有几个。
  const openById = new Map(open.map((entry) => [entry.id, entry]));
  let deployQueued = cfg.jobs.filter((job) => {
    const target = openById.get(job.itemId);
    return Boolean(target && looksLikeDeploy(target));
  }).length;
  // f-483：同目标串行 —— 先占住「队列里在途的活会改哪些文件」，本 tick 再排时跳过同目标的。
  // 安全闸，不是冷静期：两个 agent 同时改同一个文件会互相覆盖（今天 55 分钟 10 次同文件提交）。
  const busyTargets = new Map(); // targetKey -> 占着它的条目 id
  for (const job of cfg.jobs) {
    const target = openById.get(job.itemId);
    if (!target) continue;
    for (const key of targetKeysOf(target)) busyTargets.set(key, target.id);
  }
  // f-703：这里才是「方向活待发」的完整口径 —— 上一 tick 遗留的（cfg.jobs）∪ **本 tick 刚排的**（enqueued）。
  // 机机循环马上要用，所以现算；同时把「认出几个忙会话」记下来（directionBusySeen），
  // 免得下次又只能靠「跳过数一直是 undefined」反推护栏到底有没有工作。
  // f-706：**冲突不走队列** —— 方向活多数是原生定时投递（direction-native-delivered），从不进
  // cfg.jobs/enqueued。实测 17/20 空转仍落在方向宿主会话、而 f-703 的护栏认出 0，就是判据选错了层。
  // 这里再按事实层补一条：该方向最近 10 分钟有过方向活动（原生投递 / 上轮原生对账）也算忙。
  {
    const DIRECTION_BUSY_MS = 10 * 60 * 1000;
    const pendingDirectionIds = new Set(
      [...(Array.isArray(cfg.jobs) ? cfg.jobs : []), ...enqueued]
        .filter((job) => job && job.kind === 'direction' && textOf(job.directionId))
        .map((job) => textOf(job.directionId)),
    );
    for (const dirEntry of normalizeDirections(board.directions)) {
      if (!dirEntry) continue;
      const host = textOf(dirEntry.hostSessionId);
      if (!host) continue;
      const queued = pendingDirectionIds.has(textOf(dirEntry.id));
      const deliveredAt = Math.max(
        Number(dirEntry.nativeDeliveredAt || 0),
        Number(dirEntry.lastRunAt || 0),
      );
      const recentlyActive = deliveredAt > 0 && now - deliveredAt < DIRECTION_BUSY_MS;
      if (queued || recentlyActive) directionBusySessions.add(host);
    }
    if (directionBusySessions.size && board.sched && typeof board.sched === 'object') {
      board.sched.directionBusySeen = directionBusySessions.size;
      board.sched.directionBusySeenAt = now;
      machineDirty = true;
    }
  }
  let serializedOut = 0;
  for (const entry of machineQueue) {
    const item = entry.item;
    const priority = entry.priority || priorityOf(item);
    // 超级焦点不受任何「等一等」的闸限制（f-368）；别的条目照旧。
    const isSuperItem = Boolean(superFocusId) && item.id === superFocusId;
    // 机器车道静默窗口（f-251）：默认全天；人设了窗口就只在窗口内派机机活。
    // 用 break 而不是 continue：窗口外整轮都不该派，别在循环里反复算。
    if (!isSuperItem && !inMachineWindow(now, cfg)) {
      const lastQuietAt = Number((board.sched && board.sched.machineQuietAt) || 0);
      if (now - lastQuietAt >= 30 * 60 * 1000) {
        logAction(board, 'scheduler', 'machine-quiet', { window: machineWindowOf(cfg) });
        if (board.sched) board.sched.machineQuietAt = now;
        machineDirty = true;
      }
      break;
    }
    // 机机条目就是大方向派出来的活：同一套窗口，白天贵时段整段停手（人的对话优先）。
    if (!isSuperItem && !windowOpen) break;
    if (item.lane !== 'auto' && !isSuperItem) continue;
    // 只推「还在跑」的条目：done / dropped / pending 一律跳过。
    // 以前这里只挡 blocked —— 结果**已 close 的条目会被继续派活**，直到 auto-idle-stop 才停
    // （2026-11-06 实测：f-242 早已 close，仍被连派 6+ 轮，每轮都只是复述结论）。
    // 判据用白名单而不是黑名单：新加状态时默认不派，比默认乱派安全。
    if (item.status !== 'open' && item.status !== 'doing') continue;
    // 总闸（人在面板按的「暂停派单」）：机机车道整段停手。
    // 以前只挡方向 tick（11396 那段），机机条目照跑 —— f-252 实测「暂停后仍在派」就是这个洞。
    if (board.sched && board.sched.enabled === false) break;
    // 部署类活：默认全天可派，但**串行**——队列里已经有一个部署在途就不再派第二个
    // （并发部署会互相覆盖：A 刚 build 完，B 又重启一次，线上状态谁也说不清）。
    if (looksLikeDeploy(item)) {
      if (!inDeployWindow(now, cfg)) {
        const lastAt = Number((board.sched && board.sched.deployDeferAt) || 0);
        if (now - lastAt >= 30 * 60 * 1000) {
          logAction(board, 'scheduler', 'deploy-deferred', {
            itemId: item.id,
            window: deployWindowOf(cfg),
          });
          if (board.sched) board.sched.deployDeferAt = now;
        }
        continue;
      }
      if (deployQueued >= 1) {
        const lastAt = Number((board.sched && board.sched.deploySerialAt) || 0);
        if (now - lastAt >= 15 * 60 * 1000) {
          logAction(board, 'scheduler', 'deploy-serialized', { itemId: item.id, pending: deployQueued });
          if (board.sched) board.sched.deploySerialAt = now;
        }
        continue;
      }
    }
    // 从对话截流来的活先压一会儿：让人的那一轮先答完，机器再接手（同题两头发就是重复）。
    // 超级焦点不压：它就是要被立刻推的那一条。
    if (!isSuperItem && Number(item.holdUntil || 0) > now) continue;
    // 2026-11-07 望月：**不再用配额限制机机**。省成本不靠「少发」，靠「每一轮都有用」：
    // 判据从「发了几轮」换成「这一轮有没有让账本往前走」（见下方 rewritten / idle 分支），
    // 没产出的条目按自己的节奏退避，连续 5 轮没产出才停。计数仍然记（autoDay），只用于看账，不用于拦。
    // 唯一保留的不是配额而是并发护栏：同一 tick 最多起 3 条（一次起 19 个会话会把宿主拖死），
    // 剩下的下一 tick（60 秒后）接着派，不会丢。
    if (autoQueued >= 3) break;
    const run = runs[item.id] || { at: [], lastKind: '', lastGeneration: 0, lastResult: '', nextAt: 0 };
    const rounds = Number(run.autoRounds || 0);
    const mark = seen[item.id];
    const generation = Number((mark && mark.seq) || 0);
    const lastGeneration = Number(run.autoGeneration || 0);
    // 进度判定：以「实质指纹」为准（f-563）—— 只看 updatedAt 会让「只写 note」的空转轮
    // 把自己洗白成有进展。autoProgressOf 里同时给出 rewritten / substantive / noteOnly。
    const progress = autoProgressOf(item, run);
    const noteOnly = progress.noteOnly;
    // f-564：等外部（人 / 授权 / 策略 / 非机器可验）的条目根本不参与空转判定 ——
    // 实测 f-551（blocked，stall.owner=human，等 PR 合并）30 秒一轮烧了 10 条 no-write 样本、
    // idle 从 1 涨到 5。它们不派发是设计如此，不是「机器空转」。等机器条件的（owner=machine）
    // 仍按原逻辑走，别把 f-61 那类真的卡住的漏掉。
    const waitOwner = textOf(item.stall && item.stall.owner);
    const verifyMode = textOf(item.verify && item.verify.mode);
    const waitsOnOthers =
      waitOwner === 'human' ||
      waitOwner === 'authorization' ||
      waitOwner === 'policy' ||
      (verifyMode && verifyMode !== 'machine') ||
      (item.status === 'blocked' && waitOwner !== 'machine');
    if (waitsOnOthers) continue;
    // 有实质进展 = 这一轮真的动了活 → 当成「有新回答」，走到下面正常派发；
    // 只有「没实质进展且没新回答」才进空转分支（含只写 note 的那类）。
    // f-749：陈旧推进（stale nudge）—— 静默够久时**不走空转分支**，直接去派发（理由记 nudge）。
    const nudgeNow = rounds > 0 && !progress.substantive && generation <= lastGeneration && staleNudgeEligible(item, run, now);
    if (rounds > 0 && !progress.substantive && generation <= lastGeneration && !nudgeNow) {
      // 上一轮没换来新回答（账本没变）：按条目自己的节奏再判一次，而不是一律等 25 分钟。
      // 25 分钟那条是给「夜里批量方向任务」留的，用在 fast 条目上体验极差（2026-11-05 望月指出）。
      // f-558：闸门对超焦也生效 —— 原来这里的 `!isSuperItem` 让超焦不看自己排的下一轮时间，
      // 于是同一分钟内两次 tick 都判空转、idle 秒涨（实测 f-555：19:59:00 idle=2 → 19:59:01 idle=3
      // → 20:00:00 idle=4 → 20:00:01 idle=5），f-549 排的退避因此形同虚设。
      // 超焦的 autoNextAt 本来就只 10 秒，去掉豁免仍是「零等待」，但不会重复记账。
      if (Number(run.autoNextAt || 0) > now) continue;
      const sentAt = Number(run.autoSentAt || 0);
      const noAnswerWaitMs = isSuperItem ? 0 : isFastAuto(item) ? Math.max(30000, gapOf(item)) : 25 * 60 * 1000;
      if (!sentAt || now - sentAt <= noAnswerWaitMs) continue;
      const idle = Number(run.autoIdle || 0) + 1;
      // f-538：这一轮排下一次的间隔 —— 空转要指数退避（1x → 2x → 4x → 8x，封顶 60 分钟）。
      // f-549：超焦有优先权、没有免疫权 —— idle<3 仍按 SUPER_TICK_GAP_MS 快推，idle≥3 起
      // 跟普通条目用同一把尺子退避（实测 f-539 被 10 秒一轮连烧 16 次、空转样本占满）。
      const superGapMs = isSuperItem && idle >= 3 ? Math.max(SUPER_TICK_GAP_MS, backoffOf(item, idle)) : SUPER_TICK_GAP_MS;
      const nextGapMs = isSuperItem ? superGapMs : backoffOf(item, idle);
      // f-620：先判「会话是不是被换过」—— 换绑/轮换后新会话的序号从小值重数，
      // 把「换了会话」读成「没扫描」会让人永远看不见真因（实测 f-560：8133 vs 377）。
      // 声明在 waste 块外：下面的 runs 写入也要用（把扫描基线跟到新会话）。
      const runSessionId = textOf(run.autoSessionId);
      const sessionSwitched = Boolean(runSessionId) && textOf(item.sessionId) !== runSessionId;
      // 浪费台账（f-375）：这一轮没推进 → 记一笔「花了但没用」，供 sched-report 算产出率。
      // f-489：连「是谁、哪一类」一起记（只记样本，不做任何限制），否则 62% 的有效率无从下手。
      if (board.sched && typeof board.sched === 'object') {
        const lastNoteAt = Array.isArray(item.notes) && item.notes.length
          ? Number(item.notes[item.notes.length - 1].at || 0)
          : 0;
        // f-619：空转要归因 —— 只记 no-write 看不出「为什么没产出」，于是每轮只能靠猜挑下一刀。
        // 三档全部来自当场可查的事实（会话是否存在、派发后会话有没有新活动），不写推测。
        // f-688：归因只描述**事实**，不写「正常/不算缺陷」这类评价（前两版就栽在这上面：
        // 先叫 no-session、后叫 human-session，逐条核对 directions[].hostSessionId 才发现
        // 12/12 其实是方向宿主会话 —— 机机车道自己的会话，不是人的对话）。
        const whyNoop = (() => {
          if (sessionSwitched) return 'session-switched';
          const sid = textOf(item.sessionId);
          if (!sid) return 'no-session';
          const sessionsMap =
            board.sched && board.sched.machineSessions && typeof board.sched.machineSessions === 'object'
              ? board.sched.machineSessions
              : {};
          const session = sessionsMap[sid] && typeof sessionsMap[sid] === 'object' ? sessionsMap[sid] : null;
          const sessionAt = session ? Number(session.at || 0) : 0;
          const sentAtMs = Number(run.autoSentAt || 0);
          if (session) {
            // 插件自己建的机机会话：派发后它又活跃过 = 说了话但账本没改；否则多半还在跑上一轮。
            return sessionAt && sentAtMs && sessionAt > sentAtMs ? 'session-silent' : 'machine-busy';
          }
          // 不在 machineSessions：先认「方向宿主会话」（机机车道），它不等于人的对话。
          const hosts = new Set(
            (Array.isArray(board.directions) ? board.directions : [])
              .map((dir) => textOf(dir && dir.hostSessionId))
              .filter(Boolean),
          );
          return hosts.has(sid) ? 'direction-host' : 'human-chat';
        })();
        // f-758：**会话还在跑 ≠ 空转**。原来只认「账本没变 = 空转」，于是十几分钟的长任务
        // （audit + build + 部署）会被自己的退避掐断：idle 一路涨到 5 就被停。
        // 判据用当场可查的事实：该会话最近 5 分钟内有过活动 → 视为在跑，不下调 idle、不记空转，
        // 60 秒后再探一次（不奖励也不惩罚）。
        const busySid = textOf(item.sessionId);
        const busyMap =
          board.sched && board.sched.machineSessions && typeof board.sched.machineSessions === 'object'
            ? board.sched.machineSessions
            : {};
        const busySession = busySid && busyMap[busySid] && typeof busyMap[busySid] === 'object' ? busyMap[busySid] : null;
        const busyAt = busySession ? Number(busySession.at || 0) : 0;
        if (busyAt && now - busyAt < 5 * 60 * 1000) {
          runs[item.id] = { ...run, autoNextAt: now + 60 * 1000, autoBusyAt: busyAt };
          machineDirty = true;
          const lastBusyLog = Number((board.sched && board.sched.busyLogAt) || 0);
          if (now - lastBusyLog >= 10 * 60 * 1000) {
            logAction(board, 'scheduler', 'machine-busy-recheck', {
              itemId: item.id,
              lastSessionAt: busyAt,
              idleKept: Number(run.autoIdle || 0),
              recheckInSec: 60,
            });
            if (board.sched) board.sched.busyLogAt = now;
          }
          continue;
        }
        board.sched.waste = pushWasteNoop(board.sched.waste, {
          itemId: item.id,
          at: now,
          why: whyNoop,
          // 只按能观测到的事实分类：扫描序号没跟上 = no-scan；账本被改但只改了 note = note-only；
          // 连 note 都没写 = no-write（f-563 新增 note-only，否则「只写 note」会把自己洗白成有进展）。
          // f-620：换了会话时序号回落不是「没扫描」，所以这一档永远不判 no-scan。
          kind: !sessionSwitched && generation < lastGeneration ? 'no-scan' : noteOnly ? 'note-only' : 'no-write',
          idle,
          // f-549：超焦也进浪费台账时标出来，报告里能单独看见「超焦占了几个空转样本」。
          super: isSuperItem,
          sentAgoMin: sentAt ? Math.round((now - sentAt) / 60000) : 0,
          noteAgoMin: lastNoteAt ? Math.round((now - lastNoteAt) / 60000) : -1,
          // f-538：这一轮排的下次间隔（分钟）——「到底退没退」一眼可查。
          nextInMin: Math.round(nextGapMs / 60000),
        });
      }
      // 超级焦点连发时也记「下一轮时间」，但它只防同一 tick 内重复派（不是冷静期）。
      // f-620：换了会话就把扫描基线跟过去（autoGeneration 重新对齐 + 记新会话 id），
      // 否则新会话的序号永远比旧基线小，no-scan 会一直判下去；idle 不动（这不代表有进展）。
      runs[item.id] = {
        ...run,
        autoIdle: idle,
        autoNextAt: now + nextGapMs,
        ...(sessionSwitched ? { autoGeneration: generation, autoSessionId: textOf(item.sessionId) } : {}),
      };
      if (sessionSwitched) {
        logAction(board, 'scheduler', 'auto-session-switched', {
          itemId: item.id,
          from: runSessionId.slice(0, 36),
          to: textOf(item.sessionId).slice(0, 36),
          generation,
        });
      }
      machineDirty = true;
      if (isSuperItem && idle >= 3) {
        logAction(board, 'scheduler', 'super-focus-backoff', {
          itemId: item.id,
          idle,
          fromSec: Math.round(SUPER_TICK_GAP_MS / 1000),
          toMin: Math.round(nextGapMs / 60000),
        });
      }
      if (idle >= AUTO_IDLE_STOP) {
        // f-546：超焦不许被自己的刹车停死 —— 5~9 轮改成「换路子」（idle 归零 + 退避 + 留痕），
        // 只有到 SUPER_IDLE_STOP(10) 才停，且停时标 stall=machine 说明「换不出结果」。
        const decision = idleStopDecision(isSuperItem, idle);
        if (decision.stop) {
          item.status = 'blocked';
          item.next = isSuperItem
            ? `超焦连 ${idle} 轮换不出结果（换通道 / 换会话 / 换参数都试过）：需要人换口径或补信息，别再空转。`
            : `机器连续 ${idle} 轮没推进（上一轮没带来新回答）。可能是它认为做完了但没 focus close —— 去「看全貌」核一下再决定收尾还是继续。`;
          if (isSuperItem) {
            item.stall = {
              owner: 'machine',
              note: `超焦连 ${idle} 轮无产出：机器能换的通道/会话/参数都换过，需要人换口径或补信息`,
            };
          }
          item.updatedAt = now;
          logAction(board, 'scheduler', 'auto-idle-stop', { itemId: item.id, idle, super: isSuperItem });
        } else if (decision.switchRoute) {
          const switchGapMs = backoffOf(item, idle);
          // f-634：以前这里**只把 item.next 改成一句话**，派发参数一个没动 —— 文案说「换通道」，
          // 下一轮还是同一个会话、同一份参数（实测 f-560×16 / f-626×9 在 idle≥3 上反复）。
          // 现在至少换一个可观测的参数：机器自己建的会话交还给 autoTargetSession 重选；
          // 人的会话（被机机借用的）不动 —— 那是人正在跑的线程，机器无权把它从条目上摘掉。
          const oldSessionId = textOf(item.sessionId);
          const machineSessionsNow =
            board.sched && board.sched.machineSessions && typeof board.sched.machineSessions === 'object'
              ? board.sched.machineSessions
              : {};
          const machineOwned = Boolean(oldSessionId) && Boolean(machineSessionsNow[oldSessionId]);
          let switched = 'none';
          if (machineOwned) {
            item.sessionId = '';
            item.sendSessionId = '';
            switched = 'session';
          }
          runs[item.id] = {
            ...(runs[item.id] || run),
            autoIdle: Math.max(Number(run.autoIdle || 0), idle),
            autoNextAt: now + switchGapMs,
            // 换了什么要能被下一轮与报告读到（不写进 run 就等于没换）。
            ...(machineOwned
              ? {
                  autoPrevSessionId: oldSessionId,
                  autoSessionId: '',
                  autoGeneration: 0, // 让下一轮按新会话的序号重新对齐（f-620 的口径）
                  autoSwitches: Number(run.autoSwitches || 0) + 1,
                }
              : {}),
          };
          item.next = machineOwned
            ? `换一条路子：已把机器会话交还重选（旧会话 ${oldSessionId.slice(0, 18)}…），下一轮换一条通道/会话再推`
            : `换一条路子：这条活在人的会话里跑（${oldSessionId ? `${oldSessionId.slice(0, 18)}…` : '无会话'}），机器不改人的线程 —— 只调退避与参数，下一轮仍由人那条会话推进`;
          item.updatedAt = now;
          logAction(board, 'scheduler', 'super-idle-switch', {
            itemId: item.id,
            idle,
            limit: decision.limit,
            nextInMin: Math.round(switchGapMs / 60000),
            // f-634：把「这轮到底换了什么」写清（session / none），否则日志看不出换路子有没有落地。
            switched,
            prevSessionId: machineOwned ? oldSessionId.slice(0, 36) : '',
          });
          machineDirty = true;
        }
      }
      continue;
    }
    if (pending.has(`${item.id}:auto`)) continue;
    if (!isSuperItem && Number(run.autoNextAt || 0) > now) continue;
    // f-696：别把机机轮次塞进「正排着方向原生活」的会话 —— 两条流共用同一个会话时，
    // 后到的等前者，机机这一轮既没产出、还可能污染方向的上下文（实测 20/20 样本落在方向宿主会话）。
    // 注意：这里只拦「有未发出的 direction job 指向它」的会话，不拦「这个会话存在」。
    if (textOf(item.sessionId) && directionBusySessions.has(textOf(item.sessionId))) {
      skippedDirectionBusy += 1;
      continue;
    }
    // f-769：同会话在途闸。实测 15:02 当前口径空转 48%，其中 11/20 归因是「机机会话还在跑上一轮」——
    // 也就是派进去时那个会话本来就还在跑，这一轮注定只能写 note。
    // 判据只用账本事实：同会话里已有 autoSentAt 在窗口内的派发，且 generation 没前进（上一轮还没回）。
    {
      const sidNow = textOf(item.sessionId) || textOf(item.sendSessionId);
      if (sidNow) {
        // f-774：先记「评估过」——否则「闸没跑到」与「闸跑了但没对象」在面板上一样（f-703 的老坑）。
        sessionInflightChecked += 1;
        const whyInflight = sessionInflightReason({
          itemId: item.id,
          sessionId: sidNow,
          runs,
          generation,
          items: allItemsForInflight,
          now,
          windowMs: SESSION_INFLIGHT_MS,
        });
        if (whyInflight) {
          skippedSessionInflight += 1;
          sessionInflightSeen.add(sidNow);
          if (run.autoStuck !== `session-inflight:${whyInflight}`) {
            runs[item.id] = { ...run, autoStuck: `session-inflight:${whyInflight}` };
            logAction(board, 'scheduler', 'auto-session-inflight', { itemId: item.id, reason: whyInflight });
          }
          continue;
        }
      }
    }
    // 人提的条目可能还没有会话归属：先落到它那条大方向自己的会话（机器车道，不是人的对话）。
    if (!textOf(item.sessionId) && textOf(item.directionId)) {
      const ownerDir = normalizeDirections(board.directions).find((entry) => entry.id === textOf(item.directionId));
      if (ownerDir && textOf(ownerDir.hostSessionId)) {
        item.sessionId = textOf(ownerDir.hostSessionId);
        item.updatedAt = now;
      }
    }
    let state = loopState(item, now);
    if (!state.ok && state.code === 'waiting' && !textOf(item.sessionId) && textOf(item.directionId)) {
      // 还没建会话不算「卡住」：hostDispatch 会按这条大方向的工作空间给它建一个。
      state = { ok: true, code: 'ok', why: '会话待创建（宿主会建）' };
    }
    if (!state.ok) {
      // 卡在授权 / 拍板 / 复核：机器不硬发，但也不进人的待办 —— 在「机机」页写清为什么停。
      if (run.autoStuck !== state.code) {
        runs[item.id] = { ...run, autoStuck: state.code };
        logAction(board, 'scheduler', 'auto-stuck', { itemId: item.id, code: state.code, why: state.why.slice(0, 80) });
      }
      continue;
    }
    // f-483：同目标串行。安全闸，不是冷静期 —— 两个 agent 同时改同一个文件会互相覆盖
    // （今天 55 分钟 10 次同文件提交，造成改动被 add -A 带走 / 测试被他人改动弄红）。
    const { keys: targets, clash: clashKey } = firstClashingTarget(item, busyTargets);
    if (clashKey) {
      serializedOut += 1;
      logAction(board, 'scheduler', 'auto-serialized', {
        itemId: item.id,
        target: clashKey,
        holder: busyTargets.get(clashKey),
        super: isSuperItem,
      });
      machineDirty = true;
      continue;
    }
    cfg.seq += 1;
    enqueued.push({
      id: `j-${cfg.seq}`,
      itemId: item.id,
      kind: 'auto',
      at: now,
      generation,
      round: rounds + 1,
      title: item.title,
      // 机机也走宿主：浏览器关着同样能推（宿主直接往它那条会话里发下一轮）。
      executor: hostExecEnabled() ? 'host' : 'client',
      priority: isFastAuto(item),
      // f-409：排序依据（d-19 判据④）—— rank 越小越先；why 给 sched-report 直接打印，可核对。
      rank: priority.rank,
      // f-749：陈旧推进出来的这一轮，理由直接写 nudge（报告里一眼看出它不是「有新回答」）。
      why: nudgeNow ? `nudge（静默 ${Math.round((now - Math.max(Number(run.autoSentAt || 0), Number(item.updatedAt || 0))) / 60000)} 分钟，已 nudge ${Number(run.nudges || 0)} 次）` : priority.why,
      stallMin: Math.round(priority.stallMs / 60000),
      // f-483：这条 job 占住的目标键，供本 tick 与下一轮在途判断用。
      targets,
      // f-335：记下排队那一刻条目的 updatedAt；发车前如果它变大了（被改过/收尾），这轮就不发。
      itemUpdatedAt: Number(item.updatedAt || 0),
    });
    for (const key of targets) busyTargets.set(key, item.id);
    autoQueued += 1;
    // f-698：把这一轮的归属记下来（id/rank/why/sid），否则报告只能说「派了 N 轮」而说不出派给谁。
    // sid 截 36 字符：完整 sessionId 是 uuid，8 条 × 全文会把动作日志撑胖，而辨识只需要前缀。
    queuedDetail.push({
      id: textOf(item.id),
      rank: priority.rank,
      why: textOf(priority.why).slice(0, 40),
      sid: textOf(item.sessionId).slice(0, 36),
    });
    if (looksLikeDeploy(item)) deployQueued += 1;
    machineSent.push(now);
    runs[item.id] = {
      ...run,
      autoRounds: rounds + 1,
      autoGeneration: generation,
      autoSentAt: now,
      // f-538：真正派出一轮 = 有产出机会，空转代次清零（否则 idle 会跨「有产出」的轮次累积，
      // 最后在明明一直在干活时被误判成「连续 5 轮没推进」而停掉）。
      // f-605：但「可派」不只一种原因 —— 扫描代次前进（会话又说了话）也会走到这里，那不算实质进展。
      // 只在 substantive 时清零，否则保留，否则 f-576 那种 idle 3→1→2→1 打转永远升不到 4。
      autoIdle: progress.substantive || rounds === 0 ? 0 : Number(run.autoIdle || 0),
      // f-749：nudge 计数 —— 连续 3 次 nudge 仍无产出就回退到正常退避（staleNudgeEligible 里判）。
      nudges: progress.substantive ? 0 : Number(run.nudges || 0) + (nudgeNow ? 1 : 0),
      // 超级焦点零等待：下一轮就在下一次 tick（10 秒后探），别的条目按自己的节奏。
      autoNextAt: now + (isSuperItem ? SUPER_TICK_GAP_MS : gapOf(item)),
      autoUpdatedAt: Number(item.updatedAt || 0),
      // f-563：派车时存下「实质指纹」，下一轮用它判断这一轮到底有没有让活往前走
      // （只写 note 不算 —— updatedAt 会被 note 刷新，那是假进展）。
      autoSig: itemSubstanceSig(item),
      // f-620：记下这轮是派给哪个会话的 —— 会话被换绑/轮换后，新会话的扫描序号会从小值重新数，
      // 跟 autoGeneration 一比就会被误读成「没扫描」（实测 f-560：8133 vs 377，从此每轮都记 no-scan）。
      autoSessionId: textOf(item.sessionId),
      autoStuck: '',
      lastKind: 'auto',
    };
    machineDirty = true;
  }
  // f-696：本 tick 因「该会话正排着方向原生活」而没派的条数（不算空转，报告里能看到）。
  if (skippedDirectionBusy && board.sched && typeof board.sched === 'object') {
    board.sched.directionBusySkipped = Number((board.sched.directionBusySkipped || 0) + skippedDirectionBusy);
    board.sched.directionBusyAt = now;
    machineDirty = true;
  }
  // f-769：本 tick 因「该会话还有上一轮在跑」而没派的条数（报告里与「方向忙」分开看）。
  if (board.sched && typeof board.sched === 'object') {
    if (skippedSessionInflight) {
      board.sched.sessionInflightSkipped = Number((board.sched.sessionInflightSkipped || 0) + skippedSessionInflight);
      board.sched.sessionInflightAt = now;
      machineDirty = true;
    }
    if (sessionInflightSeen.size) {
      board.sched.sessionInflightSeen = sessionInflightSeen.size;
      board.sched.sessionInflightSeenAt = now;
      machineDirty = true;
    }
    // f-774：本 tick 评估了几条带会话的候选 —— 让「零跳过」可解释。
    if (sessionInflightChecked) {
      board.sched.sessionInflightChecked = sessionInflightChecked;
      board.sched.sessionInflightCheckedAt = now;
      machineDirty = true;
    }
  }
  // f-483：本 tick 因「同目标正在被改」跳过的条数（报告里能看到，不算空转）。
  if (serializedOut && board.sched && typeof board.sched === 'object') {
    board.sched.serializedSkipped = Number((board.sched.serializedSkipped || 0) + serializedOut);
    board.sched.serializedAt = now;
    machineDirty = true;
  }
  if (autoQueued) {
    autoDay.count += autoQueued;
    // 浪费台账分母：派出去的轮次总数（分子是上面分支里的 noop）。
    if (board.sched && typeof board.sched === 'object') {
      board.sched.waste = {
        ...(board.sched.waste && typeof board.sched.waste === 'object' ? board.sched.waste : {}),
        rounds: Number((board.sched.waste && board.sched.waste.rounds) || 0) + autoQueued,
      };
    }
    // f-698：payload 带上「派了谁」。老账本里的动作只有 {count,day}，读取方必须兼容
    // （dispatchAttributionWithinHour 把它们记成 legacyRounds，不当成「派给了谁」）。
    logAction(board, 'scheduler', 'auto-queued', {
      count: autoQueued,
      day: autoDay.count,
      items: queuedDetail.slice(0, 8),
    });
  }

  const saveSched = (extra) => {
    // 跨天就重算一份大方向汇报，落盘给晨报和面板用（一天算一次，别每 tick 都算）。
    if (board.dirBriefDay !== localDayKey(now)) {
      board.dirBrief = directionReport(board, now);
      board.dirBriefDay = localDayKey(now);
    }
    // f-60：整份覆盖前先跟磁盘对一次「只增不减」的计数，别把别人刚写的代次/预算盖回旧值。
    const merged = mergeSchedFromDisk({ seen, autoDay, lastDirectionAt });
    // 方向发现 / 原生任务对账这几个键不在 schedCfg 里，必须显式带过去，否则 every tick 被 {...cfg} 抹掉。
    const live = board.sched && typeof board.sched === 'object' ? board.sched : {};
    // f-407：live 打底（未知键保底保留）→ cfg 覆盖 → 本轮现算的字段最后覆盖。
    // 以前这里是纯白名单重建，waste/doctorAt/machineQuietAt 每次保存都被丢掉。
    board.sched = schedSnapshot(live, cfg, {
      seen: merged.seen,
      scan: scan.scan,
      runs,
      jobs: [...cfg.jobs, ...enqueued],
      scanAt: needScan ? now : scanAt,
      autoDay: merged.autoDay,
      autoAt: autoReport ? now : autoAt,
      lastDirectionAt: merged.lastDirectionAt,
      // f-503：专用会话 id 显式带过去（理由见 mergeSchedFromDisk 里同名那段注释）。
      superSessionId: merged.superSessionId || '',
      superSessionAt: merged.superSessionAt || 0,
      superSessionCwd: merged.superSessionCwd || '',
      // f-629：轮换记录显式带过去（live 打底也会保留，但写明白，免得下次重构又漏）。
      superRetired: Array.isArray(merged.superRetired) ? merged.superRetired : [],
      unmatched: Array.isArray(live.unmatched) ? live.unmatched : [],
      discoverCursor: Number(live.discoverCursor || 0),
      lastDiscoverAt: Number(live.lastDiscoverAt || 0),
      nativeCheckAt: Number(live.nativeCheckAt || 0),
      // 用本轮循环里的本地数组，别读 live.machineSent（那是进循环前的老快照，push 进去的不在里面）
      machineSent: machineSent.slice(-200),
      dirAutoAccept: live.dirAutoAccept !== false,
      // 用这一轮刚算出来的截流进度（cfg.intake 是 tick 开始时的旧值）。
      intake: (intake && intake.state) || (board.sched && board.sched.intake) || null,
      ...extra,
    });
    saveBoard(board);
  };

  if (!cfg.enabled) {
    saveSched({ lastTick: now });
    return {
      enqueued: dir.jobs.length + enqueued.length,
      jobs: [...dir.jobs, ...enqueued],
      mode: cfg.mode,
      skipped: '调度已暂停',
    };
  }
  // 不着急：没到下一次盘点就不做「人的那部分」（白天 5 分钟一次、夜里 1 小时一次）。
  // 但机机车道与大方向照走 —— 它们不该被人机协同的节奏绑住。
  if (now - cfg.lastTick < cfg.tickSec * 1000) {
    const lastMode = textOf((board.sched && board.sched.lastMode) || '');
    const modeChanged = Boolean(lastMode) && lastMode !== cfg.mode;
    if (modeChanged) logAction(board, 'scheduler', 'mode-change', { from: lastMode, to: cfg.mode });
    if (modeChanged || !lastMode || enqueued.length || dir.jobs.length || needScan || autoReport || machineDirty) {
      saveSched({ lastTick: cfg.lastTick, lastMode: cfg.mode });
    }
    return {
      enqueued: dir.jobs.length + enqueued.length,
      jobs: [...dir.jobs, ...enqueued],
      mode: cfg.mode,
      skipped: `未到盘点时间（每 ${cfg.tickSec}s）`,
    };
  }

  const dormantDays = 14;
  for (const item of open) {
    // 机机条目在上一段单独处理完了，别在这里被「重新判断 / 发送」再排一次。
    if (item.lane === 'auto') continue;
    // f-53：人车道的预算只该按「人的活」算。原来拿整条队列的长度比 maxPerTick，
    // 机机/大方向的 job 一多（机机一轮就能排 2 条、队列上限 4 条），人这边的重新判断/发送
    // 就被 break 掉 —— 现象是「队列明明有货，人的活却一直排不进去」。
    const isHumanJob = (job) => job && (job.kind === 'rejudge' || job.kind === 'send');
    const humanQueued = cfg.jobs.filter(isHumanJob).length + enqueued.filter(isHumanJob).length;
    if (humanQueued >= cfg.maxPerTick) break;
    // 隔离太久没动静的：不参与自动调度（人仍能在面板上手动点）
    if (now - Number(item.updatedAt || item.createdAt || 0) > dormantDays * 24 * 60 * 60 * 1000) continue;
    const run = runs[item.id] || { at: [], lastKind: '', lastGeneration: 0, lastResult: '', nextAt: 0 };
    // 冷静期：这段时间里不花 token 去重新判断 / 发送
    if (Number(run.nextAt || 0) > now) continue;
    const recent = runsWithinHour(run, now);
    if (recent.length >= cfg.maxPerHour) continue;
    const judgedAt = Number(item.lastJudgeAt || 0);
    const coolUntil = now + cfg.minGapMin * 60 * 1000;
    // 1) 只认「新增的 AI 回答」：这条回答命中了本条目（关键词够分），才排「重新判断」。
    //    v0.60 及以前是「对话文件一动就整条对话的焦点全排」，太轻易（2026-11-04 改）。
    //    去重靠「回答序号」：同一条回答只排一次；插件自己催出来的回答在扫描阶段就被排除。
    const mark = seen[item.id];
    const generation = Number(mark && mark.seq ? mark.seq : 0);
    if (
      mark &&
      mark.matched &&
      generation > Number(run.lastGeneration || 0) &&
      Number(mark.at || 0) > judgedAt
    ) {
      if (pending.has(`${item.id}:rejudge`)) continue;
      cfg.seq += 1;
      enqueued.push({
        id: `j-${cfg.seq}`,
        itemId: item.id,
        kind: 'rejudge',
        at: now,
        generation,
        title: item.title,
        hits: Array.isArray(mark.hits) ? mark.hits.slice(0, 6) : [],
        score: Number(mark.score || 0),
      });
      runs[item.id] = { ...run, nextAt: coolUntil, lastSentAt: now, lastSentGeneration: generation };

      continue;
    }
    // 1.5) 问过了、它也回了，但账本一个字没动 —— 补一次受限追问（同日最多 2 次）。
    //      没有这段时：序号一前进，「无回答分支」就不再跑，条目会静默停在原地（f-6 就停了一小时）。
    {
      const askedAt = Number(run.lastSentAt || (Array.isArray(run.at) && run.at.length ? run.at[run.at.length - 1] : 0) || 0);
      const answered = Number((mark && mark.seq) || 0) > Number(run.lastSentGeneration || 0);
      const boardMoved = askedAt > 0 && Number(item.updatedAt || 0) > askedAt;
      if (run.lastKind === 'rejudge' && askedAt > 0 && answered && !boardMoved) {
        const day = new Date(now).toISOString().slice(0, 10);
        const fu = run.followUps && run.followUps.day === day ? run.followUps : { day, count: 0 };
        if (fu.count < 2 && !pending.has(`${item.id}:rejudge`)) {
          cfg.seq += 1;
          enqueued.push({ id: `j-${cfg.seq}`, itemId: item.id, kind: 'rejudge', at: now, generation: Number(mark.seq || 0), title: item.title, followUp: true });
          runs[item.id] = { ...run, nextAt: coolUntil, lastSentAt: now, lastSentGeneration: Number(mark.seq || 0), followUps: { day, count: fu.count + 1 } };
          logAction(board, 'scheduler', 'followup-queued', { itemId: item.id, count: fu.count + 1 });
          continue;
        }
      }
    }
    // 2) 重新判断过、账本说这条能推进 → 该发送（同一条回答只一次）
    if (cfg.cascade && judgedAt && run.lastKind === 'rejudge' && run.lastGeneration === generation) {
      const loop = item.loop && item.loop.ok;
      if (!loop) continue;
      if (pending.has(`${item.id}:send`)) continue;
      cfg.seq += 1;
      enqueued.push({ id: `j-${cfg.seq}`, itemId: item.id, kind: 'send', at: now, generation, title: item.title });
      runs[item.id] = { ...run, nextAt: coolUntil };
    }
  }
  // f-129：心跳别把证据冲掉。只在「有产出 / 心跳到期 / 第一次」时写，其余跳过。
  // 10 分钟保底是为了面板与排障仍能确认「调度还活着」，同时一天最多 144 条。
  const TICK_LOG_MIN_GAP_MS = 10 * 60 * 1000;
  let lastTickLogAt = 0;
  {
    const log = Array.isArray(board.actions) ? board.actions : [];
    for (let i = log.length - 1; i >= 0; i -= 1) {
      if (log[i] && log[i].type === 'tick') {
        lastTickLogAt = Number(log[i].at || 0);
        break;
      }
    }
  }
  // f-169：排队本身已经有 auto-queued / direction-queued / host-* 这些条目在记，
  // 再为「这一轮排了 job」写一条 tick 等于同一件事记两遍（实测 39 条 tick/小时全部是
  // enqueued>0 触发的，占日志 13%）。tick 只留「真的来了新回答」这一种产出信号。
  const tickProduced = scan.matched.length > 0;
  const tickDue = !lastTickLogAt || now - lastTickLogAt >= TICK_LOG_MIN_GAP_MS;
  if (tickProduced || tickDue) {
    logAction(board, 'scheduler', 'tick', {
      // 记「盘点时刻」而不是「落盘时刻」：心跳判定与它同源，单测才能用固定时钟复现。
      // logAction 默认 at=Date.now()，这里显式覆盖（默认参数 now 在生产里就是 Date.now()）。
      at: now,
      mode: cfg.mode,
      enqueued: enqueued.length + dir.jobs.length,
      matched: scan.matched.map((hit) => `${hit.itemId}#${hit.seq}(${hit.score})`),
      jobs: enqueued.map((job) => `${job.id}:${job.kind}:${job.itemId}`),
      // 被心跳保底触发的标一下，回查时一眼分得清「真跑出了东西」和「只是还活着」。
      // 第一次（没有历史 tick）不算心跳。
      ...(tickProduced || !lastTickLogAt ? {} : { tickHeartbeat: true }),
    });
  }
  saveSched({ lastTick: now });
  // 排完就派：机器转机器不许等到下一次 tick、更不许等人点「派发」（2026-11-05 望月）。
  // 用 setImmediate 避免和本次 tick 的写盘互相踩；hostDispatch 自己有 hostBusy 锁。
  setImmediate(() => { hostDispatch().catch(() => {}); });

  // 顺手刷新晨报：望月早上打开就能看到夜里发生了什么（主机侧，不依赖浏览器）。
  try {
    writeMorningBrief(board, now);
  } catch {
    /* 晨报失败不影响调度 */
  }
  return {
    enqueued: enqueued.length + dir.jobs.length,
    jobs: [...dir.jobs, ...enqueued],
    mode: cfg.mode,
    scan: scan.scan,
  };
}

/** 客户端执行完回报：清掉 job，记一次 run（含代次，供去重）。 */
/**
 * 调度账本里那几个「不在 schedCfg 里」的顶层键（方向发现素材、原生任务对账计时、自动采纳开关）。
 * 每次 `board.sched = {...cfg}` 都要带上，否则会被静默抹掉 —— 和 f-60 那个坑同形。
 */
function schedExtras(board) {
  const live = board && board.sched && typeof board.sched === 'object' ? board.sched : {};
  return {
    unmatched: Array.isArray(live.unmatched) ? live.unmatched : [],
    discoverCursor: Number(live.discoverCursor || 0),
    lastDiscoverAt: Number(live.lastDiscoverAt || 0),
    nativeCheckAt: Number(live.nativeCheckAt || 0),
    dirAutoAccept: live.dirAutoAccept !== false,
  };
}

/**
 * 一轮到底算不算「发出去了」。
 * done = 宿主直接把提示词推进会话；scheduled = 走宿主原生「自动化任务」投递（durable，同样算发出）。
 * 只认 done 会把所有走 schedule 的轮次记成失败，5 轮后整批机机条目被误判 blocked
 * （2026-11-05 f-48/f-49 就是这样被停掉的）。
 */
function isSentResult(result) {
  const value = textOf(result);
  return value === 'done' || value === 'scheduled';
}

function schedReport(jobId, result, note) {
  const board = loadBoard();
  const cfg = schedCfg(board);
  const job = cfg.jobs.find((entry) => entry.id === jobId);
  if (!job) return { ok: false, reason: 'job 已不在队列' };
  const now = Date.now();
  // 大方向：它没有 item，结果写回那条方向自己的运行记录，别污染 item runs。
  if (job.kind === 'direction') {
    const dirs = normalizeDirections(board.directions);
    const dir = dirs.find((entry) => entry.id === job.directionId);
    if (dir) {
      dir.lastResult = textOf(result) + (textOf(note) ? `:${textOf(note).slice(0, 80)}` : '');
      dir.runs = [
        ...dir.runs,
        { at: now, kind: 'done', result: textOf(result), note: textOf(note).slice(0, 120) },
      ].slice(-20);
      dir.updatedAt = now;
    }
    board.directions = dirs;
    // 兜底：这一轮里新建、却没写 lane:'auto' 的条目，也算大方向派出来的活。
    // （提示词已经要求 agent 显式写 lane，但机器会忘 —— 忘一次不能就掉进人的待办里。）
    const startedAt = Number(job.at || 0);
    const laneSession = textOf((dir && dir.sessionId) || job.sessionId);
    let tagged = 0;
    for (const item of board.items) {
      if (item.lane === 'auto') continue;
      if (!item.createdAt || Number(item.createdAt) < startedAt) continue;
      if (laneSession && textOf(item.sessionId) !== laneSession) continue;
      item.lane = 'auto';
      if (!item.directionId && dir) item.directionId = dir.id;
      tagged += 1;
    }
    if (tagged) logAction(board, 'scheduler', 'auto-tag', { directionId: job.directionId, count: tagged });
    board.sched = { ...cfg, ...schedExtras(board), jobs: cfg.jobs.filter((entry) => entry.id !== jobId) };
    logAction(board, 'scheduler', `direction-${textOf(result) || 'done'}`, {
      directionId: job.directionId,
      note: textOf(note).slice(0, 120),
    });
    // 方向新一轮真的发出去了 → 把上一轮停在 idle 的机器活重新武装一次（f-61）。
    // 必须在上面那行 board.sched = {...} 之后：那一行会把 runs 覆盖回 cfg.runs。
    const revived =
      isSentResult(result) ? reviveIdleStoppedItems(board, job.directionId || (dir && dir.id) || '', now) : [];
    saveBoard(board);
    return { ok: true, direction: dir || null, tagged, revived, mode: cfg.mode };
  }
  // 方向发现那一轮：没有 item，也没有方向运行记录，只需清掉 job 并留一条动作日志。
  if (job.kind === 'discover') {
    board.sched = { ...cfg, ...schedExtras(board), jobs: cfg.jobs.filter((entry) => entry.id !== jobId) };
    logAction(board, 'scheduler', `discover-${textOf(result) || 'done'}`, { note: textOf(note).slice(0, 120) });
    saveBoard(board);
    return { ok: true, mode: cfg.mode };
  }
  // 机机：一轮发完只记「发了第几轮」，不动 autoRounds / autoNextAt（那些是调度器排的）。
  if (job.kind === 'auto') {
    const runsAuto = { ...cfg.runs };
    const prev = runsAuto[job.itemId] || {};
    const ok = isSentResult(result);
    // 超级焦点：一轮跑完立刻排下一轮（零等待）；失败了也只等 2 分钟重试，不当成「冷静期」。
    // f-537：同样走同一个出口 —— 原来读 raw，超焦条目收尾后这里照样把它当超焦排下一轮。
    const superNow = effectiveSuperFocus(board, now);
    const isSuperJob = textOf(superNow && superNow.id) === textOf(job.itemId);
    const idle = ok ? Number(prev.autoIdle || 0) : Number(prev.autoIdle || 0) + 1;
    runsAuto[job.itemId] = {
      ...prev,
      at: [...(Array.isArray(prev.at) ? prev.at : []), now].slice(-20),
      // 每一轮的完整交代：第几轮、什么时候、结果、附注（面板按它画「这台机器干了什么」）。
      log: [
        ...(Array.isArray(prev.log) ? prev.log : []),
        {
          at: now,
          round: Number(job.round || 0),
          result: textOf(result) || 'done',
          note: textOf(note).slice(0, 200),
        },
      ].slice(-20),
      lastKind: 'auto',
      lastGeneration: Number(job.generation || prev.autoGeneration || 0),
      lastResult: textOf(result) + (textOf(note) ? `:${textOf(note).slice(0, 80)}` : ''),
      autoIdle: idle,
      autoNextAt: ok
        ? isSuperJob
          ? now
          : Number(prev.autoNextAt || 0)
        : now + (isSuperJob ? 2 * 60 * 1000 : 30 * 60 * 1000),
    };
    if (!ok && idle >= AUTO_IDLE_STOP) {
      const item = findItem(board, job.itemId);
      if (item) {
        item.status = 'blocked';
        item.next = `机器连续 ${idle} 轮没发出去（${textOf(note) || textOf(result) || '未知原因'}），停下等新的方向或证据`;
        item.updatedAt = now;
      }
    }
    logAction(board, 'scheduler', `auto-${textOf(result) || 'done'}`, {
      itemId: job.itemId,
      round: Number(job.round || 0),
      note: textOf(note).slice(0, 120),
    });
    board.sched = { ...cfg, ...schedExtras(board), runs: runsAuto, jobs: cfg.jobs.filter((entry) => entry.id !== jobId) };
    saveBoard(board);
    return { ok: true, runs: runsAuto[job.itemId], mode: cfg.mode };
  }
  const runs = { ...cfg.runs };
  const run = runs[job.itemId] || { at: [], lastKind: '', lastGeneration: 0, lastResult: '' };
  runs[job.itemId] = {
    at: [...run.at, now].slice(-20),
    lastKind: job.kind,
    lastGeneration: Number(job.generation || 0),
    lastResult: textOf(result) + (textOf(note) ? `:${textOf(note).slice(0, 80)}` : ''),
    nextAt: Number(run.nextAt || 0),
  };
  logAction(board, 'scheduler', job.kind, { itemId: job.itemId, result: textOf(result), note: textOf(note).slice(0, 120) });
  board.sched = { ...cfg, ...schedExtras(board), runs, jobs: cfg.jobs.filter((entry) => entry.id !== jobId) };
  saveBoard(board);
  return { ok: true, runs: runs[job.itemId], mode: cfg.mode };
}

/** 日志接口：?limit=50&item=f-21&actor=human */
async function briefRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const board = loadBoard();
  let file = briefPath();
  try {
    fs.statSync(file);
  } catch {
    file = writeMorningBrief(board);
  }
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return sendJson(res, 200, { at: Date.now(), file: '', text: '晨报还没生成（等下一轮调度）。' });
  }
  if (textOf(new URL(req.url, 'http://127.0.0.1').searchParams.get('format')) === 'text') {
    res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
    res.end(text);
    return;
  }
  return sendJson(res, 200, { at: Date.now(), file: '~/.dsh/focus-board/morning-brief.md', text });
}

async function actionsRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const url = new URL(req.url, 'http://127.0.0.1');
  const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 80));
  const itemId = textOf(url.searchParams.get('item'));
  const actor = textOf(url.searchParams.get('actor'));
  const board = loadBoard();
  let rows = Array.isArray(board.actions) ? board.actions : [];
  if (itemId) rows = rows.filter((row) => row.itemId === itemId);
  if (actor) rows = rows.filter((row) => row.actor === actor);
  return sendJson(res, 200, { total: rows.length, rows: rows.slice(-limit).reverse() });
}

/**
 * f-249：大方向页的「安静窗口」按钮必须把**原生「自动化任务」也一起停掉**——那是一条独立通道，
 * 焦点台 enabled=false 挡不住它（每 45 分钟一次的定时唤醒由宿主调度器投递）。
 *
 * 宿主 schedule 服务的 edit 契约没有正式文档，所以按「能停就行」试三种形状并留痕：
 *   {id, action:'pause'|'resume'} → {id, action:'suspend'|'resume'} → {id, active:!paused}
 * 全失败也不抛：把失败写进 actions（native-paused / native-resumed 里带 failed），
 * 面板上能看到「哪些方向没停住」，不会静默。
 */
async function setNativePaused(paused) {
  const svc = scheduleService();
  if (!svc || typeof svc.edit !== 'function') {
    const board = loadBoard();
    logAction(board, 'machine', 'native-paused', { ok: false, reason: 'no-schedule-service' });
    saveBoard(board);
    return { ok: false, reason: 'no-schedule-service', results: [] };
  }
  const board0 = loadBoard();
  const targets = normalizeDirections(board0.directions).filter((dir) => textOf(dir.nativeScheduleId));
  const results = [];
  for (const dir of targets) {
    const id = textOf(dir.nativeScheduleId);
    const sessionId = textOf(dir.hostSessionId);
    const attempts = paused
      ? [{ id, action: 'pause' }, { id, action: 'suspend' }, { id, active: false }]
      : [{ id, action: 'resume' }, { id, active: true }];
    let ok = false;
    let last = '';
    for (const payload of attempts) {
      try {
        await svc.edit(payload, sessionId || undefined);
        ok = true;
        break;
      } catch (error) {
        last = String((error && (error.message || error.code)) || error).slice(0, 160);
      }
    }
    results.push({ directionId: dir.id, scheduleId: id, ok, error: ok ? '' : last });
  }
  const board = loadBoard();
  logAction(board, 'machine', paused ? 'native-paused' : 'native-resumed', {
    ok: results.every((row) => row.ok),
    count: results.filter((row) => row.ok).length,
    total: results.length,
    failed: results.filter((row) => !row.ok).map((row) => `${row.directionId}:${row.error}`),
  });
  saveBoard(board);
  return { ok: results.every((row) => row.ok), count: results.length, results };
}

/**
 * f-785：因果链的「人工隐藏」入口。
 *
 * 望月 2026-11-08：「由人类直接发起的因果链，其不允许被机器隐藏，需要人类去手动隐藏」。
 * 所以隐藏只有这一个写字口，且只由面板按钮（人点）调用；机器的任何自动清理/缩减都不碰它。
 * 存的是**链根 id**（board.hiddenChains），恢复也就是把 id 摘掉。
 */
async function chainHideRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const root = textOf(body && body.root);
  if (!root) return sendJson(res, 400, { error: 'root 必填（链根条目 id）' });
  const hide = body.hide !== false;
  const board = loadBoard();
  const cur = Array.isArray(board.hiddenChains) ? board.hiddenChains.map((row) => textOf(row)).filter(Boolean) : [];
  board.hiddenChains = hide ? [...new Set([...cur, root])] : cur.filter((id) => id !== root);
  saveBoard(board);
  logAction(board, 'human', hide ? 'chain-hidden' : 'chain-shown', { root });
  saveBoard(board);
  return sendJson(res, 200, { ok: true, hiddenChains: board.hiddenChains });
}

async function schedRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') {
    const board = loadBoard();
    // 客户端执行 direction 任务时要用到这里的目标会话与标题，所以随队列一起下发。
    const cfgNow = schedCfg(board);
    const pending = Array.isArray(board.sched && board.sched.jobs) ? board.sched.jobs.length : 0;
    // f-262：把「方向是否被全关」摊到 /sched 上，面板与 curl 都能一眼看到。
    const dirStall = directionsStalled(board, Date.now());
    return sendJson(res, 200, {
      cfg: cfgNow,
      directions: publicDirections(board),
      directionStall: { paused: dirStall.stalled, active: dirStall.active, enabled: dirStall.enabled },
      // f-250：关门判据——暂停后队列清空才算 drain 完，此时重启/关机不会丢活。
      queue: { pending, drainReady: cfgNow.enabled === false && pending === 0 },
      // f-251：机器车道窗口（默认全天）与「此刻是否在窗口内」，面板与 curl 共用。
      machine: { window: machineWindowOf(cfgNow), inWindow: inMachineWindow(Date.now(), cfgNow) },
      // f-734：截流丢下的人话（24h 池）——面板「未收编」小节只读渲染它。
      // 只读、不提供收编按钮：收编要么是当轮 AI 的 focus open，要么是方向发现，面板不代劳。
      unclaimed: (() => {
        const pool = unmatchedPool(board, Date.now());
        return {
          poolTotal: Array.isArray(board.sched && board.sched.unmatched) ? board.sched.unmatched.length : 0,
          windowRows: pool.length,
          openRows: pool.filter((row) => !row.carried).length,
          threshold: UNCLAIMED_ALERT_COUNT,
          rows: pool.slice(-20).reverse().map((row) => ({ at: row.at, text: row.text.slice(0, 240), carried: row.carried })),
        };
      })(),
    });
  }
  let body = {};
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  if (body && body.report) {
    const result = textOf(body.result) || 'done';
    return sendJson(res, 200, schedReport(textOf(body.jobId), result, body.note));
  }
  if (body && body.nativeDiag) {
    // 原生「自动化任务」服务长什么样：有没有拿到、有没有 catalog、能看到几条。
    // 为什么要有：f-180 一整个「投递回写」都挂在 svc.catalog() 上，服务形状一变就整段静默失效。
    const svc = scheduleService();
    const keys = svc && typeof svc === 'object' ? Object.keys(svc).slice(0, 40) : [];
    let catalogOk = false;
    let rowCount = 0;
    let errorText = '';
    try {
      if (svc && typeof svc.catalog === 'function') {
        const rows = await svc.catalog();
        catalogOk = true;
        rowCount = Array.isArray(rows) ? rows.length : 0;
      }
    } catch (error) {
      errorText = String((error && (error.message || error.code)) || error).slice(0, 200);
    }
    const store = readScheduleStore();
    const storeRows = store && store.tables && store.tables.tasks && typeof store.tables.tasks === 'object'
      ? Object.keys(store.tables.tasks).length
      : 0;
    const stale = store ? selectStaleItemTasks(store, Date.now(), { limit: 20 }) : [];
    return sendJson(res, 200, {
      nativeDiag: {
        hasService: Boolean(svc),
        serviceKeys: keys,
        hasCatalog: Boolean(svc && typeof svc.catalog === 'function'),
        hasCreate: Boolean(svc && typeof svc.create === 'function'),
        hasEdit: Boolean(svc && typeof svc.edit === 'function'),
        hasDelete: Boolean(svc && typeof svc.delete === 'function'),
        catalogOk,
        catalogRows: rowCount,
        catalogError: errorText,
        storeRows,
        staleSelected: stale.length,
        staleSample: stale.slice(0, 3).map((row) => row.title),
      },
    });
  }
  if (body && body.nativeSweep) {
    // 手动触发一次清理（正常是每小时自动一次）——用来验证「选择器 + 真删」这条链是不是通的。
    const svc = scheduleService();
    const boardNow = loadBoard();
    const swept = await sweepStaleNativeTasks(svc, boardNow, Date.now());
    const storeAfter = readScheduleStore();
    const rowsAfter = storeAfter && storeAfter.tables && storeAfter.tables.tasks
      ? Object.keys(storeAfter.tables.tasks).length
      : 0;
    return sendJson(res, 200, { nativeSweep: { ...swept, storeRowsAfter: rowsAfter } });
  }
  if (body && body.fanoutAuto) {
    const request = body.fanoutAuto && typeof body.fanoutAuto === 'object' ? body.fanoutAuto : {};
    const boardNow = loadBoard();
    const item = boardNow.items.find((entry) => entry.id === textOf(request.itemId));
    if (!item) return sendJson(res, 400, { error: 'unknown item', itemId: textOf(request.itemId) });
    const fanout = await dispatchItemFanout(boardNow, item);
    return sendJson(res, 200, {
      fanoutAuto: {
        itemId: item.id,
        okCount: fanout.okCount,
        reason: fanout.reason || '',
        conflicts: fanout.conflicts || [],
        undeclared: fanout.undeclared || [],
        dispatched: fanout.dispatched,
      },
    });
  }
  if (body && body.setFanout) {
    const request = body.setFanout && typeof body.setFanout === 'object' ? body.setFanout : {};
    const boardNow = loadBoard();
    const item = boardNow.items.find((entry) => entry.id === textOf(request.itemId));
    if (!item) return sendJson(res, 400, { error: 'unknown item', itemId: textOf(request.itemId) });
    const tasks = (Array.isArray(request.tasks) ? request.tasks : [])
      .filter((task) => task && textOf(task.task))
      .slice(0, SUBAGENT_MAX_PER_PARENT)
      .map((task) => ({
        kind: textOf(task.kind) || 'probe',
        task: textOf(task.task).slice(0, 600),
        files: (Array.isArray(task.files) ? task.files : []).map((entry) => textOf(entry)).filter(Boolean).slice(0, 20),
      }));
    item.fanout = tasks;
    item.updatedAt = Date.now();
    saveBoard(boardNow);
    logAction(loadBoard(), 'machine', 'fanout-queued-for-auto', { itemId: item.id, count: tasks.length });
    return sendJson(res, 200, { itemId: item.id, fanout: tasks });
  }
  if (body && body.fanout) {
    const request = body.fanout && typeof body.fanout === 'object' ? body.fanout : {};
    const boardNow = loadBoard();
    const item = boardNow.items.find((entry) => entry.id === textOf(request.itemId));
    if (!item) return sendJson(res, 400, { error: 'unknown item', itemId: textOf(request.itemId) });
    const parentSessionId = textOf(request.parentSessionId) || textOf(item.sessionId);
    const tasks = Array.isArray(request.tasks) ? request.tasks.slice(0, SUBAGENT_MAX_PER_PARENT) : [];
    if (!tasks.length) return sendJson(res, 400, { error: 'tasks 不能为空' });
    const dispatched = [];
    for (const task of tasks) {
      const result = await dispatchSubagent({
        parentSessionId,
        item,
        kind: textOf(task && task.kind) || 'probe',
        task: textOf(task && task.task),
        cwd: textOf(request.cwd),
      });
      dispatched.push(result);
    }
    return sendJson(res, 200, { fanout: { itemId: item.id, parentSessionId, dispatched } });
  }
  if (body && body.collectSubagents === true) {
    const changed = await collectSubagentResults(Date.now());
    return sendJson(res, 200, { collected: changed, subagents: (loadBoard().sched || {}).subagents || {} });
  }
  if (body && body.relabelMachineSessions === true) {
    const controller = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('sessionController') : null;
    return sendJson(res, 200, { relabel: await relabelMachineSessions(controller) });
  }
  if (body && body.releaseHumanSessions === true) {
    const controller = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('sessionController') : null;
    return sendJson(res, 200, { release: await releaseHumanSessions(controller) });
  }
  if (body && body.tick === true) return sendJson(res, 200, { tick: schedTick(), cfg: schedCfg(loadBoard()) });
  // 立刻让宿主跑一次「该由主机发的大方向」（不用等 60 秒那一跳，也方便自测）。
  if (body && body.dispatch === true) {
    const result = await hostDispatch();
    return sendJson(res, 200, { dispatch: result, cfg: schedCfg(loadBoard()) });
  }
  // 手动扫一次「新增回答 → 命中焦点」（只读探测，不看节奏限制，不产出 job）。
  if (body && body.scan === true) {
    const fresh = loadBoard();
    const live = fresh.items.filter((item) => isOpen(item));
    const result = scanAnswers(fresh, live, Date.now());
    saveBoard(fresh);
    return sendJson(res, 200, { scan: result.scan, matched: result.matched, seen: result.seen });
  }
  const board = loadBoard();
  const cfg = schedCfg(board);
  const overrides = { ...(cfg.overrides || {}) };
  for (const key of ['tickSec', 'minGapMin', 'maxPerHour', 'maxPerTick']) {
    if (body[key] !== undefined) overrides[key] = Number(body[key]);
  }
  // f-407：同一类坑的第二处 —— 这里原来也是纯白名单重建，保存一次配置就把
  // waste / doctorAt / machineQuietAt 抹掉。改用 schedSnapshot 保底。
  board.sched = schedSnapshot(board.sched, cfg, {
    overrides,
    enabled: body.enabled !== undefined ? Boolean(body.enabled) : cfg.enabled,
    cascade: body.cascade !== undefined ? Boolean(body.cascade) : cfg.cascade,
  });
  logAction(board, 'human', 'sched-config', { enabled: board.sched.enabled, overrides: Object.keys(overrides) });
  saveBoard(board);
  // f-252：暂停时清掉「还没开始」的排队活。schedTick 在 enabled=false 时直接 return，
  // 这些 job 永远不会被派发 —— 不清掉的话「队列已空、可以关机」永远等不到（实测 j-520 挂了一小时）。
  // 清的是尚未派发的作业，不丢条目：条目仍 open，恢复后按自己的节奏再排。
  let clearedJobs = 0;
  if (body.enabled !== undefined && board.sched.enabled === false && Array.isArray(board.sched.jobs) && board.sched.jobs.length) {
    clearedJobs = board.sched.jobs.length;
    board.sched = { ...board.sched, jobs: [] };
    logAction(board, 'human', 'queue-cleared-on-pause', { count: clearedJobs });
    saveBoard(board);
  }
  // f-249：按「安静窗口」时把各方向的原生定时任务一起停/启（否则它们照旧每 45 分钟叫一次机器）。
  const native = body.enabled !== undefined ? await setNativePaused(board.sched.enabled === false) : null;
  return sendJson(res, 200, { cfg: schedCfg(board), native });
}

/* ------------------------------------------------------------------ */
/* 动作日志：焦点台里发生的一切都留痕（对话之外的动态也在内）             */
/* ------------------------------------------------------------------ */

// 环形缓冲。f-169 实测（2026-11-06 13:2x）：一条动作约 118B，账本 1.54MB 里动作只占 141KB
// （大头是 items/runs/seen）；动作总量已涨到 ~256 条/小时，1200 条只够 4.6 小时。
// 提到 8000 条 → 动作约占 0.9MB、整份账本 ~2.3MB，saveBoard（整份 JSON + rename）实测约 7-10ms，
// 按当前速率可覆盖 ~30 小时（再叠加 tick 去重后的实际速率更高一些）。
const ACTION_LOG_MAX = 8000;

/** 记一条动作。actor: human | machine | scheduler。 */
function logAction(board, actor, type, detail = {}) {
  const log = Array.isArray(board.actions) ? board.actions : [];
  log.push({ at: Date.now(), actor: textOf(actor) || 'machine', type: textOf(type), ...detail });
  board.actions = log.slice(-ACTION_LOG_MAX);
  return board;
}

/** 人类活动识别：最近 20 分钟内有会话文件变动，且不是我们自己发的 → 人机协同期。 */
function activityState(board) {
  const now = Date.now();
  const windowMs = 20 * 60 * 1000;
  let lastSession = 0;
  for (const mtime of sessionIndex().values()) {
    if (mtime > lastSession) lastSession = mtime;
  }
  const actions = Array.isArray(board.actions) ? board.actions : [];
  let lastPluginSend = 0;
  for (const entry of actions) {
    if (entry && (entry.type === 'rejudge' || entry.type === 'send') && Number(entry.at || 0) > lastPluginSend) {
      lastPluginSend = Number(entry.at);
    }
  }
  // 会话在我们最后一次发送之后又动过 60 秒以上 → 判为人在输入
  const humanRecent = lastSession > lastPluginSend + 60 * 1000 && now - lastSession < windowMs;
  return {
    mode: humanRecent ? 'collab' : 'night',
    lastSessionAt: lastSession,
    lastPluginSendAt: lastPluginSend,
  };
}

export const name = NS;
export const inject = ['tools', 'systemPrompt', 'webServer'];

/**
 * 会话标题的取词：**最新一条人类提示词**的首行（望月 2026-11-06 定）。
 *
 * 为什么不走 LLM：host 自带的两个标题 provider（first-prompt / all-prompts）都要每轮多一次
 * 模型调用，而望月要的语义很简单 —— 标题就是「人最后说的一件事」。本地截断零成本、可预期、
 * 也不会因为模型抽风把标题写成别的东西。
 */
function latestPromptTitle(text) {
  const raw = textOf(text);
  if (!raw) return '';
  const first = raw
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!first) return '';
  const cleaned = first
    // 插件自己注入的标记前缀不属于人的正文（自动推进 / 重新判断 / 焦点 / 大方向）
    .replace(/^【(?:自动推进|重新判断|自动|焦点|大方向)[^】]*】\s*/, '')
    .replace(/^#{1,6}\s*/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/`{1,3}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const cjk = /[\u3400-\u9fff]/.test(cleaned);
  const limit = cjk ? 24 : 42;
  const chars = Array.from(cleaned);
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : cleaned;
}

/**
 * 注册「最新人类提示词」标题 provider。
 *
 * DSH 默认只在会话第一条人类消息上落一次 fallback 标题，之后**再也不变** ——
 * 于是一个会话聊到第十件事，标题还停在第一件事上。这里把节奏改成 all-prompts：
 * 每条新的人类提示词都重算一次标题，取词就是上面那个纯函数。
 *
 * 只影响 `source.kind === 'user'` 的消息（宿主自己过滤）：插件/调度器注入的提示词
 * 不会被当成「人在说话」，机器会话仍由 machineSessionTitle 单独命名。
 */
function registerLatestPromptTitle(ctx) {
  try {
    const titles = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined;
    if (!titles || typeof titles.register !== 'function') return false;
    titles.register({
      id: 'latest-human-prompt',
      automatic: 'all-prompts',
      async generate(request) {
        const messages = Array.isArray(request && request.messages) ? request.messages : [];
        const last = messages[messages.length - 1];
        const title = latestPromptTitle(last && last.text);
        if (!title) throw new Error('latest-human-prompt: 没有可用的人类提示词');
        return { title, messageSeqs: [last.seq] };
      },
    });
    return true;
  } catch (error) {
    // 别人已经注册了 provider（一次只允许一个）——不抢，留痕后按宿主那套走。
    try {
      const board = loadBoard();
      logTitleProviderOutcome(board, error);
      saveBoard(board);
    } catch {
      /* 留痕失败不影响启动 */
    }
    return false;
  }
}

/**
 * f-328：标题 provider 注册失败的两种情形要分开记。
 *
 * 实测：`title-provider-skipped` 出现 7 次，reason 全是
 * `session-title provider "session-title-all-prompts-llm" is already registered` ——
 * 这不是失败，是热重载/二次 boot 时宿主里已经有一份在跑；按同一事件名记「跳过」会让人
 * 每次审计都去追一个假症状。把它记成 `title-provider-known`（无 action），只有真正的
 * 注册错误才记 `title-provider-skipped`。
 */
function logTitleProviderOutcome(board, error) {
  const reason = String((error && error.message) || error || '').slice(0, 200);
  const benign = /already registered/i.test(reason);
  logAction(board, 'scheduler', benign ? 'title-provider-known' : 'title-provider-skipped', { reason });
}

export function apply(ctx) {
  pluginCtx = ctx;
  // 会话标题：以「最新一条人类提示词」为最高优先级（望月 2026-11-06）。
  // 用 ctx.inject 等 sessionTitle 服务就绪再注册 —— apply() 那一刻它可能还没挂载，
  // 直接 ctx.get 会拿到 undefined 然后**静默不注册**（标题就还是老样子）。
  // 别人已经注册过 provider 时不抢（一次只允许一个），只在 action 里留痕。
  ctx.effect(() => {
    try {
      if (typeof ctx.inject === 'function') {
        ctx.inject(['sessionTitle'], (scoped) => {
          registerLatestPromptTitle(scoped || ctx);
        });
      } else {
        registerLatestPromptTitle(ctx);
      }
    } catch (error) {
      // 注册标题 provider 失败不能拖垮整个插件：其余功能照常。
      try {
        const board = loadBoard();
        logTitleProviderOutcome(board, error);
        saveBoard(board);
      } catch {
        /* 留痕也失败就算了 */
      }
    }
    return () => {};
  });
  // f-203：留一条「这一版代码是什么时候被载入的」。没有它，「宿主载入新代码没有」
  // 只能靠副作用反推（动作数变多、tick 速率变慢……），每验证一次就要猜一轮；
  // 有了 codeMtime，scripts/sched-report.mjs 能直接算「磁盘上的 index.js 比载入的这份新多少」。
  ctx.effect(() => {
    try {
      const board = loadBoard();
      const stat = fs.statSync(fileURLToPath(import.meta.url));
      const bootMtime = Math.round(stat.mtimeMs);
      const bootAt = Date.now();
      logAction(board, 'scheduler', 'plugin-boot', {
        codeMtime: bootMtime,
        codeSize: stat.size,
        pid: process.pid,
      });
      // f-256：等到这一版了，把因为「等重载」停下的条目自己重开。
      // f-265：比较基准是**本次进程启动时刻**（不是代码 mtime）—— 先写代码再 block 的条目
      // 否则永远比不上（blockedAt > mtime），重开机制等于对它们不存在。
      try {
        reviveReloadBlocked(board, bootAt, Date.now());
      } catch {
        /* 重开失败不影响插件启动 */
      }
      saveBoard(board);
    } catch {
      /* 留痕失败不影响插件 */
    }
  });
  ctx.effect(() => ctx.tools.register(TOOL));
  ctx.effect(() => ctx.tools.register(GRANT_TOOL));
  ctx.effect(() => ctx.tools.register(LESSON_TOOL));
  ctx.effect(() => ctx.tools.register(TOOLBOX_TOOL));

  // 工具台账冷启动：装好就有一份「焦点台自带 + 本机常用命令」的底稿，不用人先手填。
  ctx.effect(() => {
    try {
      const board = loadBoard();
      if (!Array.isArray(board.tools) || board.tools.length === 0) {
        board.tools = seedTools(Date.now());
        board.toolSeq = board.tools.length;
      }
      // 装好就把四个台账自动长一遍（工具 / 经验 / 授权 / 凭证）。
      autoMaintain(board, Date.now());
      saveBoard(board);
    } catch {
      /* 种子失败不影响插件 */
    }
  });

  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: `${NS}:rules`,
      order: 1500,
      text: RULES_COMPACT.split('望月').join(OWNER),
    }),
  );

  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: `${NS}:open-items`,
      order: 120,
      text: () => digest(loadBoard()),
    }),
  );

  // 项目大纲：比条目更稳的决策依据。缺失时这一段为空，规则第 13 条要求主动引导补建。
  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: `${NS}:outline`,
      order: 110,
      text: () => outlineDigest(loadOutline()),
    }),
  );

  // 授权台账：底层权限问题先查表，查得到就按望月定的机制直接办。
  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: `${NS}:grants`,
      order: 105,
      text: () => grantsDigest(),
    }),
  );

  // 经验库：只注入标题（细节用 lesson list 查），攒够了可以升级成真正的 skill。
  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: `${NS}:lessons`,
      order: 100,
      text: () => lessonDigest(loadBoard()),
    }),
  );

  // 工具台账：同样只注入名字与一句用途（细节用 toolbox list 查）。
  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: `${NS}:tools`,
      order: 95,
      text: () => toolDigest(loadBoard()),
    }),
  );

  // Two aliases per endpoint. `/api/...` is the family the browser page already
  // reaches with its own credentials (same one dsh-switchman uses); the bare path
  // is reachable from a plain local probe, which is what verifies the handler.
  // v0.91：撤掉 index 注入。插件表已经把本插件收进来了（entry 82→83），正规加载路径可用；
  // 而 index 注入在桌面端是 dsh-app:// 自定义协议，/focus-board/client.js 取不到，还会和
  // 表里的 import 抢同一个模块 id（守卫先置位 → 表的 import 拿不到注册 → 启动直接报
  // 「web boot: 1 entry did not activate / dsh-focus-board: import failed」把应用顶崩）。
  for (const prefix of ['/api/focus-board', '/focus-board']) {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/board`, handler: boardRoute }));
    // 宿主自带面板：不依赖客户端插件注册（客户端那半边挂掉时的兜底入口）。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/ui`, handler: boardUiRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/mirror`, handler: mirrorRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/ops`, handler: opsRoute }));
    // 诊断口：客户端插件为什么没加载（读宿主 clientModules 的 boot graph）。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/clientdiag`, handler: clientDiagRoute }));
    // 客户端半边的「自带装载通道」：插件表没收录本插件时（clientModules.graph() 里 82 条
    // 至今没有我们），由宿主自己把这个文件按 script 送到页面里，见下方 tapIndex。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/client.js`, handler: clientBootRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/item`, handler: itemRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/loop`, handler: loopRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/grants`, handler: grantRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/grant`, handler: grantRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/habit`, handler: habitRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/outline`, handler: outlineRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/outline/append`, handler: outlineAppendRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/gitee`, handler: giteeRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/secrets`, handler: secretsRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/gitee-auto`, handler: giteeAutoRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/rejudge`, handler: rejudgeRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/sched`, handler: schedRoute }));
    // f-785：因果链的人工隐藏（只有人点才会写；机器永不隐藏人发起的链）。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/chain-hide`, handler: chainHideRoute }));
    // f-278：提示词预算只读镜像（固定注入各段 + 各方向派活 prompt 的实际/期望）。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/budget`, handler: budgetRoute }));
    // 大方向：人类留档的目标 + 运作时间（到点自动发起一轮调查 → 计划 → 落焦点）。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/directions`, handler: directionRoute }));
    // 经验库：面板上增删改 / 升级成 skill。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/lesson`, handler: lessonRoute }));
    // 工具台账：CLI / MCP / 脚本 / 插件自带能力的留档。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/toolbox`, handler: toolboxRoute }));
    // 看全貌：某条会话最近发生了什么（提示词 / 工具调用 / 回答）。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/trace`, handler: traceRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/actions`, handler: actionsRoute }));
    // 调度器：只产出「该跑什么」的队列，由客户端执行；节流全在这里管。
    // 调度器：每 60s 醒一次，但是否真的盘点由 schedTick 按当期节奏（白天 5 分钟 / 夜里 1 小时）决定。
    ctx.effect(() => {
      const timer = setInterval(() => {
        try {
          schedTick();
        } catch {
          /* 单轮失败不影响下一轮 */
        }
        // f-345：每 6 小时量一次自己的形状（引用/卡点/方向说做/产物），能修的当场修。
        try {
          const board = loadBoard();
          if (doctorTick(board, Date.now())) saveBoard(board);
        } catch {
          /* 自检失败不拖垮调度 */
        }
        // f-649：blocked 到点自动解锁（10 分钟节流）。放在 60s 定时器里而不是 schedTick 内部，
        // 是因为 schedTick 会按节奏整段跳过（夜里一小时才盘一次），而「04:10 到点」不能等到下个整点。
        try {
          const board = loadBoard();
          if (blockedAuditTick(board, Date.now())) saveBoard(board);
        } catch {
          /* 复查失败不拖垮调度 */
        }
        // f-667：判据写着「只读审计脚本」的 blocked 条目 → 30 分钟真跑一次，exit 0 就解锁。
        try {
          const board = loadBoard();
          if (restoreProbeTick(board, Date.now())) saveBoard(board);
        } catch {
          /* 探针失败不拖垮调度 */
        }
        // 大方向到点后由宿主自己发（不需要浏览器）；面板只负责其余动作。
        try {
          if (hostExecEnabled()) hostDispatch().catch(() => {});
        } catch {
          /* 宿主侧执行失败不拖垮调度 */
        }
      }, 60 * 1000);
      if (typeof timer.unref === 'function') timer.unref();
      return () => clearInterval(timer);
    });
    // f-929：Gitee 分支「每天三次合并到 main + 部署」。每 60s 醒一次只为对表：
    //  - 配了 slots（默认 11:30 / 15:00 / 18:00）→ 到点才跑，一天每个时刻一次；
    //  - slots 为空 → 回到旧的「每 intervalMin 分钟盘查一次」。
    ctx.effect(() => {
      const tick = async () => {
        try {
          const cfg = giteeCfg(loadBoard());
          if (cfg.slots.length) {
            const due = giteeSlotDue(cfg, Date.now());
            if (!due) return;
            await giteeAutoTick(`slot:${due.slot}`, { deploy: cfg.deploy, slot: due });
            return;
          }
          if (!cfg.autoMerge) return;
          if (Date.now() - cfg.lastRun < cfg.intervalMin * 60000) return;
          await giteeAutoTick('timer', { deploy: false });
        } catch {
          /* 单轮失败不拖垮插件，下一分钟会再对表 */
        }
      };
      const timer = setInterval(() => {
        tick().catch(() => {});
      }, 60 * 1000);
      if (typeof timer.unref === 'function') timer.unref();
      return () => clearInterval(timer);
    });
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/diag`, handler: diagRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/brief`, handler: briefRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/status`, handler: statusRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/deploy`, handler: deployRoute }));
  }
}
// f-283 recompose marker 2026-11-06 22:45
