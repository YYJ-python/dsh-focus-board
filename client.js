/**
 * Client half of the Focus Board bundle.
 *
 * Two seats, one ledger:
 * - `conversation.input.dock` — a compact, multi-row strip above the composer:
 *   the fastest "continue this" action while you are chatting.
 * - `conversation.view` — a full panel beside 对话 / 轨迹: the same ledger with
 *   room for next steps, session ownership and ages, where the slow reading and
 *   re-planning happens.
 *
 * Hard rules learned the hard way:
 * - v0.4: a slot entry that THROWS during render is silently abdicated by the slot
 *   core (occupant shows `active: false`, nothing on screen, no error anywhere).
 *   Every failure path here returns a rendered value instead of throwing.
 * - v0.6: reading a Cordis service that is not in `inject` throws, and the old
 *   try/catch swallowed it — `uiWorkspace` must be declared before use.
 * - Never write a draft into a composer that is about to be replaced: navigating
 *   away re-mounts the dock, so a cross-session action must not rely on setDraft.
 * - v0.16: the prompt is shown next to the button (editable) and sending goes
 *   through `sessions.using(...).session.prompt(text, 'queue')` — the target
 *   session receives it without this tab navigating away. Copy/paste/Enter is gone.
 *
 * Diagnostics: `diag()` posts to the Host so `curl /focus-board/diag` tells us how
 * far the browser actually got.
 */

if (!window.__dshFocusBoardBooted) {
  window.__dshFocusBoardBooted = true;
  window.__ModuleLoader__.load({
  id: 'dsh-focus-board',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const API = 'api/focus-board/';
    const POLL_MS = 5000;

    /**
     * 两列各自滚动、滚动条不显示：行内 style 写不了 ::-webkit-scrollbar，
     * 所以注入一次全局样式，靠 fb-scroll 这个类名挂上去。
     */
    (function injectScrollStyle() {
      try {
        const id = 'dsh-focus-board-scroll-style';
        if (document.getElementById(id)) return;
        const style = document.createElement('style');
        style.id = id;
        style.textContent = [
          '.dsh-focus-board-panel .fb-scroll{scrollbar-width:none;-ms-overflow-style:none;}',
          '.dsh-focus-board-panel .fb-scroll::-webkit-scrollbar{width:0;height:0;display:none;}',
          /* 推进中的卡片：微动态图标。行内 style 写不了 keyframes，只能挂在这里。 */
          '@keyframes fb-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}',
          '@keyframes fb-breathe{0%,100%{opacity:.35}50%{opacity:.9}}',
          '.fb-spin{display:inline-block;animation:fb-spin 1.8s linear infinite;transform-origin:50% 50%;}',
          '.fb-breathe{display:inline-block;animation:fb-breathe 2.2s ease-in-out infinite;}',
          '.fb-pulling{transition:opacity .25s ease,filter .25s ease;}',
          '@media (prefers-reduced-motion: reduce){.fb-spin,.fb-breathe{animation:none;}}',
        ].join('');
        document.head.appendChild(style);
      } catch {
        /* 注入失败只是滚动条还在，不影响功能 */
      }
    })();

    const STATUS_META = {
      open: { color: 'var(--dsw-alias-state-idle-primary)', label: '待办' },
      doing: { color: 'var(--dsw-alias-brand-primary)', label: '进行中' },
      blocked: { color: 'var(--dsw-alias-state-warn-primary)', label: '受阻' },
    };

    /** 卡点主体：谁在等。 */
    const STALL_META = {
      human: { glyph: '🧍', label: '等你' },
      machine: { glyph: '⚙', label: '等机器' },
      authorization: { glyph: '🔑', label: '缺授权' },
      policy: { glyph: '🚧', label: '规则拦住' },
    };

    const EXECUTOR_LABEL = { machine: '机器执行', human: '你执行', both: '你+我' };

    function diag(payload) {
      try {
        fetch(`${API}diag`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          keepalive: true,
        }).catch(() => {});
      } catch {
        /* diagnostics must never break the strip */
      }
    }

    async function getBoard() {
      try {
        const response = await fetch(`${API}board`);
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }

    async function postItem(payload) {
      try {
        const response = await fetch(`${API}item`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }


    async function getGrants() {
      try {
        const response = await fetch(`${API}grants`);
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }

    async function postGrant(payload) {
      try {
        const response = await fetch(`${API}grant`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }

    async function getHabits() {
      try {
        const response = await fetch(`${API}habit`);
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }

    async function postHabit(payload) {
      try {
        const response = await fetch(`${API}habit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }

    async function getOutline() {
      try {
        const response = await fetch(`${API}outline`);
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }

    async function postOutline(text) {
      try {
        const response = await fetch(`${API}outline`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
        });
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }

    /** 一句追加：幂等（同名不重复写）、写前备份、留痕 —— 口径在后端 appendOutlineEntry。 */
    async function postOutlineAppend(payload) {
      try {
        const response = await fetch(`${API}outline/append`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }

    /** The prompt handed to the user: no auto-submit, they press Enter. */
    function continuePrompt(item) {
      const next = item.next || item.conclusion || '先 focus list 核对账本，再决定下一步';
      return `继续推进焦点台条目 ${item.id}「${item.title}」。下一步：${next}。先 focus list 看账本现状，再动手。`;
    }

    /**
 * 所有从焦点台发出去的提示词都必须过这里：抬头 = 条目 id + 标题 +（状态 · 方向 · kind）。
 * 已经带「【焦点 」的不重复加（幂等）；正文自带【重新判断】【自动推进】等标签的保留，只补抬头。
 * 为什么反复出问题：面板大框走过 composePrompt，但「连发 / 条带 / 级联 / 重新判断」是各自拼的，
 * 各漏一处就丢一次标题（2026-11-05 望月第三次指出）。
 */
/** 活跃卡片的呼吸灯：keyframes 只插一次，重复调用无副作用。 */
function ensureFocusPulseStyle() {
  try {
    if (typeof document === 'undefined' || document.getElementById('fb-pulse-style')) return;
    const style = document.createElement('style');
    style.id = 'fb-pulse-style';
    style.textContent =
      '@keyframes fbPulse{0%,100%{box-shadow:0 0 0 0 rgba(80,140,255,0)}50%{box-shadow:0 0 0 3px rgba(80,140,255,.20)}}' +
      '@media (prefers-reduced-motion: reduce){.fb-live{animation:none !important}}';
    document.head.appendChild(style);
  } catch {
    /* 没有 document 就算了，纯装饰 */
  }
}

function framePrompt(item, body) {
  const text = String(body == null ? '' : body).trim();
  if (text.startsWith('【焦点 ')) return text;
  const meta = [item && item.status ? item.status : 'open', (item && item.kind) || 'task'].join(' · ');
  const head = `【焦点 ${(item && item.id) || '?'}】${(item && item.title) || ''}\n（${meta}）`;
  return text ? `${head}\n\n${text}` : head;
}

function useBoard() {
      const [board, setBoard] = React.useState(null);
      const [tick, setTick] = React.useState(0);
      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          const next = await getBoard();
          if (alive && next) setBoard(next);
        };
        load();
        const timer = setInterval(load, POLL_MS);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [tick]);
      return [board, setBoard, () => setTick((n) => n + 1)];
    }

    /**
     * 发到哪个会话：主焦点自己没有对话，默认用「最近提到它的子焦点」的会话。
     * 服务端会给 sendSessionId；拿不到就退回条目自己的 sessionId。
     */
    function sessionOf(item) {
      if (!item) return '';
      return item.sendSessionId || item.sessionId || '';
    }

    /**
     * f-748：「去对话」要跳到**干活的地方**，不是提出这个需求的地方。
     * 已收尾/已搁置的条目，结论写 `sessionId`（真干活的那条会话），而 `sendSessionId`
     * 只表示「这条需求从哪句话来」——以前统一用 sendSessionId，于是点「去对话」落到了提问会话，
     * 那里只有需求、没有结论。这里把两者分开：干活处优先，拿不到才退回 sendSessionId。
     */
    function workSessionOf(item) {
      if (!item) return '';
      // 干活处 = 条目自己的 sessionId（结论就是在那儿写下的）；提问处 = fromSessionId。
      const doneish = item.status === 'done' || item.status === 'dropped';
      if (doneish) return item.sessionId || item.sendSessionId || '';
      return sessionOf(item);
    }

    /** 提问处：这条人话最早从哪个会话来的（f-748：给人第二个入口，别让两个会话混成一个）。 */
    function askSessionOf(item) {
      if (!item) return '';
      const ask = item.fromSessionId || '';
      return ask && ask !== workSessionOf(item) ? ask : '';
    }

    /** 干活处与提问处不是一个会话时，给按钮加一句说明（让人点之前就知道会去哪）。 */
    function sessionHintOf(item) {
      if (!item) return '';
      const work = workSessionOf(item);
      const ask = item.sendSessionId || '';
      if (!work) return '这条没有记录会话';
      if (ask && ask !== work && (item.status === 'done' || item.status === 'dropped')) {
        return '跳到干活的那条会话（结论在那里；需求是在另一条会话里提的）';
      }
      return '';
    }

    /**
     * 单张卡片爆炸不该带走整块面板：包一层边界，只把那一条显示成错误行。
     * （上一版少了一个函数定义，整个「焦点台」页就整块消失，这个问题不该再出现。）
     */
    class CardBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: '' };
      }

      static getDerivedStateFromError(error) {
        return { error: String((error && error.message) || error) };
      }

      componentDidCatch(error) {
        diag({ event: 'card-error', id: this.props.id, message: String((error && error.message) || error) });
      }

      render() {
        if (this.state.error) {
          return h(
            'div',
            {
              style: {
                padding: '8px 10px',
                border: '1px solid var(--dsw-alias-state-warn-primary)',
                borderRadius: 8,
                color: 'var(--dsw-alias-state-warn-primary)',
                fontSize: 12,
              },
            },
            `「${this.props.id}」这张卡渲染失败：${this.state.error}（其余卡片照常显示）`,
          );
        }
        return this.props.children;
      }
    }

    function agoText(stamp) {
      const value = Number(stamp || 0);
      if (!value) return '';
      const minutes = Math.round((Date.now() - value) / 60000);
      if (minutes < 1) return '刚刚';
      if (minutes < 60) return `${minutes} 分钟前`;
      const hours = Math.round(minutes / 60);
      if (hours < 24) return `${hours} 小时前`;
      return `${Math.round(hours / 24)} 天前`;
    }

    /** 盘查间隔的说法：≥60 分钟按小时说（180 分钟 → 3 小时），别让人读成「每 180 分钟」。 */
    function intervalLabel(minutes) {
      const value = Math.max(1, Math.round(Number(minutes) || 180));
      if (value < 60) return `${value} 分钟`;
      const hours = value / 60;
      return Number.isInteger(hours) ? `${hours} 小时` : `${hours.toFixed(1)} 小时`;
    }

    /** 盘查节奏：有固定时刻就说「每天 11:30 / 15:00 / 18:00」，没有才回到间隔。 */
    function slotsLabel(cfg) {
      const slots = cfg && Array.isArray(cfg.slots) ? cfg.slots : [];
      if (slots.length) return `每天 ${slots.join(' / ')}`;
      return `每 ${intervalLabel(cfg && cfg.intervalMin)}`;
    }

    /** Gitee 自动合并日志的一句话（面板看着用，排错也读它）。 */
    function giteeLogLine(entry) {
      const head = `${entry.project || ''}${entry.branch ? ` ${entry.branch}` : ''}`;
      if (entry.action === 'merge') {
        if (!entry.ok) return `${head} · 合并失败：${String(entry.detail || '').slice(0, 80)}`;
        let line = `${head} · 已合并（tag ${entry.tag || '?'}）`;
        const deploy = entry.deploy;
        if (deploy) {
          if (deploy.ok) line += ` · 部署 ✓ ${(deploy.parts || []).map((part) => part.part).join('/')}`;
          else if (deploy.skipped) line += ` · 部署跳过（${deploy.skipped}）`;
          else line += ` · 部署失败：${String(deploy.error || '').slice(0, 60)}`;
        }
        return line;
      }
      if (entry.action === 'judge') return `${head} · 建整合焦点 ${entry.id || ''}${entry.reused ? '（复用）' : ''}`;
      if (entry.action === 'push-hold') return `${head} · 推送待授权：${String(entry.detail || '').slice(0, 80)}`;
      if (entry.action === 'dirty') return `${head} · 有未提交改动：${String(entry.detail || '').slice(0, 60)}`;
      if (entry.action === 'outside-whitelist') return `${head} · 不在白名单（${entry.files || 0} 个文件改动）`;
      return `${head} · 跳过：${String(entry.detail || '').slice(0, 80)}`;
    }

    function dot(status) {
      const meta = STATUS_META[status] || STATUS_META.open;
      return h('span', {
        style: {
          flex: '0 0 auto',
          width: 8,
          height: 8,
          borderRadius: '50%',
          background: meta.color,
        },
      });
    }

    function openWorkspaceService(props) {
      try {
        const workspace = props.services && props.services.uiWorkspace;
        if (workspace && typeof workspace.openSession === 'function') return workspace;
      } catch {
        /* fall through */
      }
      return undefined;
    }

    /**
     * 切过去之后，把会话视图滚到「第 turn 轮」（望月 2026-11-06 要的「定位到准确轮次」）。
     *
     * 为什么是轮询而不是一次 query：openSession 只是换视图，历史是异步拉回来的 ——
     * 调用那一刻 DOM 里还没有那一轮。每 150ms 试一次，最多 24 次（约 3.6s），
     * 之后安静放弃（跳转本身已经成功，不能因为滚动失败去打断人）。
     *
     * 两个锚点：
     *   ① `[data-turn="N"]` —— 会话给每一轮挂了轮次属性，最准；
     *   ② 命中轮属性里的文字 —— 万一轮次口径变了，退回「找含提示词开头的那一轮」；
     * 都找不到就只停在这一段会话的开头（至少人已经在正确的对话里）。
     */
    function scrollToTurn(turn, head) {
      const want = Number(turn) || 0;
      const text = String(head || '').replace(/\s+/g, ' ').trim();
      if (!want && !text) return;
      const needle = text.slice(0, 18);
      let tries = 0;
      const flash = (node) => {
        try {
          node.scrollIntoView({ block: 'center', behavior: 'smooth' });
          const prev = node.style.outline;
          node.style.outline = '2px solid var(--dsw-alias-brand-primary)';
          node.style.outlineOffset = '2px';
          setTimeout(() => {
            node.style.outline = prev || '';
            node.style.outlineOffset = '';
          }, 1600);
        } catch {
          /* 滚动失败不影响别的 */
        }
      };
      const tick = () => {
        tries += 1;
        try {
          const rounds = Array.from(document.querySelectorAll('[data-turn]'));
          if (want) {
            const hit = rounds.find((node) => String(node.getAttribute('data-turn')) === String(want));
            if (hit) return flash(hit);
          }
          if (needle && rounds.length) {
            const near = rounds.find((node) => String(node.textContent || '').includes(needle));
            if (near) return flash(near);
          }
        } catch {
          /* 选择器不可用就当没找到 */
        }
        if (tries < 24) setTimeout(tick, 150);
      };
      setTimeout(tick, 120);
    }

    function copyText(text) {
      try {
        navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    }

    /**
     * 谁在等：账本里记了卡点就照记；没记卡点 = 没有外部等待，排在机器这边。
     * 老条目不加字段也能读出来，不再出现「机器活却看不到机器标注」。
     */
    function ownerOf(item) {
      if (item && item.stall && item.stall.owner && STALL_META[item.stall.owner]) {
        return { owner: item.stall.owner, note: item.stall.note || '', implicit: false };
      }
      return { owner: 'machine', note: '没有外部卡点：这条排在机器这边的待办里', implicit: true };
    }

    function ownerBadge(item) {
      const owner = ownerOf(item);
      const meta = STALL_META[owner.owner];
      return {
        text: owner.implicit ? `${meta.glyph}${owner.owner === 'machine' ? '机器待办' : meta.label}` : `${meta.glyph}${meta.label}`,
        title: owner.note,
        color: owner.owner === 'machine' ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-warn-primary)',
      };
    }

    /** 「下一步」前面带上执行主体，一眼看出是在等你还是在等机器。 */
    const OWNER_WORD = { human: '等你', machine: '机器', authorization: '缺授权', policy: '规则拦住' };

    function nextLabel(item) {
      const owner = ownerOf(item);
      return `下一步（${STALL_META[owner.owner].glyph}${OWNER_WORD[owner.owner]}）`;
    }

    function nextLine(item) {
      return `${nextLabel(item)}：${item.next}`;
    }

    /**
     * 直接把提示词送进目标会话：不跳转、不写草稿、不需要人再按一次 Enter。
     * 走 sessions 的 prompt 通道（和 composer 提交是同一条路），mode='queue'
     * 保证目标会话正在跑时排队而不是插进去。
     */
    /**
     * 没有会话归属的条目（自动扫描建出来的那种）：先让宿主 ensure-session 建一条，再往里发。
     * 宿主侧 /focus-board/item {status:"ensure-session"} 已实现（index.js 3055）。
     */
    async function ensureSessionId(item) {
      const direct = sessionOf(item);
      if (direct) return direct;
      const next = await postItem({ id: item.id, status: 'ensure-session' });
      const row = next && Array.isArray(next.open) ? next.open.find((entry) => entry.id === item.id) : null;
      const sid = row ? sessionOf(row) : '';
      if (!sid) throw new Error('没能为这条新建会话');
      return sid;
    }

    async function sendIntoSession(props, item, text) {
      const sessions = props.services && props.services.sessions;
      if (!sessions || typeof sessions.using !== 'function') throw new Error('sessions 服务不可用');
      const target = sessionOf(item);
      if (!target) throw new Error('这条没有记录会话，发不出去');
      let timer = null;
      const guard = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('目标会话 25 秒没打开，先不发了')), 25000);
      });
      const attempt = sessions
        .using(target, { source: 'controllerOperation' }, async (reference) => {
          const binding = await reference.ready;
          return binding.session.prompt([{ type: 'text', text }], 'queue');
        })
        .catch((error) => ({ ok: false, error: { message: String((error && error.message) || error) } }));
      try {
        const result = await Promise.race([attempt, guard]);
        if (!result || result.ok !== true) {
          const failure = result && result.error;
          throw new Error(`${(failure && (failure.message || failure.code)) || '会话没有接收'}`);
        }
        return true;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    /** 待澄清题里每类问题的记号：模糊 / 矛盾 / 撞规则 / 撞代码。 */
    const ISSUE_GLYPH = { vague: '❓', contradiction: '⚡', rule: '🚧', code: '🧩' };

    const BUTTON_STYLE = {
      padding: '3px 10px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-base)',
      color: 'var(--dsw-alias-label-primary)',
      fontFamily: 'inherit',
      fontSize: 12,
      cursor: 'pointer',
    };

    const INPUT_STYLE = {
      padding: '6px 8px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-base)',
      color: 'var(--dsw-alias-label-primary)',
      fontFamily: 'inherit',
      fontSize: 13,
    };

    /**
     * 提示词先露出、可改，点一下就送达。
     * 审核发生在点击之前（话摆在按钮旁边），点击本身就是发送，不再有「复制→粘贴→回车」。
     */
    function PromptSend(props) {
      const { text, editing, busy, compact, sentAt, onChange, onToggleEdit, onReset, onSend, lockWhy } = props;
      const label = '发给这条会话的提示词';
      const locked = typeof lockWhy === 'string' && lockWhy !== '';
      // 卡上另一个写操作在跑：整张卡一起锁，连「发送」也不许叠进去。
      const cardLocked = Boolean(props.cardLocked);
      const cardLockWhy = typeof props.cardLockWhy === 'string' ? props.cardLockWhy : '';
      const cardLockLabel = typeof props.cardLockLabel === 'string' ? props.cardLockLabel : '';
      const blocked = busy || cardLocked || locked;
      const blockWhy = busy
        ? '正在发送，等这次返回再点'
        : cardLocked
          ? cardLockWhy || `正在执行「${cardLockLabel || '别的写入'}」，等它返回`
          : locked
            ? lockWhy
            : '';
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 2 } },
        compact
          ? null
          : h(
              'div',
              { style: { color: 'var(--dsw-alias-label-secondary)' } },
              `${label}（已先露出，可直接改；点「发到这条会话」即送达，不跳转）`,
            ),
        editing
          ? h('textarea', {
              value: text,
              rows: compact ? 3 : 5,
              disabled: Boolean(blocked),
              readOnly: Boolean(blocked),
              title: blocked ? `${blockWhy}（这张卡已锁，先别改草稿）` : '改完点「发到这条会话」',
              onChange: (event) => onChange(event.target.value),
              style: {
                width: '100%',
                boxSizing: 'border-box',
                resize: 'vertical',
                padding: '6px 8px',
                border: '1px solid var(--dsw-alias-border-l2)',
                borderRadius: 8,
                background: 'var(--dsw-alias-bg-base)',
                color: 'var(--dsw-alias-label-primary)',
                fontFamily: 'inherit',
                fontSize: 12,
                lineHeight: '18px',
                opacity: blocked ? 0.55 : 1,
              },
            })
          : h(
              'div',
              {
                onClick: () => {
                  if (blocked) return;
                  onToggleEdit();
                },
                title: blocked ? `${blockWhy}（这张卡已锁，先别改草稿）` : '点这里改提示词',
                style: {
                  display: compact ? '-webkit-box' : 'block',
                  WebkitLineClamp: compact ? 1 : 8,
                  WebkitBoxOrient: 'vertical',
                  overflow: 'hidden',
                  whitespace: 'pre-wrap',
                  whiteSpace: 'pre-wrap',
                  lineHeight: '18px',
                  color: 'var(--dsw-alias-label-secondary)',
                  cursor: blocked ? 'not-allowed' : 'pointer',
                  opacity: blocked ? 0.55 : 1,
                  padding: compact ? 0 : '6px 8px',
                  border: compact ? 'none' : '1px dashed var(--dsw-alias-border-l1)',
                  borderRadius: 8,
                },
              },
              text,
            ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          // 一个按钮两件事：发出去，然后自动接着推进（能推进时）。
          h(
            'button',
            {
              type: 'button',
              disabled: Boolean(blocked),
              onClick: () => {
                if (blocked) return;
                onSend();
              },
              title: blocked ? `${blockWhy}（按钮已禁用，点不动）` : '发出去（只发这一次）',
              style: {
                ...BUTTON_STYLE,
                border: '1px solid var(--dsw-alias-brand-primary)',
                color: 'var(--dsw-alias-brand-primary)',
                fontWeight: 600,
                opacity: blocked ? 0.45 : 1,
                cursor: blocked ? 'not-allowed' : 'pointer',
              },
            },
            busy
              ? '发送中…'
              : cardLocked
                ? `等待「${cardLockLabel || '当前动作'}」…`
                : locked
                  ? '▶ 发到这条会话（同对话在跑）'
                  : '▶ 发到这条会话',
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: Boolean(blocked),
              onClick: () => {
                if (blocked) return;
                onToggleEdit();
              },
              title: blocked ? `${blockWhy}（这张卡已锁，先别改草稿）` : editing ? '收起提示词' : '展开成可改的提示词',
              style: {
                ...BUTTON_STYLE,
                opacity: blocked ? 0.45 : 1,
                cursor: blocked ? 'not-allowed' : 'pointer',
              },
            },
            editing ? '收起' : '✎ 改提示词',
          ),
          editing
            ? h(
                'button',
                {
                  type: 'button',
                  disabled: Boolean(blocked),
                  onClick: () => {
                    if (blocked) return;
                    onReset();
                  },
                  title: blocked ? `${blockWhy}（这张卡已锁，先别改草稿）` : '还原成账本给她算的默认提示词',
                  style: {
                    ...BUTTON_STYLE,
                    opacity: blocked ? 0.45 : 1,
                    cursor: blocked ? 'not-allowed' : 'pointer',
                  },
                },
                '还原默认',
              )
            : null,
          sentAt
            ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, `上次发出 ${agoText(sentAt)}`)
            : null,
        ),
        blocked && blockWhy
          ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, `🔒 ${blockWhy}`)
          : null,
      );
    }

    /** 两个座位共用的发送状态：草稿、编辑态、正在发的是哪一条。 */
    function useSender(props, setBoard, say) {
      const [drafts, setDrafts] = React.useState({});
      const [opened, setOpened] = React.useState({});
      const [sending, setSending] = React.useState('');

      /**
       * 从焦点台发出去的提示词必须是**规范**的（望月 2026-11-04）：
       *   【焦点 f-19】标题        ← 身份行，人删掉也自动补回
       *   正文（分类模板，人可编辑） ← 剔除只给人看的引导语与历史前缀
       * 空正文时用账本的「下一步」兜底，绝不发一条只有标题的空话。
       */
      const cleanPromptBody = (item, raw) => {
        let body = String(raw || '');
        // 历史上的分类前缀（【我操作完了】/【授权】/【澄清】…）：身份已经由标题行表达
        body = body.replace(/^【(自动推进|我操作完了|授权|放行|选择|澄清)】/gm, '');
        // 只写给「人」看的引导语，发出去对模型没有意义
        body = body
          .replace(/（另两个是「部分成功」\/「失败」，留一个）/g, '')
          .replace(/（有问题才写，没问题删掉这行）/g, '')
          .replace(/（要限定范围就在这句后面补一句）/g, '')
          .replace(/（可留空）/g, '')
          .replace(/（可选）/g, '')
          .replace(/<[^>]{0,40}>/g, '');
        const lines = body.split('\n').filter((line) => {
          const trimmed = line.trim();
          if (!trimmed) return false;
          if (trimmed === `${item.id} ${item.title}`) return false;
          if (trimmed.startsWith('继续推进焦点台条目')) return false;
          if (item.title && trimmed.indexOf(item.title) !== -1) return false;
          if (/^(证据|备注|理由)：\s*OK\s*$/.test(trimmed)) return false;
          if (/^(证据|备注|理由)：\s*$/.test(trimmed)) return false;
          return true;
        });
        const cleaned = lines
          .map((line) => line.replace(/^(\d+\)\s*.*?)\s*[：:]\s*$/, '$1'))
          .join('\n');
        return cleaned.replace(/\n{3,}/g, '\n\n').trim();
      };

      const composePrompt = (item, raw) => {
        const body = cleanPromptBody(item, raw);
        const next = String(item.next || '').trim();
        const filler = body || (next ? `下一步：${next}` : '按账本上的下一步继续。');
        const meta = [item.status || 'open', item.kind || 'task'].join(' · ');
        return `【焦点 ${item.id}】${item.title}\n（${meta}）\n\n${filler}`;
      };

      const textFor = (item) => {
        const draft = drafts[item.id];
        return composePrompt(item, draft != null ? draft : item.resumePrompt || continuePrompt(item));
      };
      const toggleEdit = (item) => setOpened((prev) => ({ ...prev, [item.id]: !prev[item.id] }));
      const changeDraft = (item, value) => setDrafts((prev) => ({ ...prev, [item.id]: value }));
      const resetDraft = (item) =>
        setDrafts((prev) => {
          const copy = { ...prev };
          delete copy[item.id];
          return copy;
        });

      const sendWith = async (item, rawText) => {
        const raw = String(rawText || '').trim();
        // 两个小框（我做完了 / 我另有想法）发的是人的原话，之前裸发 —— 到对面只有
        // 「我另有想法，按这个来：…」，没有 id/标题，AI 得猜是哪一条（2026-11-05 望月指出）。
        // 这里统一补一段机器认得的抬头；已经带抬头的（大框走 composePrompt、或重发）不再重复加。
        const text = raw.startsWith('【焦点 ')
          ? raw
          : [
              `【焦点 ${item.id}】${item.title}`,
              '',
              '（这是人的新说法，**以这一段为准**：先把这一条的 next / plan 改写成它，再动手；不要照旧往下做）',
              raw,
              '',
              `—— 只改 ${item.id} 这一条，不要顺手改别的条目。`,
            ].join('\n');
        if (text === '') {
          say('提示词是空的，先写两句再发');
          return;
        }
        const sid = sessionOf(item);
        if (!sid) {
          say(`「${item.id}」没有记录会话，发不出去`);
          return;
        }
        const holder = busyOf(sid);
        if (holder && holder.itemId !== item.id) {
          say(`这个对话正在推进「${holder.itemId}」，等它这一轮跑完再发`);
          return;
        }
        const running = liveRunningSession(props);
        if (running && sid === running) {
          say('这个对话正在跑一轮，等它跑完再发（避免两条提示叠在一起）');
          return;
        }
        setSending(item.id);
        say(`正在发到会话 ${sid.slice(-6)}…`);
        try {
          await sendIntoSession(props, item, text);
          diag({ event: 'send', id: item.id, ok: true, chars: text.length, sessionId: sid });
          const next = await postItem({ id: item.id, status: 'sent', prompt: text, sessionId: sid });
          if (next) setBoard(next);
          setOpened((prev) => ({ ...prev, [item.id]: false }));
          say(`已发到「${item.id}」的会话（停在本页，可以接着处理别的焦点）`);
          // 这个对话现在被它占着：等这一轮跑完才放开，期间同对话的其它焦点是锁的。
          setBusy(sid, item.id);
          waitSessionIdle(props, sid, 30 * 60 * 1000)
            .catch(() => {})
            .finally(() => clearBusy(sid, item.id));
        } catch (error) {
          const reason = String((error && error.message) || error);
          diag({ event: 'send', id: item.id, ok: false, reason });
          say(`发送失败：${reason}`);
        } finally {
          setSending('');
        }
      };

      // 大框发的是它自己的草稿；两个小框（我做完了 / 我另有想法）直接给文本。
      const send = (item) => sendWith(item, textFor(item));

      return {
        sending,
        textFor,
        send,
        sendWith,
        toggleEdit,
        changeDraft,
        resetDraft,
        isEditing: (item) => Boolean(opened[item.id]),
      };
    }

    /**
     * 人在等的那一步：两个现成的提示词框。
     * 为什么要有：卡在「等你点一下 / 等你授权 / 等你线下确认」时，人最费劲的不是做事，
     * 是不知道该回什么话才接得上。所以给两个形状 —— ① 我做完了；② 我另有想法 ——
     * 补两句就能发回会话，机器照新说法接着干。
     */
    function HumanReply(props) {
      const item = props.item || {};
      const prompts = item.humanPrompts;
      // 卡上已有别的写入在跑 / 本身正在发送：两个「按这个发回」一起禁用。
      const locked = Boolean(props.locked);
      const lockWhy = String(props.lockWhy || '');
      const blocked = Boolean(props.busy) || locked;
      const [done, setDone] = React.useState('');
      const [idea, setIdea] = React.useState('');
      React.useEffect(() => {
        setDone((prompts && prompts.done) || '');
        setIdea((prompts && prompts.idea) || '');
      }, [item.id, item.updatedAt]);
      if (!prompts) return null;
      const boxStyle = {
        width: '100%',
        padding: '6px 8px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 12,
        lineHeight: 1.5,
        resize: 'vertical',
      };
      const section = (key, label, value, setValue, hint) =>
        h(
          'div',
          { key, style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, label),
          h('textarea', { value, onChange: (event) => setValue(event.target.value), rows: 5, style: boxStyle }),
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h(
              'button',
              {
                type: 'button',
                disabled: blocked,
                onClick: () => {
                  if (blocked) return;
                  if (props.onSend) props.onSend(value);
                },
                title: blocked
                  ? props.busy
                    ? '正在发送，等这次返回'
                    : lockWhy || '这张卡有别的写入在跑，等它返回'
                  : '把这段按提示词发回它的会话',
                style: {
                  ...BUTTON_STYLE,
                  fontWeight: 600,
                  opacity: blocked ? 0.45 : 1,
                  cursor: blocked ? 'not-allowed' : 'pointer',
                },
              },
              props.busy ? '发送中…' : locked ? '等上一个动作…' : '按这个发回',
            ),
            h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, hint),
          ),
        );
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: '8px 10px',
            borderRadius: 8,
            border: '1px solid var(--dsw-alias-state-warn-primary)',
            background: 'var(--dsw-alias-bg-layer-2)',
          },
        },
        h(
          'div',
          { style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-state-warn-primary)' } },
          `这一步在等你：${prompts.ask}`,
        ),
        h(
          'div',
          { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
          '挑一个框、补两句、点「按这个发回」—— 机器就接着干，不用你从零组织一句话。',
        ),
        section('done', '① 我已经做完了（结果）', done, setDone, '做了什么、结果如何，补在框里'),
        section('idea', '② 我另有想法（不按原计划）', idea, setIdea, '写清改成什么，机器会先改写下一步'),
        locked
          ? h(
              'div',
              { style: { fontSize: 11, color: 'var(--dsw-alias-state-warn-primary)' } },
              `⏳ ${lockWhy || '这张卡有别的写入在跑'} —— 等它返回再发（避免两次写入互相覆盖）。`,
            )
          : null,
      );
    }

    /* ---------------------------------------------------------------- */
    /* 卡内状态的 UI 通知（f-991：连发状态机退役，只留重渲染总线）        */
    /* ---------------------------------------------------------------- */

    // 同一个对话里「谁在跑」与「谁在重新判断」是模块级 Map/Set，改动不会自己触发 React 重渲染；
    // 这些通知就是让卡片立刻变灰/解锁的那一下。它不做任何发送，只是 UI 总线。
    const UI_TICK = {
      listeners: new Set(),
      emit() {
        [...this.listeners].forEach((fn) => {
          try {
            fn();
          } catch {
            /* 某个订阅者失败不该影响别的卡片 */
          }
        });
      },
    };

    function useUiTick() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const fn = () => bump((n) => n + 1);
        UI_TICK.listeners.add(fn);
        return () => UI_TICK.listeners.delete(fn);
      }, []);
      return UI_TICK;
    }

    /** 推进中卡片的停因（只列「谁正占着它」，不再有连发那一档）。 */
    function pullingReasons(item) {
      if (!item || !item.id) return [];
      const reasons = [];
      const op = cardOpOf(item.id);
      if (op) reasons.push(`正在执行「${op.label}」`);
      if (judgingOf(item.id)) reasons.push('正在重新判断');
      const holder = busyOf(sessionOf(item));
      if (holder && holder.itemId === item.id && !op) reasons.push('这个对话正在推进它');
      if (item.live && (item.tone || '') !== 'attention') reasons.push('它的会话 5 分钟内刚有动静');
      return reasons;
    }

    /** 推进中卡片上统一的一句话：为什么点不动、在等什么。 */
    function pullingHint(reasons) {
      const why = (reasons || []).slice(0, 2).join('、');
      return `${why || '它正在被推进'}：这张卡已锁住并折叠（防止两个动作叠在一起），等这一轮跑完自动放开`;
    }

    /* ---------------------------------------------------------------- */
    /* 单对话串行：同一个对话同一时刻只许一条焦点在跑                     */
    /* ---------------------------------------------------------------- */

    /**
     * 有的焦点属于同一个对话。若同时点两条的「发到这条会话」，两条提示会
     * 在同一个对话里叠着排队，上下文就乱了。所以按 sessionId 记一份占用：
     * 谁在这个对话里、正在跑哪条；其余同对话的条目在两个座位上一起锁住。
     */
    const SESSION_BUSY = new Map();

    /** 正在「重新判断」里的条目 id（点击到发送成功之间的窗口，也包含在内）。 */
    const JUDGING = new Set();

    function judgingOf(itemId) {
      return JUDGING.has(itemId);
    }

    function setJudging(itemId, on) {
      if (!itemId) return;
      if (on) JUDGING.add(itemId);
      else JUDGING.delete(itemId);
      UI_TICK.emit();
    }

    function busyOf(sessionId) {
      if (!sessionId) return null;
      return SESSION_BUSY.get(sessionId) || null;
    }

    function setBusy(sessionId, itemId) {
      if (!sessionId) return;
      SESSION_BUSY.set(sessionId, { itemId, at: Date.now() });
      UI_TICK.emit();
    }

    function clearBusy(sessionId, itemId) {
      if (!sessionId) return;
      const current = SESSION_BUSY.get(sessionId);
      if (!current) return;
      // 只有占用者本人能清，避免把别人刚接手的占用清掉
      if (itemId && current.itemId !== itemId) return;
      SESSION_BUSY.delete(sessionId);
      UI_TICK.emit();
    }

    /** 这一个对话此刻是不是正在跑一轮（只能看见已挂载的那个会话）。 */
    function liveRunningSession(props) {
      try {
        const sessions = props && props.services && props.services.sessions;
        const sessionId = props && props.sessionId;
        if (!sessions || typeof sessions.binding !== 'function' || !sessionId) return '';
        const binding = sessions.binding(sessionId);
        if (binding && binding.session && binding.session.getSnapshot().running) return sessionId;
      } catch {
        /* 读不到就当作没在跑，别把界面卡死 */
      }
      return '';
    }

    /** 这条现在能不能操作：同对话里有别人在跑就锁，并说明被谁占着。 */
    function lockReasonFor(item, selfId, runningSession) {
      const sid = sessionOf(item);
      const holder = busyOf(sid);
      if (holder && holder.itemId !== item.id && holder.itemId !== selfId) {
        return `这个对话正在推进「${holder.itemId}」，等它这一轮跑完再发（避免两条提示在同一个对话里叠着）`;
      }
      if (runningSession && sid && sid === runningSession) {
        return '这个对话正在跑一轮，等它跑完再发（避免两条提示叠在一起）';
      }
      return '';
    }

    /* ---------------------------------------------------------------- */
    /* 卡内互斥：一张焦点卡同一时刻只放一个写操作                          */
    /* ---------------------------------------------------------------- */

    /**
     * 为什么要有：决策 / 回填 / 收尾 / 待定 / 复核 / 发送 / 重新判断 都是写账本的动作。
     * 以前它们各自只管自己（有的连自己都不管）：点了「✓ 收尾」，在服务端返回之前
     * 还能再点「⏸ 待定」或另一个选项 —— 两个互相矛盾的写入先后落账，人却被蒙在鼓里。
     *
     * 现在的规则：
     *   1. 同一张卡同时只许一个写操作在跑，其余写入按钮立刻变灰并写明在等什么；
     *   2. 判定用 Map 同步做 —— setState 要等下一帧，双击的第二下会抢在它前面；
     *   3. Map 是模块级的：面板切走再回来、卡片重挂载，正在跑的写入仍然锁着。
     */
    const CARD_OP = new Map();

    function cardOpOf(itemId) {
      return (itemId && CARD_OP.get(itemId)) || null;
    }

    function beginCardOp(itemId, label) {
      if (!itemId) return null;
      const current = CARD_OP.get(itemId);
      if (current) return current;
      const op = { label, at: Date.now() };
      CARD_OP.set(itemId, op);
      UI_TICK.emit();
      return op;
    }

    function endCardOp(itemId, label) {
      const current = CARD_OP.get(itemId);
      if (!current) return;
      // 只让发起者解锁：万一期间被别的动作接手，不要误清别人的锁。
      if (label && current.label !== label) return;
      CARD_OP.delete(itemId);
      UI_TICK.emit();
    }



    async function pollUntil(pred, timeoutMs, stepMs) {
      const start = Date.now();
      for (;;) {
        if (pred()) return true;
        if (Date.now() - start >= timeoutMs) return false;
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setTimeout(resolve, stepMs));
      }
    }

    /** 等目标会话跑完这一轮：先等 running 变 true（确认它真开始），再等它落回 false。 */
    async function waitSessionIdle(props, sessionId, timeoutMs) {
      const sessions = props.services && props.services.sessions;
      if (!sessions || typeof sessions.using !== 'function') return { started: false, finished: true, unavailable: true };
      return sessions.using(sessionId, { source: 'controllerOperation' }, async (reference) => {
        const binding = await reference.ready;
        const session = binding.session;
        const running = () => {
          try {
            return Boolean(session.getSnapshot().running);
          } catch {
            return false;
          }
        };
        const started = await pollUntil(running, 20000, 500);
        if (!started) return { started: false, finished: true };
        const finished = await pollUntil(() => !running(), timeoutMs, 1000);
        return { started: true, finished };
      });
    }

    /** 连发的四种/五种终点：做完、卡在人、到上限、空转、出错。 */
    /** 连续零变化几轮才认定「它其实没在推进」。这不是轮数上限，是防空转。 */
    const SPIN_LIMIT = 5;

    /** 卡内写操作的超时哨兵：网络卡住时用它把人从「永远在转圈」里放出来。 */
    const SLOW_OP = Symbol('focus-board-slow-op');

    const STOP_KIND = {
      all_done: '全部做完',
      need_human: '卡在人身上',
      stopped: '手动停',
      no_progress: '空转（账本没变）',
      send_failed: '发送失败',
      wait_failed: '等待出错',
      round_timeout: '单轮超时',
      ledger_unreadable: '账本读不到',
    };








    /* ---------------------------------------------------------------- */
    /* Seat 1: the composer dock strip                                    */
    /* ---------------------------------------------------------------- */

    /**
     * 人类执行、机器看不见结果的事，给一个回填位：自检清单 + 三态结果 + 证据。
     * 目的是防"凭印象回一句好了"，把错误事实写进账本。
     */
    function FillForm(props) {
      const verify = props.item.verify || {};
      const checklist = Array.isArray(verify.checklist) ? verify.checklist : [];
      const result = verify.result || null;
      const [passed, setPassed] = React.useState([]);
      const [status, setStatus] = React.useState('ok');
      const [evidence, setEvidence] = React.useState('');

      if (result) {
        return h(
          'div',
          { style: { color: 'var(--dsw-alias-label-secondary)', lineHeight: '18px' } },
          `你已回填：${result.status === 'ok' ? '成功' : result.status === 'partial' ? '部分成功' : '失败'}${
            checklist.length ? ` · 自检 ${Array.isArray(result.passed) ? result.passed.length : 0}/${checklist.length}` : ''
          }${result.evidence ? ` · 证据：${result.evidence}` : ''}`,
        );
      }

      const toggle = (entry) =>
        setPassed((prev) => (prev.includes(entry) ? prev.filter((x) => x !== entry) : prev.concat(entry)));

      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            padding: '8px 10px',
            border: '1px dashed var(--dsw-alias-border-l2)',
            borderRadius: 8,
          },
        },
        h(
          'div',
          { style: { color: 'var(--dsw-alias-state-warn-primary)' } },
          '这一步的结果机器看不到，请逐项确认后再回填（别凭印象点「成功」）：',
        ),
        props.locked
          ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, `🔒 ${props.lockWhy || '这张卡有别的动作在跑'}；勾选和输入先锁住，等它返回` )
          : null,
        ...checklist.map((entry, index) =>
          h(
            'label',
            {
              key: `check-${index}`,
              title: props.locked ? props.lockWhy || '这张卡有别的动作在跑，等它返回' : '',
              style: {
                display: 'flex',
                gap: 6,
                alignItems: 'baseline',
                cursor: props.locked ? 'not-allowed' : 'pointer',
                opacity: props.locked ? 0.55 : 1,
              },
            },
            h('input', {
              type: 'checkbox',
              checked: passed.includes(entry),
              disabled: Boolean(props.locked),
              onChange: () => {
                if (props.locked) return;
                toggle(entry);
              },
            }),
            h('span', null, entry),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
          ...['ok', 'partial', 'fail'].map((value) =>
            h(
              'button',
              {
                key: value,
                type: 'button',
                disabled: Boolean(props.locked),
                onClick: () => {
                  if (props.locked) return;
                  setStatus(value);
                },
                title: props.locked ? props.lockWhy || '这张卡有别的动作在跑，等它返回' : '选这次回填的结果',
                style: {
                  padding: '2px 10px',
                  borderRadius: 999,
                  cursor: props.locked ? 'not-allowed' : 'pointer',
                  fontFamily: 'inherit',
                  fontSize: 12,
                  opacity: props.locked ? 0.5 : 1,
                  border: `1px solid ${
                    status === value ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'
                  }`,
                  background: status === value ? 'var(--dsw-alias-bg-layer-2)' : 'var(--dsw-alias-bg-base)',
                  color: status === value ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
                },
              },
              value === 'ok' ? '成功' : value === 'partial' ? '部分成功' : '失败',
            ),
          ),
        ),
        h('input', {
          type: 'text',
          value: evidence,
          disabled: Boolean(props.locked),
          placeholder: '证据：commit / 返回信息 / 一句话说明',
          title: props.locked ? props.lockWhy || '这张卡有别的动作在跑，等它返回' : '',
          onChange: (event) => {
            if (props.locked) return;
            setEvidence(event.target.value);
          },
          style: {
            padding: '4px 8px',
            borderRadius: 6,
            border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-base)',
            color: 'var(--dsw-alias-label-primary)',
            fontFamily: 'inherit',
            fontSize: 12,
            opacity: props.locked ? 0.55 : 1,
          },
        }),
        h(
          'button',
          {
            type: 'button',
            disabled: Boolean(props.locked),
            onClick: () => {
              if (props.locked) return;
              props.onSubmit({ result: status, passed, evidence });
            },
            title: props.locked
              ? props.lockWhy || '这张卡有别的写入在跑，等它返回再回填'
              : '把这次人工执行的结果写进账本',
            style: {
              alignSelf: 'flex-start',
              padding: '3px 12px',
              borderRadius: 6,
              border: '1px solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-base)',
              color: 'var(--dsw-alias-label-primary)',
              fontFamily: 'inherit',
              fontSize: 12,
              opacity: props.locked ? 0.45 : 1,
              cursor: props.locked ? 'not-allowed' : 'pointer',
            },
          },
          props.locked && props.busyLabel === '回填' ? '回填中…' : '回填结果',
        ),
      );
    }

    /** 条带折叠状态跨刷新保留：关一次就一直关着，别每次 F5 又顶上来。 */
    const STRIP_FOLD_KEY = 'dsh-focus-board:strip-folded';

    function readFold() {
      try {
        return localStorage.getItem(STRIP_FOLD_KEY) === '1';
      } catch {
        return false;
      }
    }

    function writeFold(folded) {
      try {
        localStorage.setItem(STRIP_FOLD_KEY, folded ? '1' : '0');
      } catch {
        /* 存不了就只在本次生效 */
      }
    }

    /**
     * 当前选中的是哪个页：对话 / 轨迹 / 焦点台 …
     * 没有公开服务读这个状态，就用两路证据兜底：
     *  1) 标签栏的 ARIA tab（role=tab + aria-selected）；
     *  2) 我们自己的面板在 DOM 里 = 焦点台页正被选中。
     * 两条都读不到就返回空字符串，此时退回「只按手动」——绝不会乱折叠。
     */
    const VIEW_LABELS = new Set(['对话', '轨迹', '焦点台', '画布', '上下文', '并行']);

    function activeViewLabel() {
      try {
        const tabs = document.querySelectorAll('[role="tab"][aria-selected="true"]');
        for (let index = 0; index < tabs.length; index += 1) {
          const text = String(tabs[index].textContent || '').trim();
          // 标签可能带计数（「焦点台 7」），按前缀认。
          let matched = '';
          VIEW_LABELS.forEach((label) => {
            if (matched === '' && (text === label || text.startsWith(label))) matched = label;
          });
          if (matched !== '') return matched;
        }
      } catch {
        /* 读不到就往下走 */
      }
      try {
        // 面板被隐藏（display:none）时 offsetParent/getClientRects 为空，不能只凭存在就判定。
        const panel = document.getElementById('dsh-focus-panel');
        if (panel && panel.getClientRects && panel.getClientRects().length > 0) return '焦点台';
      } catch {
        /* ignore */
      }
      return '';
    }

    // 调度队列的「执行器」：过去只写在「调度」子页里，页面一关就没人消费队列
    // （2026-11-04 实测：j-2/j-3/j-4 从 02:19 挂到 03:47 没动）。现在抽成常驻 hook，
    // 挂到条带与面板两处，用模块级开关保证同一时刻只有一个执行者。
    let RUNNER_BUSY = false;
    // f-235：与宿主侧同步收到 10 分钟 —— 排队超过 10 分钟的提示词，内容多半已经不合时宜。
    const RUNNER_DEAD_JOB_MS = 10 * 60 * 1000;


    function FocusStrip(props) {
      const [board, setBoard, refresh] = useBoard();
      const [status, setStatus] = React.useState('');
      // null = 跟随页面自动；true/false = 你手动压过（换页即失效，重新交给自动）
      const [foldManual, setFoldManual] = React.useState(null);
      const [viewLabel, setViewLabel] = React.useState(activeViewLabel);
      // 探不到当前页时，退回上次你手动选的状态
      const [fallbackFold] = React.useState(readFold);
      const timerRef = React.useRef(null);

      // 自适应折叠：回到「对话」自动展开，离开「对话」自动收起。
      React.useEffect(() => {
        const tick = () => {
          const next = activeViewLabel();
          if (next === viewLabel) return;
          diag({ event: 'view-label', label: next });
          setFoldManual(null); // 换页了，手动的临时状态作废
          setViewLabel(next);
        };
        tick();
        const timer = setInterval(tick, 900);
        return () => clearInterval(timer);
      }, [viewLabel]);

      const autoFolded = viewLabel !== '' && viewLabel !== '对话';
      const folded = foldManual === null ? (viewLabel === '' ? fallbackFold : autoFolded) : foldManual;

      const fold = (next) => {
        setFoldManual(next);
        writeFold(next);
        diag({ event: 'strip-fold', folded: next, view: viewLabel });
      };

      const flash = (text) => {
        setStatus(text);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setStatus(''), 6000);
      };

      React.useEffect(
        () => () => {
          if (timerRef.current) clearTimeout(timerRef.current);
        },
        [],
      );

      const items = board && Array.isArray(board.open) ? board.open : [];

      // 点一下就是发送：不复制、不跳转、不往 composer 写草稿。
      const { sending, textFor, send, toggleEdit, changeDraft, resetDraft, isEditing } = useSender(
        props,
        setBoard,
        flash,
      );
      /**
       * 条带这边同样「一张卡一次只许一个动作」：点 ✓ 之后到账本返回之前，
       * 这张卡的 ✓ / 展开 / 发送都点不动（以前 ✓ 没有任何在途状态，连点两下会写两次）。
       * guard 用 ref 同步判定：双击的第二下抢在 setState 之前。
       */
      const stripGuardRef = React.useRef(new Set());
      const [stripBusyId, setStripBusyId] = React.useState('');
      const finish = async (event, item) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
        if (stripGuardRef.current.has(item.id)) {
          flash(`「${item.id}」正在收尾，等它返回（这张卡已锁）`);
          return;
        }
        stripGuardRef.current.add(item.id);
        setStripBusyId(item.id);
        try {
          const next = await postItem({ id: item.id, status: 'done' });
          diag({ event: 'finish', id: item.id, ok: Boolean(next) });
          if (next) {
            setBoard(next);
            flash(`已把「${item.id}」标记收尾`);
          } else {
            flash(`收尾失败：「${item.id}」未能写入账本`);
          }
        } catch (error) {
          flash(`收尾失败：${String((error && error.message) || error)}`);
        } finally {
          stripGuardRef.current.delete(item.id);
          setStripBusyId('');
        }
      };

      // 条带只服务当前这轮对话：只有本会话的条目出现在输入框上方，其余在顶部面板里。
      // 横向对齐：跟对话输入框同宽同左（望月 2026-11-04）。
      // 所有钩子必须在本组件任何一个 return 之前声明（踩过三次：钩子在早退之后 → 整个 dock 条目被弃用、条带消失）。
      // 横向对齐：直接沿用 DSH 自己的输入框宽度变量，与输入框同一级、同一条 max-width，
      // 这样连"手动拖拽对话宽度"都会自动跟随（--dsh-composer-card-max-width 由 DSH 维护）。
      const [expandedId, setExpandedId] = React.useState('');
      // （活跃自动收缩在 FocusPanel 里做：条带没有 latest，放在这儿会 ReferenceError）
      const mine = items.filter((item) => sessionOf(item) && sessionOf(item) === props.sessionId);
      if (mine.length === 0 && status === '') return null;

      const shown = mine.slice(0, 3);
      const rest = mine.length - shown.length;

      /** 取该条目「现在处在哪一步」：优先 doing，其次 blocked，再次下一个 todo。 */
      const currentStep = (item) => {
        const steps = Array.isArray(item.plan) ? item.plan : [];
        const doing = steps.find((step) => step.state === 'doing');
        if (doing) return { glyph: '▶', text: doing.title, muted: false };
        const blocked = steps.find((step) => step.state === 'blocked');
        if (blocked) return { glyph: '!', text: blocked.title, muted: false };
        const nextTodo = steps.find((step) => step.state === 'todo');
        if (nextTodo) return { glyph: '○', text: nextTodo.title, muted: true };
        return null;
      };

      // 横向对齐：跟对话输入框同宽同左（美观要求，望月 2026-11-04）。
      // 做法是量一次 composer 的实际矩形，并用 setInterval/窗口事件跟着变；
      // 找不到输入框就退回 100% 宽，绝不让条带因此消失。
      return h(
        'div',
        {
          className: 'dsh-focus-board-strip',
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            boxSizing: 'border-box',
            // 与 composer 卡同一个 max-width（DSH 拖拽调宽时改的就是这个变量），并居中
            width: '100%',
            maxWidth: 'var(--dsh-composer-card-max-width, var(--dsh-chat-content-width, 100%))',
            marginLeft: 'auto',
            marginRight: 'auto',
            padding: folded ? '6px 10px' : '10px 12px',
            border: '1px solid var(--dsw-alias-border-l1)',
            borderRadius: 10,
            background: 'var(--dsw-alias-bg-layer-1)',
            color: 'var(--dsw-alias-label-primary)',
            fontFamily: 'inherit',
            fontSize: 12,
          },
        },
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              color: 'var(--dsw-alias-label-secondary)',
            },
          },
          h('span', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, '本会话焦点'),
          h('span', null, `${mine.length} 项`),
          h(
            'span',
            { style: { marginLeft: 'auto' } },
            status !== ''
              ? status
              : folded
                ? ''
                : '点「▶ 发到这条会话」直接送出提示词（不跳转）；全部条目在顶部「焦点台」页',
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => fold(!folded),
              title: folded
                ? `展开条带（现在这一页是「${viewLabel || '未知'}」，回到对话会自动展开）`
                : '收起条带；回到对话会自动展开',
              style: {
                flex: '0 0 auto',
                padding: '1px 8px',
                borderRadius: 6,
                border: '1px solid var(--dsw-alias-border-l1)',
                background: 'transparent',
                color: 'var(--dsw-alias-label-secondary)',
                fontFamily: 'inherit',
                fontSize: 12,
                cursor: 'pointer',
              },
            },
            folded ? '▸ 展开' : '▾ 收起',
          ),
        ),
        ...(folded
          ? []
          : [
              ...shown.map((item) => {
          const isSuperRow = Boolean(board && board.superFocus && board.superFocus.id === item.id);
          const step = currentStep(item);
          const progress =
            item.progress && item.progress.total ? `${item.progress.done}/${item.progress.total}` : '';
          const badge = ownerBadge(item);
          // 推进中：整条变灰、不许展开、右上角换成微动态图标（望月 2026-11-05）。
          const pulling = pullingReasons(item);
          if (stripBusyId === item.id) pulling.push('正在收尾');
          const locked = pulling.length > 0;
          const lockHint = pullingHint(pulling);
          const expanded = !locked && expandedId === item.id;
          return h(
            'div',
            {
              key: item.id,
              onClick: () => {
                if (locked) {
                  flash(lockHint);
                  return;
                }
                setExpandedId((prev) => (prev === item.id ? '' : item.id));
              },
              title: locked ? lockHint : expanded ? '点标题收起' : '点标题展开这一条（一次只展开一条）',
              className: locked ? 'fb-pulling' : '',
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                padding: expanded ? '8px 10px' : '3px 10px',
                // 超级焦点（f-370）：就在它自己的位置上做特别显示，不另开一行。
                border: isSuperRow
                  ? '2px solid #f59e0b'
                  : `1px ${locked ? 'dashed' : 'solid'} ${
                      expanded ? 'var(--dsw-alias-border-l2)' : 'var(--dsw-alias-border-l1)'
                    }`,
                borderRadius: 8,
                background: isSuperRow
                  ? 'linear-gradient(90deg, rgba(245,158,11,.14), rgba(245,158,11,.03))'
                  : expanded
                    ? 'var(--dsw-alias-bg-base)'
                    : 'transparent',
                cursor: locked ? 'not-allowed' : 'pointer',
                opacity: locked ? 0.6 : 1,
                filter: locked ? 'saturate(0.45)' : 'none',
              },
            },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              dot(item.status),
              h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, item.id),
              isSuperRow
                ? h(
                    'span',
                    {
                      title: '超级焦点（全账本唯一，最高调度优先）',
                      style: {
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 3,
                        padding: '0 7px 0 3px',
                        borderRadius: 999,
                        background: 'rgba(245,158,11,.18)',
                        border: '1px solid #f59e0b',
                        color: '#b45309',
                        fontWeight: 800,
                        whiteSpace: 'nowrap',
                        fontSize: 10,
                      },
                    },
                    h('span', { style: { fontSize: 15, lineHeight: 1.1 } }, '★'),
                    '超级焦点',
                  )
                : null,
              h(
                'span',
                {
                  style: isSuperRow
                    ? { fontWeight: 800, fontSize: 13, color: '#b45309' }
                    : { fontWeight: 600, fontSize: 13 },
                },
                item.title,
              ),
              h(
                'span',
                {
                  style: {
                    marginLeft: 'auto',
                    flex: '0 0 auto',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    color: badge.color,
                  },
                  title: badge.title,
                },
                h('span', null, badge.text),
                progress !== '' ? h('span', null, progress) : null,
                item.review && item.review !== 'fresh' ? h('span', { title: '需要重新审视' }, '⚠') : null,
                locked
                  ? h(
                      'span',
                      { title: lockHint, className: 'fb-spin', style: { opacity: 0.8 } },
                      '◌',
                    )
                  : h(
                      'span',
                      {
                        role: 'button',
                        tabIndex: 0,
                        onClick: (event) => {
                          if (locked) {
                            if (event && event.stopPropagation) event.stopPropagation();
                            flash(lockHint);
                            return;
                          }
                          finish(event, item);
                        },
                        style: { opacity: 0.7, padding: '0 2px', cursor: 'pointer' },
                        title: stripBusyId === item.id ? '正在收尾，等它返回' : '标记收尾',
                      },
                      stripBusyId === item.id ? '…' : '✓',
                    ),
                h('span', { style: { opacity: 0.7 } }, expanded ? '▴' : '▾'),
              ),
            ),
            expanded && step
              ? h(
                  'div',
                  {
                    style: {
                      color: step.muted
                        ? 'var(--dsw-alias-label-secondary)'
                        : 'var(--dsw-alias-brand-primary)',
                    },
                  },
                  `${step.glyph} ${step.text}`,
                )
              : null,
            expanded && item.next
              ? h(
                  'div',
                  {
                    style: {
                      color: 'var(--dsw-alias-label-secondary)',
                      lineHeight: '18px',
                      display: '-webkit-box',
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: 'vertical',
                      overflow: 'hidden',
                    },
                  },
                  nextLine(item),
                )
              : null,
            expanded && (item.kind || 'task') === 'clarify' && item.issueCount
              ? h(
                  'div',
                  {
                    style: {
                      color: 'var(--dsw-alias-state-warn-primary)',
                      lineHeight: '18px',
                      display: '-webkit-box',
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: 'vertical',
                      overflow: 'hidden',
                    },
                  },
                  `⚠ 待澄清 ${item.issueCount} 处：${(item.issues && item.issues[0] && item.issues[0].point) || ''}`,
                )
              : null,
            expanded
              ? h(
                  'div',
                  { onClick: (event) => event.stopPropagation(), style: { display: 'contents' } },
                  h(PromptSend, {
                  compact: true,
              text: textFor(item),
              editing: isEditing(item),
              busy: sending === item.id,
              lockWhy: lockReasonFor(item, '', liveRunningSession(props)),
              cardLocked: locked,
              cardLockWhy: lockHint,
              sentAt: item.sent && item.sent.at ? item.sent.at : 0,
              onChange: (value) => changeDraft(item, value),
              onToggleEdit: () => toggleEdit(item),
              onReset: () => resetDraft(item),
              onSend: () => send(item),
                  }),
                )
              : null,
          );
        }),
              rest > 0
                ? h(
                    'div',
                    { style: { color: 'var(--dsw-alias-label-secondary)' } },
                    `另有 ${rest} 项属于本会话，去顶部「焦点台」页看`,
                  )
                : null,
            ]),
      );
    }

    /* ---------------------------------------------------------------- */
    /* Seat 2: the full panel (beside 对话 / 轨迹)                        */
    /* ---------------------------------------------------------------- */

    /* ---------------------------------------------------------------- */
    /* 焦点台的子面板：授权台                                             */
    /* ---------------------------------------------------------------- */

    const GRANT_MODE_LABEL = { always: '永久授权', timed: '限时', ask: '总是询问', never: '不授权' };

    /**
     * 就地授权控件：和「授权台」里那一行同款（四档 + 限时天数 + 备注 + 状态），
     * 放在焦点卡片里，缺授权的条目不用跳页。台账里还没这一项也能一键登记（ask 起步）。
     */
    function InlineGrant(props) {
      const grant = props.grant || null;
      const category = String(props.category || (grant && grant.category) || '');
      // 卡上已有别的写操作在跑：授权四档也一起锁（它们同样会写账本）。
      const locked = Boolean(props.locked);
      const lockWhy = String(props.lockWhy || '这张卡有别的写入在跑，等它返回再改授权');
      const [days, setDays] = React.useState(() => Number((grant && grant.days) || 1));
      const [note, setNote] = React.useState(() => String((grant && grant.note) || ''));
      const [busy, setBusy] = React.useState('');
      const [flash, setFlash] = React.useState('');
      // 注意：hooks 全部在 return 之前，别把 useState 放到条件分支后面（RULE 23）。
      const save = async (mode) => {
        if (busy || locked) return;
        setBusy(mode);
        setFlash('');
        try {
          const response = await fetch(`${API}grant`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              action: 'set',
              id: grant ? grant.id : '',
              category,
              name: (grant && grant.name) || category,
              mode,
              days,
              note,
            }),
          });
          const payload = await response.json();
          setFlash(`已改成「${GRANT_MODE_LABEL[mode] || mode}」`);
          if (props.onSaved) props.onSaved(payload);
        } catch (error) {
          setFlash(`保存失败：${String((error && error.message) || error)}`);
        } finally {
          setBusy('');
        }
      };
      const mode = grant ? grant.mode : '';
      const stateLabel = grant && grant.state ? grant.state.label : '台账里还没有这一项';
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            padding: '10px 12px',
            border: '1px dashed var(--dsw-alias-state-warn-primary)',
            borderRadius: 8,
            background: 'var(--dsw-alias-bg-layer-1)',
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { fontWeight: 600, color: 'var(--dsw-alias-state-warn-primary)' } }, '缺授权 · 就地改'),
          grant ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' } }, grant.id) : null,
          h('span', { style: { fontWeight: 600 } }, (grant && grant.name) || category || '未命名权限项'),
          category
            ? h(
                'span',
                {
                  style: {
                    padding: '1px 7px',
                    borderRadius: 999,
                    fontSize: 11,
                    color: 'var(--dsw-alias-label-secondary)',
                    border: '1px solid var(--dsw-alias-border-l1)',
                  },
                },
                category,
              )
            : null,
          h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, `现在：${stateLabel}`),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
          ...['always', 'timed', 'ask', 'never'].map((value) =>
            h(
              'button',
              {
                key: value,
                type: 'button',
                disabled: Boolean(busy) || locked,
                onClick: () => save(value),
                title: locked
                  ? lockWhy
                  : `把 ${grant ? grant.id : category} 的机制改成「${GRANT_MODE_LABEL[value]}」`,
                style: {
                  ...BUTTON_STYLE,
                  border: `1px solid ${mode === value ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'}`,
                  color: mode === value ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-primary)',
                  fontWeight: mode === value ? 600 : 400,
                  opacity: locked ? 0.45 : busy && busy !== value ? 0.5 : 1,
                  cursor: locked || busy ? 'not-allowed' : 'pointer',
                },
              },
              busy === value ? '保存中…' : GRANT_MODE_LABEL[value],
            ),
          ),
          h(
            'span',
            { style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
            '限时',
            h('input', {
              type: 'number',
              min: 1,
              max: 365,
              value: days,
              onChange: (event) => setDays(Math.max(1, Math.min(365, Number(event.target.value) || 1))),
              style: { width: 54, padding: '2px 6px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1)', background: 'transparent', color: 'inherit', fontFamily: 'inherit' },
            }),
            '天',
          ),
        ),
        h('input', {
          type: 'text',
          value: note,
          placeholder: '备注（为什么授权 / 范围）',
          onChange: (event) => setNote(event.target.value),
          style: {
            padding: '3px 8px',
            borderRadius: 6,
            border: '1px solid var(--dsw-alias-border-l1)',
            background: 'transparent',
            color: 'inherit',
            fontFamily: 'inherit',
            fontSize: 12,
          },
        }),
        locked
          ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-state-warn-primary)' } }, `⏳ ${lockWhy}`)
          : null,
        flash
          ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, flash)
          : null,
      );
    }

    // 授权可绑定到具体项目（scope=[项目名]）：部署这类动作每个项目的宽严可以不同。
    const PROJECTS = [
      'supercompute',
      'superportal',
      'superfocus',
      'superingest',
      'supergate',
      'superkeen',
      'supertune',
      'superassets',
    ];
    const GRANT_STATE_COLOR = {
      allow: 'var(--dsw-alias-state-success-primary)',
      ask: 'var(--dsw-alias-label-secondary)',
      deny: 'var(--dsw-alias-state-warn-primary)',
      expired: 'var(--dsw-alias-state-warn-primary)',
    };

    /** 从 conv: 引用里取出会话 id：conv:b90f60@令牌 / conv:b90f60 */
    function secretJumpTarget(ref) {
      const match = /^conv:([^@\s]+)/i.exec(String(ref || ''));
      return match ? match[1] : '';
    }

    /**
     * 授权台：只放「授权记录」，不放令牌/密码本体。
     * 机制四档可逐条改，限时到期自动失效；同类问题机器按 category 直接查表。
     */
    function GrantsPanel(props) {
      const [store, setStore] = React.useState(null);
      const [notice, setNotice] = React.useState('');
      const [days, setDays] = React.useState({});
      const [draft, setDraft] = React.useState({ name: '', category: '', project: '' });
      const [pendingDelete, setPendingDelete] = React.useState('');
      const [editing, setEditing] = React.useState('');
      const [secretDraft, setSecretDraft] = React.useState({ ref: '', note: '' });
      const timerRef = React.useRef(null);

      const say = (text) => {
        setNotice(text);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setNotice(''), 7000);
      };

      React.useEffect(
        () => () => {
          if (timerRef.current) clearTimeout(timerRef.current);
        },
        [],
      );

      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          const next = await getGrants();
          if (alive && next) setStore(next);
        };
        load();
        const timer = setInterval(load, POLL_MS);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);

      const write = async (payload, okText) => {
        const next = await postGrant(payload);
        diag({ event: 'grant-write', action: payload.action, id: payload.id, ok: Boolean(next) });
        if (next) {
          setStore(next);
          say(okText);
        } else {
          say('写入失败：授权台账没响应');
        }
      };

      const grants = store && Array.isArray(store.grants) ? store.grants : [];
      const counts = (store && store.counts) || { total: 0, allow: 0, ask: 0, deny: 0, expired: 0 };
      const dayFor = (grant) => Number(days[grant.id]) || Number(grant.days) || 7;

      const startEdit = (grant) => {
        setEditing(grant.id);
        setSecretDraft({ ref: grant.secretRef || '', note: grant.secretNote || '' });
      };

      /** conv: 引用一键跳过去 —— 凭据在那边，但别把它贴回来。 */
      const jumpTo = (grant) => {
        const target = secretJumpTarget(grant.secretRef);
        if (target === '') {
          say('这条引用里没有会话 id');
          return;
        }
        const workspace = props && props.services && props.services.uiWorkspace;
        if (!workspace || typeof workspace.openSession !== 'function') {
          say('uiWorkspace.openSession 不可用，跳不过去');
          return;
        }
        try {
          workspace.openSession(target);
          diag({ event: 'grant-jump', id: grant.id, target });
          say('已切到那段对话；取到凭据后用它就行，别贴回面板');
        } catch (error) {
          say(`跳转失败：${String((error && error.message) || error)}`);
        }
      };

      const chip = (label, active, onClick, extra) =>
        h(
          'button',
          {
            type: 'button',
            key: label,
            onClick,
            style: {
              padding: '3px 10px',
              borderRadius: 999,
              border: `1px solid ${active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'}`,
              background: active ? 'var(--dsw-alias-bg-layer-2)' : 'var(--dsw-alias-bg-layer-1)',
              color: active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
              fontFamily: 'inherit',
              fontSize: 12,
              cursor: 'pointer',
              ...extra,
            },
          },
          label,
        );

      const card = (grant) => {
        const settingTimed = grant.mode === 'timed';
        return h(
          'div',
          {
            key: grant.id,
            id: `grant-card-${grant.id}`,
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              padding: '10px 12px',
              border: '1px solid var(--dsw-alias-border-l1)',
              borderRadius: 10,
              background: 'var(--dsw-alias-bg-layer-1)',
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' } }, grant.id),
            h('span', { style: { fontWeight: 600 } }, grant.name),
            grant.category
              ? h(
                  'span',
                  {
                    style: {
                      padding: '0 6px',
                      borderRadius: 999,
                      border: '1px solid var(--dsw-alias-border-l1)',
                      color: 'var(--dsw-alias-label-secondary)',
                      fontSize: 11,
                    },
                  },
                  grant.category,
                )
              : null,
            h(
              'span',
              { style: { marginLeft: 'auto', color: GRANT_STATE_COLOR[grant.state.code] || 'inherit', fontWeight: 600 } },
              grant.state.label,
            ),
          ),
          // 凭据地址（不是凭据本体）+ 现在能不能取到 + 一键跳到那段对话
          (() => {
            const secret = grant.secret || { kind: 'none', label: '未登记', target: '', present: null };
            const presenceText =
              secret.present === true ? '✔ 已就位' : secret.present === false ? '✖ 取不到' : secret.kind === 'none' ? '' : '需你确认';
            const canJump = secret.kind === 'conv' && secretJumpTarget(grant.secretRef) !== '';
            return h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', color: 'var(--dsw-alias-label-secondary)' } },
              grant.scope.length > 0 ? h('span', null, `范围：${grant.scope.join(' / ')}`) : null,
              h(
                'span',
                {
                  title: '这是「去哪里取」的地址，不是凭据本体；取值只在命令里用，不打印、不落盘',
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '1px 8px',
                    borderRadius: 999,
                    border: '1px solid var(--dsw-alias-border-l1)',
                    fontSize: 12,
                  },
                },
                h('span', null, secret.kind === 'none' ? '凭据：未登记' : `${secret.label}：${grant.secretRef}`),
                presenceText !== ''
                  ? h(
                      'span',
                      {
                        style: {
                          color:
                            secret.present === false
                              ? 'var(--dsw-alias-state-warn-primary)'
                              : 'var(--dsw-alias-label-secondary)',
                        },
                      },
                      presenceText,
                    )
                  : null,
              ),
              canJump
                ? h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => jumpTo(grant),
                      style: { ...BUTTON_STYLE, padding: '1px 8px' },
                    },
                    '跳到那段对话',
                  )
                : null,
              h(
                'button',
                { type: 'button', onClick: () => startEdit(grant), style: { ...BUTTON_STYLE, padding: '1px 8px' } },
                editing === grant.id ? '收起引用编辑' : '改引用',
              ),
              grant.note ? h('span', null, grant.note) : null,
            );
          })(),
          editing === grant.id
            ? h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                h('input', {
                  placeholder: 'env:NAME / file:~/.dsh/secrets/focus-board.env#KEY / conv:会话id / mem:id',
                  value: secretDraft.ref,
                  onChange: (event) => setSecretDraft((prev) => ({ ...prev, ref: event.target.value })),
                  style: {
                    flex: '1 1 320px',
                    padding: '4px 8px',
                    borderRadius: 6,
                    border: '1px solid var(--dsw-alias-border-l1)',
                    background: 'var(--dsw-alias-bg-base)',
                    color: 'var(--dsw-alias-label-primary)',
                    fontFamily: 'inherit',
                    fontSize: 12,
                  },
                }),
                h('input', {
                  placeholder: '取用说明（不写值）',
                  value: secretDraft.note,
                  onChange: (event) => setSecretDraft((prev) => ({ ...prev, note: event.target.value })),
                  style: {
                    flex: '1 1 200px',
                    padding: '4px 8px',
                    borderRadius: 6,
                    border: '1px solid var(--dsw-alias-border-l1)',
                    background: 'var(--dsw-alias-bg-base)',
                    color: 'var(--dsw-alias-label-primary)',
                    fontFamily: 'inherit',
                    fontSize: 12,
                  },
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => {
                      write(
                        { action: 'set', id: grant.id, secretRef: secretDraft.ref, secretNote: secretDraft.note },
                        `已更新「${grant.name}」的凭据地址`,
                      );
                      setEditing('');
                    },
                    style: { ...BUTTON_STYLE, border: '1px solid var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-brand-primary)' },
                  },
                  '保存',
                ),
                h('button', { type: 'button', onClick: () => setEditing(''), style: BUTTON_STYLE }, '取消'),
              )
            : null,
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            ...['always', 'timed', 'ask', 'never'].map((mode) =>
              chip(
                mode === 'timed' && settingTimed ? `限时 ${grant.state.daysLeft || dayFor(grant)} 天` : GRANT_MODE_LABEL[mode],
                grant.mode === mode,
                () =>
                  write(
                    { action: 'set', id: grant.id, mode, days: mode === 'timed' ? dayFor(grant) : undefined },
                    `已把「${grant.name}」改成 ${GRANT_MODE_LABEL[mode]}`,
                  ),
              ),
            ),
            h('input', {
              type: 'number',
              min: 1,
              max: 3650,
              value: dayFor(grant),
              title: '限时天数',
              onChange: (event) =>
                setDays((prev) => ({ ...prev, [grant.id]: Math.max(1, Math.min(3650, Number(event.target.value) || 1)) })),
              style: {
                width: 62,
                padding: '2px 6px',
                borderRadius: 6,
                border: '1px solid var(--dsw-alias-border-l1)',
                background: 'var(--dsw-alias-bg-base)',
                color: 'var(--dsw-alias-label-primary)',
                fontFamily: 'inherit',
                fontSize: 12,
              },
            }),
            h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, '天'),
            h(
              'button',
              {
                type: 'button',
                onClick: () => {
                  if (pendingDelete === grant.id) {
                    write({ action: 'remove', id: grant.id }, `已删除授权「${grant.name}」`);
                    setPendingDelete('');
                    return;
                  }
                  setPendingDelete(grant.id);
                  setTimeout(() => setPendingDelete((current) => (current === grant.id ? '' : current)), 4000);
                },
                style: {
                  marginLeft: 'auto',
                  padding: '3px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l1)',
                  background: 'transparent',
                  color: pendingDelete === grant.id ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)',
                  fontFamily: 'inherit',
                  fontSize: 12,
                  cursor: 'pointer',
                },
              },
              pendingDelete === grant.id ? '再点一次确认删除' : '删除',
            ),
          ),
          Array.isArray(grant.history) && grant.history.length > 0
            ? h(
                'div',
                { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } },
                `改动史：${grant.history
                  .slice(-3)
                  .map((entry) => `${agoText(entry.at)} ${entry.from || '—'}→${entry.to}${entry.days ? ` ${entry.days}天` : ''}`)
                  .join('；')}`,
              )
            : null,
        );
      };

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          h(
            'span',
            { style: { color: 'var(--dsw-alias-label-secondary)' } },
            `${counts.total} 条 · 有效 ${counts.allow} · 询问 ${counts.ask} · 不授权 ${counts.deny} · 过期 ${counts.expired}`,
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => getGrants().then((next) => next && setStore(next)),
              style: {
                marginLeft: 'auto',
                padding: '3px 10px',
                borderRadius: 6,
                border: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-1)',
                color: 'var(--dsw-alias-label-primary)',
                fontFamily: 'inherit',
                fontSize: 12,
                cursor: 'pointer',
              },
            },
            '刷新',
          ),
        ),
        h(
          'div',
          {
            style: {
              padding: '8px 10px',
              border: '1px dashed var(--dsw-alias-border-l1)',
              borderRadius: 8,
              color: 'var(--dsw-alias-label-secondary)',
              fontSize: 12,
              lineHeight: '18px',
            },
          },
          '这里只存「授权记录」：谁 / 哪一类 / 什么范围 / 什么机制 / 到哪天。令牌与密码本体不进这里，只记「去哪里取」的地址 —— 红线要求凭据不住在仓库或对话里。',
          h(
            'div',
            { style: { marginTop: 4 } },
            '地址写法：env:NAME（.env）· file:~/.dsh/secrets/focus-board.env#KEY（本地文件，不进任何仓库）· conv:会话id（某段历史对话，可一键跳过去）· mem:|hindsight:|engram:id（记忆条目）· keychain:NAME。只看不抄：取值只在命令里用，不打印、不落盘。',
          ),
          h(
            'div',
            { style: { marginTop: 4 } },
            '同一条 category 只需登记一次：机器每步先查表，永久/限时内直接执行，不授权直接拒绝，总是询问才来问你。',
          ),
        ),
        notice !== '' ? h('div', { style: { color: 'var(--dsw-alias-brand-primary)' } }, notice) : null,
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('input', {
            placeholder: '新授权点：一句话，如「git push 到 gitee」',
            value: draft.name,
            onChange: (event) => setDraft((prev) => ({ ...prev, name: event.target.value })),
            style: { flex: '1 1 240px', padding: '4px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)', fontFamily: 'inherit', fontSize: 12 },
          }),
          h('input', {
            placeholder: 'category，如 git-push',
            value: draft.category,
            onChange: (event) => setDraft((prev) => ({ ...prev, category: event.target.value })),
            style: { width: 160, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)', fontFamily: 'inherit', fontSize: 12 },
          }),
          h(
            'select',
            {
              value: draft.project,
              onChange: (event) => setDraft((prev) => ({ ...prev, project: event.target.value })),
              title: '选项目 = 这条授权只对该项目生效；不选 = 全局',
              style: { padding: '4px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)', fontFamily: 'inherit', fontSize: 12 },
            },
            h('option', { value: '' }, '全局（不限项目）'),
            ...PROJECTS.map((project) => h('option', { key: project, value: project }, project)),
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => {
                if (draft.name.trim() === '') {
                  say('先写一句这是什么操作');
                  return;
                }
                write(
                  {
                    action: 'set',
                    name: draft.name.trim(),
                    category: draft.category.trim(),
                    // 选了项目 = 这条授权只对该项目生效（scope 是项目名）；不选 = 全局
                    scope: draft.project ? [draft.project] : [],
                    mode: 'ask',
                  },
                  draft.project
                    ? `已新增「${draft.name.trim()}」，只对 ${draft.project} 生效，默认「总是询问」`
                    : `已新增「${draft.name.trim()}」，默认「总是询问」`,
                );
                setDraft({ name: '', category: '', project: '' });
              },
              style: {
                padding: '4px 12px',
                borderRadius: 6,
                border: '1px solid var(--dsw-alias-brand-primary)',
                color: 'var(--dsw-alias-brand-primary)',
                background: 'var(--dsw-alias-bg-base)',
                fontFamily: 'inherit',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              },
            },
            '+ 新建授权点',
          ),
        ),
        grants.length === 0
          ? h(
              'div',
              {
                style: {
                  padding: '24px',
                  border: '1px dashed var(--dsw-alias-border-l1)',
                  borderRadius: 10,
                  color: 'var(--dsw-alias-label-secondary)',
                },
              },
              '还没有授权记录。新增一条后，同类操作机器会按机制直接判断，不再每次问你。',
            )
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } }, ...grants.map(card)),
      );
    }

    /** 习惯：把它学到的选择摊开，阈值可调（不再是藏起来的常量）。 */
    /* ---------------------------------------------------------------- */
    /* 人类交互子看板：只列「等望月动手」的事                              */
    /* ---------------------------------------------------------------- */
    const HUMAN_STALL_LABEL = {
      human: '等你操作',
      authorization: '等你授权',
      policy: '被规则拦住',
    };

    /** 这条是不是在等望月？卡点在他身上，或需要他回填/拍板。 */
    function needsHuman(item) {
      const owner = item.stall && item.stall.owner ? item.stall.owner : '';
      if (HUMAN_STALL_LABEL[owner]) return true;
      const verify = item.verify || {};
      if ((verify.mode === 'human' || verify.mode === 'blind') && !verify.result) return true;
      return item.kind === 'clarify' || (item.kind === 'choice' && !item.decision);
    }

    function HumanPanel(props) {
      const [board, setBoard] = React.useState(null);
      const [ticked, setTicked] = React.useState({});
      const [evidence, setEvidence] = React.useState({});
      const [notice, setNotice] = React.useState('');
      const [busyId, setBusyId] = React.useState('');
      // 同步判定用：state 要等下一帧，双击的第二下会抢在前面。
      const guardRef = React.useRef(new Set());
      const timerRef = React.useRef(null);

      const say = (text) => {
        setNotice(text);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setNotice(''), 8000);
      };

      React.useEffect(
        () => () => {
          if (timerRef.current) clearTimeout(timerRef.current);
        },
        [],
      );

      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          const next = await getBoard();
          if (alive && next) setBoard(next);
        };
        load();
        const timer = setInterval(load, POLL_MS);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);

      /**
       * 人工子看板也是「一张卡一个写操作」：回填（成功/部分/失败）与决策共用同一把锁，
       * 点了一个之后其余按钮立刻禁用并说明在等什么。
       */
      const runHumanOp = async (item, label, fn) => {
        if (guardRef.current.has(item.id)) {
          say(`「${item.id}」正在处理「${label}」，等它返回再点（这张卡其余按钮已锁）`);
          return;
        }
        guardRef.current.add(item.id);
        setBusyId(item.id);
        try {
          await fn();
        } catch (error) {
          say(`「${label}」失败：${String((error && error.message) || error)}`);
        } finally {
          guardRef.current.delete(item.id);
          setBusyId('');
        }
      };

      const fill = (item, result) =>
        runHumanOp(item, '回填', async () => {
          const verify = item.verify || {};
          const list = Array.isArray(verify.checklist) ? verify.checklist : [];
          const picked = ticked[item.id] || {};
          const passed = list.filter((_entry, index) => picked[index]);
          const next = await postItem({
            id: item.id,
            status: 'fill',
            result,
            passed: passed.length ? passed : list,
            evidence: evidence[item.id] || '',
          });
          diag({ event: 'human-fill', id: item.id, result, ok: Boolean(next) });
          if (next) {
            setBoard(next);
            say(result === 'ok' ? `「${item.id}」已回填成功，卡点解除` : `「${item.id}」已记下 ${result}，等你确认下一步`);
          } else {
            say('回填失败：账本没响应');
          }
        });

      const decide = (item, optionId) =>
        runHumanOp(item, '决策', async () => {
          const next = await postItem({ id: item.id, status: 'decide', optionId });
          diag({ event: 'human-decide', id: item.id, optionId, ok: Boolean(next) });
          if (next) {
            setBoard(next);
            say(`「${item.id}」已按你选的方案记录下来`);
          } else {
            say('记录选择失败');
          }
        });

      const items = board && Array.isArray(board.open) ? board.open : [];
      const waiting = items.filter(needsHuman);

      const button = (label, onClick, primary, disabled, title) =>
        h(
          'button',
          {
            type: 'button',
            disabled: Boolean(disabled),
            onClick: () => {
              if (disabled) return;
              onClick();
            },
            title: title || label,
            style: {
              padding: '3px 10px',
              borderRadius: 6,
              border: `1px solid ${primary ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'}`,
              background: 'transparent',
              color: primary ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
              fontFamily: 'inherit',
              fontSize: 12,
              opacity: disabled ? 0.45 : 1,
              cursor: disabled ? 'not-allowed' : 'pointer',
            },
          },
          label,
        );

      const cardOne = (item) => {
        const verify = item.verify || {};
        const checklist = Array.isArray(verify.checklist) ? verify.checklist : [];
        const picked = ticked[item.id] || {};
        const options = Array.isArray(item.options) ? item.options : [];
        // 这张卡正在写账本：本卡其余按钮一起禁用，并写明为什么。
        const busy = busyId === item.id;
        const busyWhy = '这张卡的上一个动作还在跑，等它返回再点（避免两次写入互相覆盖）';
        return h(
          'div',
          {
            key: item.id,
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              padding: '10px 12px',
              border: '1px solid var(--dsw-alias-border-l1)',
              borderRadius: 10,
              background: 'var(--dsw-alias-bg-layer-1)',
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            dot(item.status),
            h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, item.id),
            h('span', { style: { fontWeight: 600 } }, item.title),
            h(
              'span',
              {
                style: {
                  marginLeft: 'auto',
                  color: 'var(--dsw-alias-state-warn-primary)',
                  fontSize: 12,
                },
              },
              HUMAN_STALL_LABEL[(item.stall && item.stall.owner) || ''] || '等你回填',
            ),
          ),
          item.stall && item.stall.note
            ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, `在等：${item.stall.note}`)
            : null,
          item.next ? h('div', { style: { fontSize: 12, lineHeight: '18px' } }, `下一步：${item.next}`) : null,
          busy
            ? h(
                'div',
                { style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-warn-primary)' } },
                '⏳ 正在处理这张卡的上一个动作… 回填 / 决策按钮已一起锁住，等它返回再点。',
              )
            : null,
          options.length
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                ...options.map((option) =>
                  h(
                    'div',
                    { key: option.id, style: { display: 'flex', alignItems: 'center', gap: 8 } },
                    button(
                      `${option.recommended ? '★ ' : ''}${option.id}. ${option.label}`,
                      () => decide(item, option.id),
                      Boolean(option.recommended),
                      busy,
                      busy ? busyWhy : '',
                    ),
                    option.note ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11 } }, option.note) : null,
                  ),
                ),
              )
            : null,
          checklist.length
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
                ...checklist.map((entry, index) =>
                  h(
                    'label',
                    {
                      key: `${item.id}-${index}`,
                      title: busy ? busyWhy : '',
                      style: {
                        display: 'flex',
                        gap: 6,
                        alignItems: 'flex-start',
                        fontSize: 12,
                        cursor: busy ? 'not-allowed' : 'pointer',
                        opacity: busy ? 0.55 : 1,
                      },
                    },
                    h('input', {
                      type: 'checkbox',
                      checked: Boolean(picked[index]),
                      disabled: busy,
                      onChange: () => {
                        if (busy) return;
                        setTicked((prev) => {
                          const mine = { ...(prev[item.id] || {}) };
                          mine[index] = !mine[index];
                          return { ...prev, [item.id]: mine };
                        });
                      },
                    }),
                    h('span', null, entry),
                  ),
                ),
                h('input', {
                  placeholder: '证据（提交号 / 返回码 / 界面截图说明）',
                  value: evidence[item.id] || '',
                  disabled: busy,
                  title: busy ? busyWhy : '',
                  onChange: (event) => {
                    if (busy) return;
                    setEvidence((prev) => ({ ...prev, [item.id]: event.target.value }));
                  },
                  style: {
                    marginTop: 4,
                    padding: '4px 8px',
                    borderRadius: 6,
                    border: '1px solid var(--dsw-alias-border-l1)',
                    background: 'var(--dsw-alias-bg-base)',
                    color: 'var(--dsw-alias-label-primary)',
                    fontFamily: 'inherit',
                    fontSize: 12,
                    opacity: busy ? 0.55 : 1,
                  },
                }),
                h(
                  'div',
                  { style: { display: 'flex', gap: 6, marginTop: 4 } },
                  button('✓ 全部做完了（回填成功）', () => fill(item, 'ok'), true, busy, busy ? busyWhy : ''),
                  button('部分完成', () => fill(item, 'partial'), false, busy, busy ? busyWhy : ''),
                  button('没做成', () => fill(item, 'fail'), false, busy, busy ? busyWhy : ''),
                ),
              )
            : null,
        );
      };

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, `等你动手 ${waiting.length} 件 / 未收尾 ${items.length} 件`),
          h('span', { style: { marginLeft: 'auto', color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, '勾自检项 → 填证据 → 回填，卡点就地解除'),
        ),
        notice !== '' ? h('div', { style: { color: 'var(--dsw-alias-brand-primary)' } }, notice) : null,
        waiting.length === 0
          ? h(
              'div',
              { style: { padding: '24px', border: '1px dashed var(--dsw-alias-border-l1)', borderRadius: 10, color: 'var(--dsw-alias-label-secondary)' } },
              '现在没有等你动手的事。机器能自己做的都在跑。',
            )
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } }, ...waiting.map(cardOne)),
      );
    }

    function HabitsPanel() {
      const [data, setData] = React.useState(null);
      const [notice, setNotice] = React.useState('');
      const [minHits, setMinHits] = React.useState('');
      const [ratioPct, setRatioPct] = React.useState('');
      const timerRef = React.useRef(null);

      const say = (text) => {
        setNotice(text);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setNotice(''), 7000);
      };
      React.useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          const next = await getHabits();
          if (alive && next) setData(next);
        };
        load();
        const timer = setInterval(load, POLL_MS);
        return () => { alive = false; clearInterval(timer); };
      }, []);

      const cfg = (data && data.auto) || { enabled: true, minHits: 3, ratio: 0.75 };
      const save = async (patch, message) => {
        const next = await postHabit(patch);
        if (next) { setData(next); say(message); } else say('没写进账本');
      };
      const rows = (data && Array.isArray(data.rows) ? data.rows : []).slice(0, 20);

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h(
          'div',
          { style: { color: 'var(--dsw-alias-label-secondary)', lineHeight: '20px' } },
          '这里放的是焦点台从你的点选里学到的东西 —— 同类选择题被反复选同一个方案后，它会替你拍板。阈值可改，也可以直接关掉自动决策。危险动作（push / 部署 / 删除 / 合并 / 打标签 / 花钱）永远不自动。',
        ),
        notice !== '' ? h('div', { style: { color: 'var(--dsw-alias-brand-primary)' } }, notice) : null,
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h(
            'button',
            {
              type: 'button',
              onClick: () => save({ enabled: !cfg.enabled }, `自动决策已${cfg.enabled ? '关闭' : '开启'}`),
              style: {
                ...BUTTON_STYLE,
                border: `1px solid ${cfg.enabled ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'}`,
                color: cfg.enabled ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
                fontWeight: 600,
              },
            },
            cfg.enabled ? '自动决策：开' : '自动决策：关',
          ),
          h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '至少选中'),
          h('input', {
            type: 'number', min: 1, max: 20,
            value: minHits === '' ? cfg.minHits : minHits,
            onChange: (event) => setMinHits(event.target.value),
            style: { width: 54, padding: '2px 6px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)', fontFamily: 'inherit', fontSize: 12 },
          }),
          h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '次，且占比 ≥'),
          h('input', {
            type: 'number', min: 50, max: 100,
            value: ratioPct === '' ? Math.round(cfg.ratio * 100) : ratioPct,
            onChange: (event) => setRatioPct(event.target.value),
            style: { width: 62, padding: '2px 6px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)', fontFamily: 'inherit', fontSize: 12 },
          }),
          h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '%'),
          h(
            'button',
            {
              type: 'button',
              onClick: () => {
                save(
                  { minHits: Number(minHits || cfg.minHits), ratio: Number(ratioPct || Math.round(cfg.ratio * 100)) / 100 },
                  '阈值已保存',
                );
                setMinHits('');
                setRatioPct('');
              },
              style: { ...BUTTON_STYLE, border: '1px solid var(--dsw-alias-border-l2)' },
            },
            '保存阈值',
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => save({ clearLog: true }, '已清空选择历史（它得从头学）'),
              style: { ...BUTTON_STYLE, marginLeft: 'auto', color: 'var(--dsw-alias-label-secondary)' },
            },
            '清空历史',
          ),
        ),
        h(
          'div',
          { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } },
          `已决策 ${(data && data.total) || 0} 题（同一题点多次只算最后一次 = 交互不算决策）${rows.length ? '' : '：还没有，你在面板上点一次选项就会记一条'}`,
        ),
        rows.length === 0
          ? null
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              ...rows.map((row) =>
                h(
                  'div',
                  { key: row.label, style: { display: 'flex', gap: 8, alignItems: 'baseline', lineHeight: '18px' } },
                  h('span', { style: { flex: '1 1 auto' } }, row.label),
                  h('span', { style: { color: 'var(--dsw-alias-label-secondary)', flex: '0 0 auto' } }, `${row.count} 次${row.auto ? `（自动 ${row.auto}）` : ''} · ${agoText(row.lastAt)}`),
                ),
              ),
            ),
      );
    }

    /** 大纲：内置机制，可直接编辑保存；AI_GUARD 只是「还没建自己的大纲」时的兼容来源。 */
    function OutlinePanel() {
      const [data, setData] = React.useState(null);
      const [text, setText] = React.useState(null);
      const [notice, setNotice] = React.useState('');
      const [appendSection, setAppendSection] = React.useState('maxim');
      const [appendName, setAppendName] = React.useState('');
      const [appendLine, setAppendLine] = React.useState('');
      const [appendJudge, setAppendJudge] = React.useState('');
      const [appendBusy, setAppendBusy] = React.useState(false);
      const timerRef = React.useRef(null);
      const say = (t) => {
        setNotice(t);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setNotice(''), 7000);
      };
      React.useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
      React.useEffect(() => {
        let alive = true;
        (async () => {
          const next = await getOutline();
          if (alive && next) { setData(next); setText(next.text || ''); }
        })();
        return () => { alive = false; };
      }, []);

      const save = async () => {
        const next = await postOutline(text == null ? '' : text);
        if (next) { setData(next); setText(next.text || ''); say(`已保存到 ${next.path}（${next.chars} 字）`); }
        else say('保存失败');
      };

      const pickStyle = {
        padding: '6px 8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 8,
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        fontFamily: 'inherit',
        fontSize: 12,
        boxSizing: 'border-box',
      };

      /** 一句追加：同名幂等、写前备份由后端保证；成功后直接用返回的整篇刷新面板。 */
      const submitAppend = async () => {
        const name = appendName.trim();
        if (!name) { say('先填一个名字（一句语录的正文或标题）'); return; }
        setAppendBusy(true);
        const next = await postOutlineAppend({
          section: appendSection,
          name,
          line: appendLine.trim(),
          judge: appendJudge.trim(),
          source: 'panel',
        });
        setAppendBusy(false);
        if (!next) { say('追加失败：宿主可能还没载入新路由（需要一次重载）'); return; }
        const existed = next.append && next.append.existed;
        say(existed ? '这句已经在里面了，没有重复写' : '已追加（写前留了 .bak，留痕 outline-appended）');
        setAppendName('');
        setAppendLine('');
        setAppendJudge('');
        setData(next);
        setText(next.text || '');
      };

      // 信条：一份扁平清单，不分「灵魂 / 格言 / 名言」三档（2026-11-06 望月：
      // 他加的那些话没有分级意图，分级是面板自己加的戏）。
      const sayings = [
        ...(data && Array.isArray(data.creed) ? data.creed.map((e) => ({ name: e.name, line: e.line, judge: e.judge })) : []),
        ...(data && Array.isArray(data.maxims) ? data.maxims.map((e) => ({ name: e.name, line: e.line, judge: '' })) : []),
      ];
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        sayings.length
          ? h(
              'div',
              {
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: '1px solid var(--dsw-alias-brand-primary)',
                  background: 'var(--dsw-alias-bg-layer-1)',
                },
              },
              h(
                'div',
                { style: { fontWeight: 600, color: 'var(--dsw-alias-brand-primary)' } },
                `信条（${sayings.length} 条 · 不分级 · 每轮都过一遍）`,
              ),
              ...sayings.map((entry, index) =>
                h(
                  'div',
                  { key: `saying-${index}`, style: { lineHeight: '20px' } },
                  h('span', { style: { fontWeight: 600 } }, `${index + 1}. ${entry.name}：`),
                  h('span', null, entry.line),
                  entry.judge
                    ? h(
                        'span',
                        { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } },
                        `判据：${entry.judge}`,
                      )
                    : null,
                ),
              ),
            )
          : null,        data && data.drift && (!data.drift.fromFile || (data.drift.missingInFile || []).length)
          ? h(
              'div',
              {
                style: {
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--dsw-alias-border-l1)',
                  color: 'var(--dsw-alias-label-secondary)',
                  fontSize: 12,
                  lineHeight: '18px',
                },
              },
              `⚠ 大纲漂移：${(data.drift.fallbackSections || []).length ? `文件缺节（${data.drift.fallbackSections.join(' / ')}），注入用的是代码兜底；` : ''}${(data.drift.missingInFile || []).length ? `文件里找不到这些旧条目：${data.drift.missingInFile.slice(0, 6).join('、')}。` : ''}`,
            )
          : null,
        h(
          'div',
          { style: { color: 'var(--dsw-alias-label-secondary)', lineHeight: '20px' } },
          '上面是信条（不分级）；下面是它的落地依据（目标 / 原则 / 禁区 / 当前阶段 / 成功标准）。这份大纲是机器级的：服务整个 DSH，换工作区也是同一份，与各仓的 AI_GUARD 无关。',
        ),
        h(
          'div',
          { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } },
          data
            ? `${data.source} · ${data.path} · ${data.chars} 字 · 基准 ${data.base}`
            : '读取中…',
        ),
        notice !== '' ? h('div', { style: { color: 'var(--dsw-alias-brand-primary)' } }, notice) : null,
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h(
            'span',
            { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, fontWeight: 600 } },
            '追加一句',
          ),
          h(
            'select',
            { value: appendSection, onChange: (event) => setAppendSection(event.target.value), style: pickStyle },
            h('option', { value: 'maxim' }, '信条（续）'),
            h('option', { value: 'creed' }, '信条'),
          ),
          h('input', {
            value: appendName,
            onChange: (event) => setAppendName(event.target.value),
            placeholder: '名字（如 欲速则不达）',
            style: { ...pickStyle, width: 170 },
          }),
          h('input', {
            value: appendLine,
            onChange: (event) => setAppendLine(event.target.value),
            placeholder: '一句说明（可空）',
            style: { ...pickStyle, flex: '1 1 200px' },
          }),
          appendSection === 'creed'
            ? h('input', {
                value: appendJudge,
                onChange: (event) => setAppendJudge(event.target.value),
                placeholder: '判据（灵魂用）',
                style: { ...pickStyle, flex: '1 1 180px' },
              })
            : null,
          h(
            'button',
            {
              type: 'button',
              disabled: appendBusy,
              onClick: submitAppend,
              style: { ...BUTTON_STYLE, border: '1px solid var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-brand-primary)', fontWeight: 600 },
            },
            appendBusy ? '写入中…' : '追加',
          ),
        ),
        h('textarea', {
          value: text == null ? '' : text,
          rows: 18,
          onChange: (event) => setText(event.target.value),
          placeholder: '# 项目大纲\n## 目标\n## 原则\n## 禁区\n## 当前阶段\n## 成功标准',
          style: {
            width: '100%',
            boxSizing: 'border-box',
            resize: 'vertical',
            padding: '10px 12px',
            border: '1px solid var(--dsw-alias-border-l1)',
            borderRadius: 8,
            background: 'var(--dsw-alias-bg-base)',
            color: 'var(--dsw-alias-label-primary)',
            fontFamily: 'inherit',
            fontSize: 12,
            lineHeight: '18px',
          },
        }),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h(
            'button',
            { type: 'button', onClick: save, style: { ...BUTTON_STYLE, border: '1px solid var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-brand-primary)', fontWeight: 600 } },
            '保存大纲',
          ),
          h(
            'span',
            { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } },
            data && !data.editable
              ? '当前命中的是 AI_GUARD（只读兼容）；保存会写到 docs/项目大纲.md 并从此以它为准'
              : '保存后每步注入的「项目大纲」段会立刻用它',
          ),
        ),
      );
    }



    async function getGitee(view, repo) {
      try {
        const qs = view === 'branches' ? `?view=branches&repo=${encodeURIComponent(repo)}` : '';
        const response = await fetch(`${API}gitee${qs}`);
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }

    async function postGitee(payload) {
      try {
        const response = await fetch(`${API}gitee`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }

    /**
     * Gitee 维护：数据来自 git/Gitee 本身，不来自对话。
     * 冲突不给自动结论 —— 生成一条焦点，让 DSH 读代码判断；无冲突才允许一键合并（会打 tag）。
     */
    function GiteePanel(props) {
      const [rows, setRows] = React.useState(null);
      const [notice, setNotice] = React.useState('');
      const [busy, setBusy] = React.useState('');
      const [openRepo, setOpenRepo] = React.useState('');
      const [branches, setBranches] = React.useState({});
      const [armed, setArmed] = React.useState('');
      const [unpushed, setUnpushed] = React.useState({});
      const [onlyActive, setOnlyActive] = React.useState(false);
      const timerRef = React.useRef(null);

      const say = (text) => {
        setNotice(text);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setNotice(''), 20000);
      };
      React.useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

      const loadStatus = async (showAt) => {
        setBusy('status');
        const data = await getGitee('status');
        setBusy('');
        if (data && Array.isArray(data.rows)) {
          setRows(data.rows);
          if (showAt) say(`已重扫 ${data.rows.length} 个项目`);
        } else say('读取 git 状态失败');
      };


      const loadBranches = async (repo, refresh) => {
        if (!refresh && openRepo === repo) { setOpenRepo(''); return; }
        setOpenRepo(repo);
        if (!refresh && branches[repo]) return;
        setBusy(`b-${repo}`);
        const data = await postGitee({ action: 'branches', repo, fetch: Boolean(refresh) });
        setBusy('');
        if (data) {
          setBranches((prev) => ({ ...prev, [repo]: data.rows || [] }));
          if (data.error) say(`${repo}：${data.error}`);
        } else say(`${repo} 分支读取失败`);
      };

      const loadUnpushed = async (repo) => {
        setBusy(`u-${repo}`);
        const data = await postGitee({ action: 'unpushed', repo });
        setBusy('');
        if (data) setUnpushed((prev) => ({ ...prev, [repo]: data.commits || [] }));
        else say(`${repo} 未推提交读取失败`);
      };

      const judge = async (repo, row, mainBranch) => {
        setBusy(`j-${repo}-${row.branch}`);
        const data = await postGitee({ action: 'judge', repo, row, main: mainBranch, sessionId: props.sessionId });
        setBusy('');
        if (data && data.id) {
          say(`已建 ${data.id}「Gitee 冲突判断：${repo} ${row.branch}」${data.reused ? '（复用同名条目）' : ''}；到「焦点」页用它卡片的按钮发到会话，DSH 就会读代码判断。`);
        } else say('生成判断任务失败');
      };

      const merge = async (repo, row) => {
        const key = `${repo}:${row.branch}`;
        if (armed !== key) { setArmed(key); say(`再点一次确认：把 ${row.branch} 合进主分支、打 tag 并推送`); return; }
        setArmed('');
        setBusy(`m-${key}`);
        const data = await postGitee({ action: 'merge', repo, branch: row.branch, confirm: true });
        setBusy('');
        const result = (data && data.result) || {};
        if (result.success) {
          say(`${repo} ${row.branch} 已合并并推送（tag ${result.tag || '?'}）：${(result.steps || []).join('；')}`);
          loadStatus(false);
          setBranches((prev) => ({ ...prev, [repo]: [] }));
        } else {
          say(`${repo} 合并未完成：${result.message || result.reason || '没返回结果'}${(result.conflicts || []).length ? `（冲突：${result.conflicts.join('、')}）` : ''}`);
        }
      };

      if (!rows) return h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '正在读 git 状态…');

      const dirtyCount = rows.filter((row) => row.dirty).length;
      const aheadCount = rows.filter((row) => Number(row.ahead) > 0).length;
      const branchLists = Object.values(branches);
      const conflictCount = branchLists.reduce((sum, list) => sum + (list || []).filter((b) => !b.is_main && b.conflict === true).length, 0);
      const authCount = branchLists.filter((list) => list && list.error && list.auth).length;
      const chip = (label, tone) =>
        h(
          'span',
          {
            style: {
              padding: '2px 8px',
              borderRadius: 999,
              border: `1px solid ${tone || 'var(--dsw-alias-border-l1)'}`,
              color: tone || 'var(--dsw-alias-label-secondary)',
              fontSize: 12,
            },
          },
          label,
        );
      const groups = [
        { key: 'new', label: '新阵列' },
        { key: 'old', label: '旧阵列' },
        { key: 'ops', label: 'ops 自身' },
        { key: 'other', label: '其它' },
      ];
      const visible = (row) => !onlyActive || row.dirty || Number(row.ahead) > 0 || Number(row.behind) > 0;

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },

        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('button', { type: 'button', onClick: () => loadStatus(true), style: { ...BUTTON_STYLE, border: '1px solid var(--dsw-alias-border-l2)' } }, busy === 'status' ? '读取中…' : '↻ 重扫'),
          chip(`有未推提交 ${aheadCount}`, aheadCount ? 'var(--dsw-alias-state-warn-primary)' : ''),
          chip(`有未提交改动 ${dirtyCount}`, dirtyCount ? 'var(--dsw-alias-state-warn-primary)' : ''),
          chip(`冲突分支 ${conflictCount}`, conflictCount ? 'var(--dsw-alias-state-warn-primary)' : ''),
          authCount ? chip(`认证失败 ${authCount}`, 'var(--dsw-alias-state-warn-primary)') : null,
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginLeft: 'auto' } },
            h('input', { type: 'checkbox', checked: onlyActive, onChange: (event) => setOnlyActive(event.target.checked) }),
            '只看有动静',
          ),
        ),
        h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, '来源是本机 git + Gitee 远端；点仓库展开可看全部分支、作者、冲突判定和未推提交，并可直接拉取远端。'),
        notice !== '' ? h('div', { style: { color: 'var(--dsw-alias-brand-primary)' } }, notice) : null,
        ...groups.map((group) => {
          const list = rows.filter((row) => (row.group || 'other') === group.key).filter(visible);
          if (list.length === 0) return null;
          return h(
            'div',
            { key: group.key, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            h('div', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, `${group.label} · ${list.length}`),
            ...list.map((row) => {
              const ok = row.status === 'ok';
              const open = openRepo === row.project;
              const head = h(
                'div',
                {
                  key: row.project,
                  onClick: () => (ok ? loadBranches(row.project, false) : null),
                  style: {
                    display: 'flex',
                    gap: 8,
                    alignItems: 'baseline',
                    flexWrap: 'wrap',
                    padding: '6px 10px',
                    border: `1px solid ${open ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'}`,
                    borderRadius: 8,
                    cursor: ok ? 'pointer' : 'default',
                    background: open ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
                  },
                },
                h('span', { style: { flex: '0 0 150px', fontWeight: open ? 600 : 400 } }, `${open ? '▾ ' : '▸ '}${row.project}`),
                h('span', { style: { flex: '0 0 70px', color: 'var(--dsw-alias-label-secondary)' } }, row.branch || '-'),
                h(
                  'span',
                  { style: { flex: '0 0 130px', color: Number(row.ahead) > 0 ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)' } },
                  ok ? `↑${row.ahead} ↓${row.behind}` : (row.error || row.status),
                ),
                h('span', { style: { flex: '0 0 100px', color: 'var(--dsw-alias-label-secondary)' } }, row.latest_tag || '-'),
                row.dirty ? chip(`未提交 ${row.dirtyCount || 0}`, 'var(--dsw-alias-state-warn-primary)') : null,
                h(
                  'span',
                  { style: { marginLeft: 'auto', display: 'flex', gap: 6 } },
                  h('button', { type: 'button', onClick: (event) => { event.stopPropagation(); loadBranches(row.project, true); }, style: BUTTON_STYLE }, '⤓ 拉取远端'),
                  h('button', { type: 'button', onClick: (event) => { event.stopPropagation(); loadUnpushed(row.project); }, style: BUTTON_STYLE }, busy === `u-${row.project}` ? '读…' : '未推提交'),
                ),
              );
              const branchList = branches[row.project] || [];
              const detail = open
                ? h(
                    'div',
                    { style: { marginLeft: 12, padding: '6px 0 10px', display: 'flex', flexDirection: 'column', gap: 5 } },
                    busy === `b-${row.project}` ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '读分支（含远端）…') : null,
                    ...branchList.map((branchRow) => {
                      const key = `${row.project}:${branchRow.branch}`;
                      return h(
                        'div',
                        { key: branchRow.branch, style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap', padding: '3px 0' } },
                        h('span', { style: { flex: '0 0 200px', fontWeight: branchRow.is_main ? 600 : 400 } }, `${branchRow.is_main ? '★ ' : ''}${branchRow.branch}${branchRow.current ? '（当前）' : ''}`),
                        branchRow.is_main ? null : h('span', { style: { flex: '0 0 90px', color: 'var(--dsw-alias-label-secondary)' } }, `↑${branchRow.ahead} ↓${branchRow.behind}`),
                        h('span', { style: { flex: '0 0 70px', color: 'var(--dsw-alias-label-secondary)' } }, `${branchRow.files || 0} 文件`),
                        h('span', { style: { flex: '0 0 130px', color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, `${branchRow.author || '-'}${branchRow.at ? ` · ${agoText(branchRow.at)}` : ''}`),
                        h(
                          'span',
                          {
                            style: {
                              flex: '1 1 220px',
                              fontSize: 12,
                              color:
                                branchRow.conflict === true
                                  ? 'var(--dsw-alias-state-warn-primary)'
                                  : branchRow.conflict === false
                                    ? 'var(--dsw-alias-brand-primary)'
                                    : 'var(--dsw-alias-label-secondary)',
                            },
                          },
                          branchRow.conflict === true
                            ? `冲突 ${branchRow.conflicts.length} 个：${branchRow.conflicts.slice(0, 2).join('、')}${branchRow.conflicts.length > 2 ? ' 等' : ''}`
                            : branchRow.identical
                              ? '内容已在主分支（仅历史不同，无需合并）'
                              : branchRow.conflict === false
                                ? '无冲突 ✅'
                                : branchRow.missing
                                  ? '对象未拉取（先点「拉取远端」）'
                                  : '未判定',
                        ),
                        branchRow.is_main
                          ? null
                          : h(
                              'button',
                              { type: 'button', onClick: () => judge(row.project, branchRow, row.main_branch || row.branch), style: { ...BUTTON_STYLE, border: '1px solid var(--dsw-alias-state-warn-primary)', color: 'var(--dsw-alias-state-warn-primary)' } },
                              busy === `j-${row.project}-${branchRow.branch}` ? '生成中…' : '生成判断任务',
                            ),
                        branchRow.is_main || branchRow.conflict !== false || branchRow.ahead === 0
                          ? null
                          : h(
                              'button',
                              {
                                type: 'button',
                                onClick: () => merge(row.project, branchRow),
                                style: {
                                  ...BUTTON_STYLE,
                                  border: `1px solid ${armed === key ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-border-l2)'}`,
                                  color: armed === key ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-primary)',
                                  fontWeight: armed === key ? 600 : 400,
                                },
                              },
                              busy === `m-${key}` ? '合并中…' : armed === key ? '确认合并并打 tag？' : `合并 → ${row.main_branch || 'main'}`,
                            ),
                      );
                    }),
                    (unpushed[row.project] || []).length
                      ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, `未推提交：${unpushed[row.project].slice(0, 6).join(' / ')}`)
                      : null,
                    (row.changes || []).length
                      ? h(
                          'div',
                          { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
                          `未提交改动：${row.changes
                            .slice(0, 6)
                            .map((change) => `${change.label || change.code} ${change.path}`)
                            .join('、')}${row.changes.length > 6 ? ` 等 ${row.changes.length} 项` : ''}`,
                        )
                      : null,
                  )
                : null;
              return h('div', { key: row.project }, head, detail);
            }),
          );
        }),
      );
    }

    async function getSecrets() {
      try {
        const response = await fetch(`${API}secrets`);
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }

    async function postSecrets(payload) {
      try {
        const response = await fetch(`${API}secrets`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }

    /**
     * 凭据管理：望月在这里填一次，值落在 ~/.dsh/secrets，只在 git 子进程里用；
     * 面板永远不回显值、也不提供「查看」，只显示「已就位 / 什么时候配的」。
     */
    function SecretPanel() {
      const [data, setData] = React.useState(null);
      const [drafts, setDrafts] = React.useState({});
      const [notice, setNotice] = React.useState('');
      const [busy, setBusy] = React.useState('');
      const [armed, setArmed] = React.useState('');
      // 自定义变量（常用环境变量）：与内置凭据同一份文件，默认可见，勾「当秘密」后不回显。
      const [customKey, setCustomKey] = React.useState('');
      const [customValue, setCustomValue] = React.useState('');
      const [customSecret, setCustomSecret] = React.useState(true);
      const timerRef = React.useRef(null);
      const say = (text) => {
        setNotice(text);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setNotice(''), 20000);
      };
      React.useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

      React.useEffect(() => {
        let alive = true;
        (async () => {
          const next = await getSecrets();
          if (alive && next) setData(next);
        })();
        return () => { alive = false; };
      }, []);

      const save = async (row) => {
        const value = drafts[row.key] || '';
        if (!value.trim()) { say('先粘贴令牌再保存'); return; }
        setBusy(`s-${row.key}`);
        const next = await postSecrets({ key: row.key, value });
        setBusy('');
        if (next) {
          setData(next);
          setDrafts((prev) => ({ ...prev, [row.key]: '' }));
          say(`${row.label} 已保存：值不回显，也不出现在对话与日志里`);
        } else say(`${row.label} 保存失败`);
      };

      const test = async (row) => {
        setBusy(`t-${row.key}`);
        const result = await postSecrets({ key: row.key, test: true });
        setBusy('');
        if (!result) { say('测试请求失败'); return; }
        say(result.ok ? `${row.label} 可用：${result.detail}` : `${row.label} 不可用：${result.detail}`);
      };

      const clear = async (row) => {
        if (armed !== row.key) { setArmed(row.key); say('再点一次确认清除（清了之后相关功能立刻失效）'); return; }
        setArmed('');
        setBusy(`c-${row.key}`);
        const next = await postSecrets({ key: row.key, clear: true });
        setBusy('');
        if (next) { setData(next); say(`${row.label} 已清除`); }
        else say('清除失败');
      };

      const saveCustom = async () => {
        const key = customKey.trim().toUpperCase();
        if (!/^[A-Z][A-Z0-9_]{1,60}$/.test(key)) {
          say('变量名要大写字母开头，只含 A-Z 0-9 _');
          return;
        }
        const value = customValue.trim();
        if (!value) {
          say('值不能为空');
          return;
        }
        setBusy('custom-new');
        const next = await postSecrets({ key, value, secret: customSecret });
        setBusy('');
        if (next) {
          setData(next);
          setCustomKey('');
          setCustomValue('');
          say(`${key} 已保存${customSecret ? '（按秘密处理，不回显）' : ''}`);
        } else {
          say(`${key} 保存失败`);
        }
      };

      const clearCustom = async (row) => {
        if (armed !== row.key) {
          setArmed(row.key);
          say('再点一次确认删除这个变量');
          return;
        }
        setArmed('');
        const next = await postSecrets({ key: row.key, clear: true });
        if (next) {
          setData(next);
          say(`${row.key} 已删除`);
        } else {
          say('删除失败');
        }
      };

      if (!data) return h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '读取凭据状态…');

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h(
          'div',
          { style: { color: 'var(--dsw-alias-label-secondary)', lineHeight: '20px' } },
          '你把令牌填在这儿，我随取随用、不再问你要；值只写进本机凭据文件（不在任何 git 仓库里），只在 git 子进程环境里出现，面板与对话都不回显。这不是「防我」，是让长期授权既有得用、又不会被二次转手。',
        ),
        h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, `存放位置：${data.file}`),
        notice !== '' ? h('div', { style: { color: 'var(--dsw-alias-brand-primary)' } }, notice) : null,
        ...data.rows.map((row) =>
          h(
            'div',
            {
              key: row.key,
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                padding: '10px 12px',
                border: `1px solid ${row.set ? 'var(--dsw-alias-border-l1)' : 'var(--dsw-alias-state-warn-primary)'}`,
                borderRadius: 10,
                background: 'var(--dsw-alias-bg-layer-1)',
              },
            },
            h(
              'div',
              { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
              h('span', { style: { fontWeight: 600 } }, row.label),
              h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, row.key),
              h(
                'span',
                { style: { marginLeft: 'auto', color: row.set ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-state-warn-primary)' } },
                row.set ? `已就位 · ${row.updatedAt ? agoText(row.updatedAt) : '时间未知'}` : '未配置',
              ),
            ),
            h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, row.hint),
            h(
              'div',
              { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
              h('input', {
                type: 'password',
                value: drafts[row.key] || '',
                placeholder: row.set ? '粘贴新令牌可覆盖（留空则不改）' : '粘贴令牌后保存',
                onChange: (event) => setDrafts((prev) => ({ ...prev, [row.key]: event.target.value })),
                style: {
                  flex: '1 1 320px',
                  padding: '5px 8px',
                  borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l1)',
                  background: 'var(--dsw-alias-bg-base)',
                  color: 'var(--dsw-alias-label-primary)',
                  fontFamily: 'inherit',
                  fontSize: 12,
                },
              }),
              h('button', { type: 'button', onClick: () => save(row), style: { ...BUTTON_STYLE, border: '1px solid var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-brand-primary)', fontWeight: 600 } }, busy === `s-${row.key}` ? '保存中…' : '保存'),
              row.testable
                ? h('button', { type: 'button', onClick: () => test(row), style: BUTTON_STYLE }, busy === `t-${row.key}` ? '测试中…' : '测试连通性')
                : null,
              row.set
                ? h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => clear(row),
                      style: {
                        ...BUTTON_STYLE,
                        border: `1px solid ${armed === row.key ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-border-l1)'}`,
                        color: armed === row.key ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)',
                      },
                    },
                    busy === `c-${row.key}` ? '清除中…' : armed === row.key ? '确认清除？' : '清除',
                  )
                : null,
            ),
          ),
        ),
        h(
          'div',
          { style: { fontWeight: 600, marginTop: 4 } },
          `自动发现 · ${(data.auto || []).length} 个环境变量名`,
        ),
        h(
          'div',
          { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6 } },
          '这一栏由 Host 自动扫出来的：只登记变量名与它在哪个文件里，**不读值、不存值、不回显**。它们不是你在这里配置的凭据，要用的时候按名字去对应文件取。',
        ),
        (data.auto || []).length
          ? h(
              'div',
              { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 } },
              ...(data.auto || []).map((row) =>
                h(
                  'button',
                  {
                    key: row.key,
                    type: 'button',
                    title: `${row.source}${row.usedBy && row.usedBy.length ? ` · 被 ${row.usedBy.join('、')} 引用` : ''}${row.registered ? ' · 已登记' : ' · 点一下填到下面，只缺值'}`,
                    onClick: () => setCustomKey(row.key),
                    style: {
                      fontSize: 11,
                      padding: '2px 8px',
                      borderRadius: 999,
                      border: `1px solid ${row.registered ? 'var(--dsw-alias-border-l2)' : 'var(--dsw-alias-state-warn-primary)'}`,
                      background: 'transparent',
                      color: row.registered ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-warn-primary)',
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                      cursor: 'pointer',
                    },
                  },
                  row.usedBy && row.usedBy.length ? `${row.key} ·${row.usedBy.join(',')}` : row.key,
                ),
              ),
            )
          : null,
        h(
          'div',
          { style: { fontWeight: 600, marginTop: 4 } },
          `自定义变量 · ${(data.custom || []).length} 条`,
        ),
        h(
          'div',
          { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: '18px' } },
          '常用环境变量放这儿（和上面同一份文件，但它属于配置而不是秘密）：默认看得见、能复制，勾了「当秘密」就只显示是否就位。名字形如 PROD_HOST、DEFAULT_PROJECT，引用时用 env:NAME。',
        ),
        ...(data.custom || []).map((row) =>
          h(
            'div',
            {
              key: `custom-${row.key}`,
              style: {
                display: 'flex',
                gap: 8,
                alignItems: 'center',
                flexWrap: 'wrap',
                padding: '6px 10px',
                border: '1px solid var(--dsw-alias-border-l1)',
                borderRadius: 8,
                fontSize: 12,
              },
            },
            h('span', { style: { fontWeight: 600, minWidth: 140 } }, row.key),
            h(
              'span',
              { style: { flex: '1 1 220px', color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-all' } },
              row.secret ? '••••••（按秘密处理，不回显）' : row.value || '（空）',
            ),
            h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, row.updatedAt ? agoText(row.updatedAt) : ''),
            h(
              'button',
              {
                type: 'button',
                onClick: () => clearCustom(row),
                style: {
                  ...BUTTON_STYLE,
                  border: `1px solid ${armed === row.key ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-border-l1)'}`,
                  color: armed === row.key ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)',
                },
              },
              armed === row.key ? '确认删除？' : '删除',
            ),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
          h('input', {
            type: 'text',
            value: customKey,
            placeholder: '变量名，如 PROD_HOST',
            onChange: (event) => setCustomKey(event.target.value.toUpperCase()),
            style: {
              width: 180,
              padding: '4px 8px',
              borderRadius: 6,
              border: '1px solid var(--dsw-alias-border-l1)',
              background: 'var(--dsw-alias-bg-base)',
              color: 'var(--dsw-alias-label-primary)',
              fontFamily: 'inherit',
              fontSize: 12,
            },
          }),
          h('input', {
            type: customSecret ? 'password' : 'text',
            value: customValue,
            placeholder: '值',
            onChange: (event) => setCustomValue(event.target.value),
            style: {
              flex: '1 1 240px',
              padding: '4px 8px',
              borderRadius: 6,
              border: '1px solid var(--dsw-alias-border-l1)',
              background: 'var(--dsw-alias-bg-base)',
              color: 'var(--dsw-alias-label-primary)',
              fontFamily: 'inherit',
              fontSize: 12,
            },
          }),
          h(
            'label',
            { style: { display: 'flex', gap: 4, alignItems: 'center', color: 'var(--dsw-alias-label-secondary)' } },
            h('input', {
              type: 'checkbox',
              checked: customSecret,
              onChange: (event) => setCustomSecret(event.target.checked),
            }),
            '当秘密处理',
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: saveCustom,
              style: { ...BUTTON_STYLE, border: '1px solid var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-brand-primary)', fontWeight: 600 },
            },
            busy === 'custom-new' ? '保存中…' : '新增 / 覆盖',
          ),
        ),
      );
    }

    /* ---------------------------------------------------------------- */
    /* 部署子看板：选项目 → 选版本 → 确认 → 执行（人类交互）               */
    /* ---------------------------------------------------------------- */
    const DEPLOY_PARTS = [
      { id: 'backend', label: '后端' },
      { id: 'frontend', label: '前端' },
    ];

    /* ---------------------------------------------------------------- */
    /* 部署子看板：自己实现的 SSH 通道（不经过 opsweb）                     */
    /*  选项目 → 选部位 → 选版本 → 确认 → 执行，每一步都在界面上留结果      */
    /* ---------------------------------------------------------------- */
    const DEPLOY_PART_LABEL = { backend: '后端', frontend: '前端', files: '文件' };

    function DeployPanel() {
      const [state, setState] = React.useState(null);
      const [picked, setPicked] = React.useState({});
      const [tags, setTags] = React.useState({});
      const [notice, setNotice] = React.useState('');
      const [confirming, setConfirming] = React.useState(null);
      const [running, setRunning] = React.useState('');
      const [lastSteps, setLastSteps] = React.useState(null);
      const timerRef = React.useRef(null);

      const say = (text) => {
        setNotice(text);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setNotice(''), 12000);
      };

      React.useEffect(
        () => () => {
          if (timerRef.current) clearTimeout(timerRef.current);
        },
        [],
      );

      const load = async () => {
        try {
          const response = await fetch(`${API}deploy`);
          if (response.ok) setState(await response.json());
        } catch {
          say('取部署态势失败：本机宿主没响应');
        }
      };

      React.useEffect(() => {
        load();
      }, []);

      const rows = state && Array.isArray(state.rows) ? state.rows : [];
      const projects = [];
      const byProject = new Map();
      for (const row of rows) {
        if (!byProject.has(row.project)) {
          const entry = { project: row.project, parts: [] };
          byProject.set(row.project, entry);
          projects.push(entry);
        }
        byProject.get(row.project).parts.push(row);
      }

      const tagsOf = async (project, part) => {
        const key = `${project}:${part}`;
        try {
          const response = await fetch(`${API}deploy`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'tags', project, part }),
          });
          const data = await response.json();
          setTags((prev) => ({ ...prev, [key]: data.tags || [] }));
          if (data.error) say(`取版本失败：${data.error}`);
          else if (!(data.tags || []).length) say(`${project}/${part} 远端没有 tag`);
        } catch {
          say('取版本失败');
        }
      };

      const run = async (project, part, tag, confirm, force) => {
        setRunning(`${project}:${part}`);
        setLastSteps(null);
        try {
          const response = await fetch(`${API}deploy`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'run', project, part, tag, confirm: Boolean(confirm), force: Boolean(force) }),
          });
          const data = await response.json();
          if (data.needConfirm) {
            setConfirming({ project, part, tag, why: data.why });
            say(`${project} ${part} → ${tag}：${data.decision === 'ask' ? '台账要求逐次确认' : data.why || '需要确认'}`);
            return;
          }
          setConfirming(null);
          setLastSteps({ project, part, tag, steps: data.steps || [], success: Boolean(data.success), error: data.error || '', needForce: Boolean(data.needForce) });
          say(
            data.success
              ? `「${project} ${part}」已部署到 ${tag}`
              : `部署未完成：${data.error || '看下面哪一步没通过'}`,
          );
          await load();
        } catch (error) {
          say(`部署请求失败：${String((error && error.message) || error)}`);
        } finally {
          setRunning('');
        }
      };

      const chip = (label, active) =>
        h(
          'span',
          {
            key: label,
            style: {
              padding: '1px 8px',
              borderRadius: 999,
              border: `1px solid ${active ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-border-l1)'}`,
              color: active ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-secondary)',
              fontSize: 11,
            },
          },
          label,
        );

      const button = (label, onClick, primary, disabled) =>
        h(
          'button',
          {
            type: 'button',
            disabled: Boolean(disabled),
            onClick,
            style: {
              padding: '3px 12px',
              borderRadius: 6,
              border: `1px solid ${primary ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'}`,
              background: 'transparent',
              color: primary ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
              fontFamily: 'inherit',
              fontSize: 12,
              fontWeight: primary ? 600 : 400,
              cursor: disabled ? 'default' : 'pointer',
              opacity: disabled ? 0.5 : 1,
            },
          },
          label,
        );

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          h(
            'span',
            { style: { color: 'var(--dsw-alias-label-secondary)' } },
            state
              ? `目标机 ${state.server || '（未配 SSH 主机）'} · ${projects.length} 个项目 · ${rows.length} 个部位`
              : '读取部署注册表…',
          ),
          state && state.configured === false
            ? h(
                'span',
                { style: { color: 'var(--dsw-alias-state-warn-primary)', fontSize: 12 } },
                '还没配 SSH 凭据：去「凭据」页填 SSH_HOST / SSH_USER / SSH_PASSWORD（或私钥路径），填完点「测一次连接」',
              )
            : null,
          h('span', { style: { marginLeft: 'auto' } }, button('刷新态势', load, false)),
        ),
        notice !== '' ? h('div', { style: { color: 'var(--dsw-alias-brand-primary)' } }, notice) : null,
        state && state.error
          ? h('div', { style: { color: 'var(--dsw-alias-state-warn-primary)', fontSize: 12 } }, `SSH/注册表：${state.error}`)
          : null,
        confirming
          ? h(
              'div',
              {
                style: {
                  padding: '10px 12px',
                  border: '1px solid var(--dsw-alias-state-warn-primary)',
                  borderRadius: 10,
                  background: 'var(--dsw-alias-bg-layer-1)',
                },
              },
              h('div', { style: { fontWeight: 600 } }, `确认部署：${confirming.project} · ${DEPLOY_PART_LABEL[confirming.part] || confirming.part} → ${confirming.tag}`),
              h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, marginTop: 4 } }, confirming.why || '这一步需要你确认'),
              h(
                'div',
                { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, marginTop: 4 } },
                '影响：会 git checkout 到该 tag、重装依赖（后端 pip / 前端 npm+构建）、停服重启并做健康检查。supercompute 会中断正在跑的长任务批次 —— 先确认没有在跑的批次。',
              ),
              h(
                'div',
                { style: { display: 'flex', gap: 8, marginTop: 8 } },
                button(running ? '执行中…' : '确认，开始部署', () => run(confirming.project, confirming.part, confirming.tag, true), true, running !== ''),
                button('取消', () => setConfirming(null), false),
              ),
            )
          : null,
        lastSteps
          ? h(
              'div',
              {
                style: {
                  padding: '10px 12px',
                  border: `1px solid ${lastSteps.success ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-warn-primary)'}`,
                  borderRadius: 10,
                  background: 'var(--dsw-alias-bg-layer-1)',
                  fontSize: 12,
                },
              },
              h('div', { style: { fontWeight: 600, marginBottom: 4 } },
                `${lastSteps.project} ${DEPLOY_PART_LABEL[lastSteps.part] || lastSteps.part} → ${lastSteps.tag}：${lastSteps.success ? '成功' : '未完成'}`),
              ...lastSteps.steps.map((step, index) =>
                h('div', { key: `${index}-${step.name}`, style: { display: 'flex', gap: 6 } },
                  h('span', { style: { color: step.ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-warn-primary)' } }, step.ok ? '✓' : '✗'),
                  h('span', { style: { fontWeight: 500 } }, step.name),
                  h('span', { style: { color: 'var(--dsw-alias-label-secondary)', flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis' } }, step.detail || ''),
                ),
              ),
              lastSteps.error ? h('div', { style: { color: 'var(--dsw-alias-state-warn-primary)', marginTop: 4 } }, `原因：${lastSteps.error}`) : null,
              lastSteps.needForce
                ? h('div', { style: { display: "flex", gap: 8, marginTop: 6 } },
                    h('button', {
                      type: 'button',
                      onClick: () => run(lastSteps.project, lastSteps.part, lastSteps.tag, true, true),
                      style: { padding: '3px 12px', borderRadius: 6, border: '1px solid var(--dsw-alias-state-warn-primary)', background: 'transparent', color: 'var(--dsw-alias-state-warn-primary)', fontFamily: 'inherit', fontSize: 12, fontWeight: 600, cursor: 'pointer' },
                    }, '强制部署（我会打断正在跑的批次）'),
                    h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, '建议先等批次跑完'),
                  )
                : null,
            )
          : null,
        projects.length === 0
          ? h(
              'div',
              { style: { padding: '24px', border: '1px dashed var(--dsw-alias-border-l1)', borderRadius: 10, color: 'var(--dsw-alias-label-secondary)' } },
              state && state.configured === false
                ? '先在「凭据」页填 SSH 主机 / 账号 / 密码（或私钥路径），再回来看这里。'
                : '注册表里没有可部署目标。',
            )
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              ...projects.map((entry) => {
                const partKeys = entry.parts.map((row) => row.part);
                const part = picked[entry.project] && partKeys.includes(picked[entry.project]) ? picked[entry.project] : partKeys[0];
                const key = `${entry.project}:${part}`;
                const available = tags[key] || [];
                const current = entry.parts.find((row) => row.part === part) || {};
                const tag = picked[`${key}:tag`] || available[0] || '';
                return h(
                  'div',
                  {
                    key: entry.project,
                    style: {
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      padding: '10px 12px',
                      border: '1px solid var(--dsw-alias-border-l1)',
                      borderRadius: 10,
                      background: 'var(--dsw-alias-bg-layer-1)',
                    },
                  },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                    h('span', { style: { fontWeight: 600 } }, entry.project),
                    h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, `线上 ${current.tag || '未知'}${current.head ? ` (${current.head})` : ''}`),
                    current.state === 'active'
                      ? chip('运行中', true)
                      : current.state && current.state !== 'files'
                        ? chip(current.state, false)
                        : null,
                    entry.project === 'supercompute'
                      ? h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)', fontSize: 12 } }, '长任务项目：部署会打断计算批次')
                      : null,
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                    ...partKeys.map((partKey) =>
                      h(
                        'button',
                        {
                          key: partKey,
                          type: 'button',
                          onClick: () => {
                            setPicked((prev) => ({ ...prev, [entry.project]: partKey }));
                            tagsOf(entry.project, partKey);
                          },
                          style: {
                            padding: '2px 10px',
                            borderRadius: 999,
                            border: `1px solid ${part === partKey ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'}`,
                            background: 'transparent',
                            color: part === partKey ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
                            fontFamily: 'inherit',
                            fontSize: 12,
                            cursor: 'pointer',
                          },
                        },
                        DEPLOY_PART_LABEL[partKey] || partKey,
                      ),
                    ),
                    h(
                      'select',
                      {
                        value: tag,
                        onClick: () => {
                          if (!available.length) tagsOf(entry.project, part);
                        },
                        onChange: (event) => setPicked((prev) => ({ ...prev, [`${key}:tag`]: event.target.value })),
                        style: {
                          padding: '2px 6px',
                          borderRadius: 6,
                          border: '1px solid var(--dsw-alias-border-l1)',
                          background: 'var(--dsw-alias-bg-base)',
                          color: 'var(--dsw-alias-label-primary)',
                          fontFamily: 'inherit',
                          fontSize: 12,
                        },
                      },
                      available.length
                        ? available.map((entryTag) => h('option', { key: entryTag, value: entryTag }, entryTag))
                        : h('option', { value: '' }, '点这里拉取版本'),
                    ),
                    button(
                      running === `${entry.project}:${part}` ? '部署中…' : '部署这个版本',
                      () => run(entry.project, part, tag, false),
                      true,
                      !tag || running !== '',
                    ),
                  ),
                );
              }),
            ),
      );
    }


    /* 侧栏图标：后台忙时闪一个点，并给出「正在忙什么」的说明。 */
    function FocusIcon(props) {
      const size = Number((props && props.size) || 20);
      const active = Boolean(props && props.active);
      const color = active ? 'var(--dsw-alias-brand-primary)' : 'currentColor';
      const [busy, setBusy] = React.useState([]);
      const [lit, setLit] = React.useState(true);

      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          try {
            const response = await fetch(API + 'status');
            if (!response.ok) return;
            const data = await response.json();
            if (alive) setBusy(Array.isArray(data.busy) ? data.busy : []);
          } catch {
            /* 宿主没响应就当不忙 */
          }
        };
        load();
        const timer = setInterval(load, 3000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);

      React.useEffect(() => {
        const timer = setInterval(() => setLit((prev) => !prev), 650);
        return () => clearInterval(timer);
      }, []);

      const labels = busy.map((entry) => entry.label).join('、');
      return h(
        'span',
        {
          style: { position: 'relative', display: 'inline-flex' },
          title: busy.length ? '焦点台后台忙：' + labels + '（正在跑自动化动作，请稍等）' : '焦点台',
        },
        h(
          'svg',
          {
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: color,
            strokeWidth: 1.8,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
          },
          h('path', { d: 'M4 6h9M4 12h9M4 18h6' }),
          h('path', { d: 'M17 16.5l2 2 3.5-4' }),
        ),
        busy.length
          ? h('span', {
              style: {
                position: 'absolute',
                right: -3,
                top: -3,
                width: 7,
                height: 7,
                borderRadius: 999,
                background: 'var(--dsw-alias-state-warn-primary)',
                opacity: lit ? 1 : 0.2,
              },
            })
          : null,
      );
    }

    /* 焦点台公告：整个 DSH 顶部的一条状态带，回答「焦点台后台正在干啥」。 */
    function FocusAnnouncement() {
      const [status, setStatus] = React.useState(null);
      const [now, setNow] = React.useState(Date.now());

      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          try {
            const response = await fetch(API + 'status');
            if (!response.ok) return;
            const data = await response.json();
            if (alive) setStatus(data);
          } catch {
            /* 宿主没响应就当空闲 */
          }
        };
        load();
        const poll = setInterval(load, 3000);
        return () => {
          alive = false;
          clearInterval(poll);
        };
      }, []);

      React.useEffect(() => {
        const tick = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(tick);
      }, []);

      const busy = status && Array.isArray(status.busy) ? status.busy : [];
      const queued = 0;
      if (busy.length === 0) return null;

      const labels = busy.map((entry) => entry.label).join('、');
      const startedAt = busy.length ? Math.min(...busy.map((entry) => Number(entry.startedAt) || now)) : 0;
      const elapsed = startedAt ? Math.max(1, Math.round((now - startedAt) / 1000)) : 0;
      const head = busy.length ? '焦点台正在做：' + labels : '焦点台待办';
      const tail = busy.length ? (elapsed ? '已 ' + elapsed + ' 秒' : '') : '';

      return h(
        'div',
        {
          style: {
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            zIndex: 2147483000,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            boxSizing: 'border-box',
            padding: '5px 14px',
            fontSize: 12,
            pointerEvents: 'none',
            color: 'var(--dsw-alias-label-primary)',
            background: 'linear-gradient(180deg, var(--dsw-alias-bg-layer-2), var(--dsw-alias-bg-layer-1))',
            borderBottom: '1px solid var(--dsw-alias-border-l2)',
            boxShadow: '0 6px 18px rgba(0,0,0,0.12)',
          },
        },
        h('span', {
          style: {
            flex: '0 0 auto',
            width: 8,
            height: 8,
            borderRadius: 999,
            background: 'var(--dsw-alias-state-warn-primary)',
            opacity: busy.length ? 1 : 0.45,
          },
        }),
        h('span', { style: { fontWeight: 600, flex: '0 0 auto' } }, '焦点台'),
        h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, head + (tail ? ' · ' + tail : '')),
        h('span', { style: { flex: '0 0 auto', color: 'var(--dsw-alias-label-secondary)' } }, '请在面板里看细节'),
      );
    }

    /* 待定看板：人类的不确定想法 / 需求 / 搁置的焦点 —— 放着没放弃。 */
    function PendingPanel(props) {
      const [board, setBoard] = React.useState(props && props.board ? props.board : null);
      const [notice, setNotice] = React.useState('');
      const [busyId, setBusyId] = React.useState('');
      const guardRef = React.useRef(new Set());
      const timerRef = React.useRef(null);

      const say = (text) => {
        setNotice(text);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setNotice(''), 8000);
      };

      React.useEffect(
        () => () => {
          if (timerRef.current) clearTimeout(timerRef.current);
        },
        [],
      );

      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          const next = await getBoard();
          if (alive && next) setBoard(next);
        };
        load();
        const timer = setInterval(load, POLL_MS);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);

      const move = async (item, status, reason) => {
        // 恢复 / 放弃互为反义：一个在跑时另一个立刻锁住，避免「刚恢复又被放弃」。
        const label = status === 'open' ? '恢复' : '放弃';
        if (guardRef.current.has(item.id)) {
          say(`「${item.id}」正在执行「${status === 'open' ? '放弃' : '恢复'}」，等它返回再点`);
          return;
        }
        guardRef.current.add(item.id);
        setBusyId(item.id);
        try {
          const payload = status === 'open'
            ? { id: item.id, status: 'open' }
            : { id: item.id, status: 'drop', conclusion: reason || '从待定放弃' };
          const next = await postItem(payload);
          if (next) {
            setBoard(next);
            say(status === 'open' ? `「${item.id}」已回到焦点` : `「${item.id}」已放进已收尾`);
          } else {
            say('操作失败：账本没响应');
          }
        } catch (error) {
          say(`「${label}」失败：${String((error && error.message) || error)}`);
        } finally {
          guardRef.current.delete(item.id);
          setBusyId('');
        }
      };

      const list = board && Array.isArray(board.pending) ? board.pending : [];

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, `待定 ${list.length} 件`),
          h(
            'span',
            { style: { marginLeft: 'auto', color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } },
            '搁置但没放弃：不参与自动调度、不算收尾；想重新推进就点「恢复」',
          ),
        ),
        notice !== '' ? h('div', { style: { color: 'var(--dsw-alias-brand-primary)' } }, notice) : null,
        list.length === 0
          ? h(
              'div',
              { style: { padding: '24px', border: '1px dashed var(--dsw-alias-border-l1)', borderRadius: 10, color: 'var(--dsw-alias-label-secondary)' } },
              '还没有待定项。以后你说「这个先放一放 / 想法先记着」，我就把焦点挪到这里，不再当成放弃。',
            )
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              ...list.map((item) => {
                const busy = busyId === item.id;
                return h(
                  'div',
                  {
                    key: item.id,
                    style: {
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      padding: '10px 12px',
                      border: '1px solid var(--dsw-alias-border-l1)',
                      borderRadius: 10,
                      background: 'var(--dsw-alias-bg-layer-1)',
                    },
                  },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                    h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, item.id),
                    h('span', { style: { fontWeight: 600 } }, item.title),
                    h(
                      'span',
                      { style: { marginLeft: 'auto', color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } },
                      item.parkedAt ? '搁置于 ' + new Date(item.parkedAt).toLocaleString() : '',
                    ),
                  ),
                  item.intent ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '初衷：' + item.intent) : null,
                  item.parkReason ? h('div', { style: { fontSize: 12 } }, '为什么放一放：' + item.parkReason) : null,
                  item.next ? h('div', { style: { fontSize: 12 } }, '以后从这儿接着做：' + item.next) : null,
                  busy
                    ? h(
                        'div',
                        { style: { fontSize: 12, color: 'var(--dsw-alias-state-warn-primary)' } },
                        '⏳ 正在处理这张卡的上一个动作… 两个按钮已一起锁住，等它返回。',
                      )
                    : null,
                  h(
                    'div',
                    { style: { display: 'flex', gap: 8, marginTop: 2 } },
                    h('button', {
                      type: 'button',
                      disabled: busy,
                      onClick: () => move(item, 'open'),
                      title: busy ? '这张卡的上一个动作还在跑，等它返回' : '把它放回未收尾清单，继续推进',
                      style: { padding: '3px 12px', borderRadius: 6, border: '1px solid var(--dsw-alias-brand-primary)', background: 'transparent', color: 'var(--dsw-alias-brand-primary)', fontFamily: 'inherit', fontSize: 12, fontWeight: 600, opacity: busy ? 0.45 : 1, cursor: busy ? 'not-allowed' : 'pointer' },
                    }, busy ? '恢复中…' : '恢复为焦点'),
                    h('button', {
                      type: 'button',
                      disabled: busy,
                      onClick: () => move(item, 'drop', '从待定里确认放弃（人工点选）'),
                      title: busy ? '这张卡的上一个动作还在跑，等它返回' : '确认不再做这件事（会进「已收尾」）',
                      style: { padding: '3px 12px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1)', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', fontFamily: 'inherit', fontSize: 12, opacity: busy ? 0.45 : 1, cursor: busy ? 'not-allowed' : 'pointer' },
                    }, busy ? '处理中…' : '确认放弃'),
                  ),
                );
              }),
            ),
      );
    }

function TraceBlock(props) {
      const [data, setData] = React.useState(null);
      const [busy, setBusy] = React.useState(true);
      const [failed, setFailed] = React.useState('');
      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          try {
            const response = await fetch(
              `${API}trace?session=${encodeURIComponent(props.sessionId || '')}&limit=${props.limit || 60}${props.item ? `&item=${encodeURIComponent(props.item)}` : ''}`,
            );
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const json = await response.json();
            if (alive) setData(json);
          } catch (error) {
            if (alive) setFailed(String((error && error.message) || error));
          } finally {
            if (alive) setBusy(false);
          }
        };
        if (props.sessionId) load();
        else setBusy(false);
        return () => {
          alive = false;
        };
      }, [props.sessionId, props.limit, props.item]);

      const styleBox = {
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        padding: '8px 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-base)',
        maxHeight: 360,
        overflowY: 'auto',
      };

      if (!props.sessionId) {
        return h('div', { style: { ...styleBox, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '这条没有会话记录（还没跑过，或会话已被删）。');
      }
      if (busy) {
        return h('div', { style: { ...styleBox, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '正在读会话记录…');
      }
      if (failed) {
        return h('div', { style: { ...styleBox, fontSize: 12, color: 'var(--dsw-alias-state-warn-primary)' } }, `读不出来：${failed}`);
      }
      const events = (data && data.events) || [];
      if (!events.length) {
        return h('div', { style: { ...styleBox, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, props.item ? '这条轮次里没有可读记录（可能还没轮到它）。' : '这条会话里没有可读的记录。');
      }
      const stamp = (at) => (at ? new Date(Number(at)).toLocaleString('zh-CN', { hour12: false }) : '—');
      const GLYPH = { prompt: '📥 提示词', call: '🔧 调工具', result: '📤 工具输出', answer: '💬 回答', end: '⏹ 轮次结束' };
      const mono = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' };
      return h(
        'div',
        { style: styleBox },
        h(
          'div',
          { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
          `${props.item ? `只看 ${props.item} 那一轮 · ` : ''}会话 ${String(props.sessionId).slice(0, 20)}… · ${events.length} 条${data && data.total ? `（共 ${data.total} 条，显示尾部）` : ''}`,
        ),
        ...events.map((event, index) =>
          h(
            'div',
            {
              key: `${event.at}-${index}`,
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: 3,
                paddingTop: index ? 6 : 0,
                borderTop: index ? '1px dashed var(--dsw-alias-border-l1)' : 'none',
              },
            },
            h(
              'div',
              { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
              `${stamp(event.at)} · ${GLYPH[event.kind] || event.kind}`,
            ),
            event.kind === 'call'
              ? h(
                  'div',
                  { style: { ...mono, fontSize: 11, color: 'var(--dsw-alias-label-primary)', whiteSpace: 'pre-wrap', wordBreak: 'break-all' } },
                  `${event.name} ${event.text || ''}`.trim(),
                )
              : event.kind === 'result'
                ? h(
                    'details',
                    { style: { fontSize: 11 } },
                    h(
                      'summary',
                      { style: { cursor: 'pointer', color: 'var(--dsw-alias-label-secondary)' } },
                      `${String(event.text || '').slice(0, 90).replace(/\n/g, ' ')}${String(event.text || '').length > 90 ? ' …' : ''}`,
                    ),
                    h(
                      'pre',
                      {
                        style: {
                          ...mono,
                          margin: '4px 0 0',
                          padding: '6px 8px',
                          borderRadius: 6,
                          background: 'var(--dsw-alias-bg-layer-2)',
                          border: '1px solid var(--dsw-alias-border-l1)',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-all',
                          maxHeight: 240,
                          overflow: 'auto',
                          fontSize: 11,
                          color: 'var(--dsw-alias-label-secondary)',
                        },
                      },
                      event.text || '',
                    ),
                  )
                : h(
                    'div',
                    {
                      style: {
                        fontSize: 12,
                        lineHeight: 1.55,
                        whiteSpace: 'pre-wrap',
                        color:
                          event.kind === 'end'
                            ? 'var(--dsw-alias-label-secondary)'
                            : 'var(--dsw-alias-label-primary)',
                      },
                    },
                    event.kind === 'end' ? `这一轮结束：${event.text || '未知'}` : event.text || '',
                  ),
          ),
        ),
      );
    }



    /**
     * 经验：踩过的坑 / 定下来的做法。攒够了可以升级成真正的 skill
     * （Host 写 ~/.dsh/skills/<name>/SKILL.md，下个会话的技能目录里就出现）。
     */
    function LessonsPanel(props) {
      const board = props.board;
      const rows = board && Array.isArray(board.lessons) ? board.lessons : [];
      const say = props.say || (() => {});
      const refresh = props.refresh || (() => {});
      const [mode, setMode] = React.useState('');
      const [title, setTitle] = React.useState('');
      const [body, setBody] = React.useState('');
      const [tags, setTags] = React.useState('');
      const [evidence, setEvidence] = React.useState('');
      const [query, setQuery] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [showRetired, setShowRetired] = React.useState(false);

      const startNew = () => {
        setMode('new');
        setTitle('');
        setBody('');
        setTags('');
        setEvidence('');
      };
      const startEdit = (lesson) => {
        setMode(lesson.id);
        setTitle(lesson.title || '');
        setBody(lesson.body || '');
        setTags((lesson.tags || []).join(' '));
        setEvidence(lesson.evidence || '');
      };
      const send = async (payload, note) => {
        setBusy(true);
        let data = null;
        try {
          const response = await fetch(`${API}lesson`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          if (response.ok) data = await response.json();
        } catch {
          data = null;
        }
        setBusy(false);
        if (!data || data.ok === false) {
          say((data && data.text) || '没成功（Host 没重载？）');
          return null;
        }
        say(note || data.text || '已更新');
        refresh();
        return data;
      };
      const save = async () => {
        if (!title.trim()) return say('先给这条经验一个标题');
        const payload = {
          action: mode === 'new' ? 'add' : 'update',
          id: mode === 'new' ? undefined : mode,
          title: title.trim(),
          body: body.trim(),
          tags: tags.split(/[\s,，]+/).map((tag) => tag.trim()).filter(Boolean),
          evidence: evidence.trim(),
        };
        const data = await send(payload, '经验已保存');
        if (data) setMode('');
      };

      const keyword = query.trim().toLowerCase();
      const visible = rows
        .filter((lesson) => showRetired || lesson.status !== 'retired')
        .filter(
          (lesson) =>
            !keyword ||
            `${lesson.title}\n${lesson.body}\n${(lesson.tags || []).join(' ')}`.toLowerCase().includes(keyword),
        )
        .slice()
        .reverse();

      const form = h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: 12,
            border: '1px solid var(--dsw-alias-border-l2)',
            borderRadius: 10,
            background: 'var(--dsw-alias-bg-layer-2)',
          },
        },
        h('div', { style: { fontSize: 13, fontWeight: 600 } }, mode === 'new' ? '沉淀一条经验' : `改经验 ${mode}`),
        h('input', {
          value: title,
          onChange: (event) => setTitle(event.target.value),
          placeholder: '标题：一句话说清（会被注入到每一步，能一眼看懂）',
          style: INPUT_STYLE,
        }),
        h('textarea', {
          value: body,
          onChange: (event) => setBody(event.target.value),
          rows: 5,
          placeholder: '正文：什么时候会遇到 / 怎么判断 / 正确做法 / 为什么',
          style: { ...INPUT_STYLE, resize: 'vertical' },
        }),
        h('input', {
          value: tags,
          onChange: (event) => setTags(event.target.value),
          placeholder: '标签（空格分隔）：dsh-plugin git postgres',
          style: INPUT_STYLE,
        }),
        h('input', {
          value: evidence,
          onChange: (event) => setEvidence(event.target.value),
          placeholder: '证据：文件:行 / commit / 命令输出 —— 没证据的经验容易变成迷信',
          style: INPUT_STYLE,
        }),
        h(
          'div',
          { style: { display: 'flex', gap: 8 } },
          h('button', { type: 'button', onClick: save, disabled: busy, style: { ...BUTTON_STYLE, fontWeight: 600 } }, busy ? '保存中…' : '保存'),
          h('button', { type: 'button', onClick: () => setMode(''), style: BUTTON_STYLE }, '取消'),
        ),
      );

      const cards = visible.map((lesson) => {
        const promoted = lesson.promoted && lesson.promoted.path;
        return h(
          'div',
          {
            key: lesson.id,
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              padding: 12,
              border: '1px solid var(--dsw-alias-border-l1)',
              borderRadius: 10,
              background: 'var(--dsw-alias-bg-layer-1)',
              opacity: lesson.status === 'active' ? 1 : 0.65,
            },
          },
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, lesson.id),
            h('span', { style: { fontSize: 13, fontWeight: 600 } }, lesson.title),
            ...(lesson.tags || []).map((tag) =>
              h(
                'span',
                {
                  key: tag,
                  style: {
                    fontSize: 11,
                    padding: '1px 6px',
                    borderRadius: 999,
                    border: '1px solid var(--dsw-alias-border-l2)',
                    color: 'var(--dsw-alias-label-secondary)',
                  },
                },
                tag,
              ),
            ),
            lesson.status !== 'active'
              ? h(
                  'span',
                  { style: { fontSize: 11, color: 'var(--dsw-alias-state-warn-primary)' } },
                  lesson.status === 'draft' ? '低置信·不进注入' : '已退役',
                )
              : null,
            Number(lesson.hits || 0) > 0
              ? h(
                  'span',
                  { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                  `用过 ${lesson.hits} 次`,
                )
              : null,
            promoted
              ? h(
                  'span',
                  { style: { fontSize: 11, color: 'var(--dsw-alias-brand-primary)' }, title: promoted },
                  `→ skill ${lesson.promoted.name}`,
                )
              : null,
          ),
          lesson.body
            ? h(
                'div',
                {
                  style: {
                    fontSize: 12,
                    lineHeight: 1.6,
                    whiteSpace: 'pre-wrap',
                    maxHeight: 150,
                    overflowY: 'auto',
                    padding: '6px 8px',
                    borderRadius: 6,
                    background: 'var(--dsw-alias-bg-base)',
                    border: '1px solid var(--dsw-alias-border-l1)',
                  },
                },
                lesson.body,
              )
            : null,
          lesson.evidence
            ? h(
                'div',
                { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                `证据：${lesson.evidence}`,
              )
            : null,
          h(
            'div',
            { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h(
              'span',
              {
                title:
                  '退役/恢复由宿主按判据自己决定（依据丢失、被取代、长期没用上），这里只显示结果，不再要人拍板',
                style: {
                  fontSize: 11,
                  padding: '2px 8px',
                  borderRadius: 999,
                  border: '1px solid var(--dsw-alias-border-l1)',
                  color: 'var(--dsw-alias-label-secondary)',
                },
              },
              lesson.status === 'active' ? '机器判定：在用' : '机器判定：低置信·不进注入',
            ),
            h(
              'span',
              {
                title:
                  '宿主每轮自动做：被查过 3 次且正文够长 → 自动写成 ~/.dsh/skills/<name>/SKILL.md；不需要你点',
                style: {
                  fontSize: 11,
                  padding: '2px 8px',
                  borderRadius: 999,
                  border: '1px solid var(--dsw-alias-border-l1)',
                  color: 'var(--dsw-alias-label-secondary)',
                },
              },
              promoted ? `机器已升级：${promoted}` : '机器判定：暂不升级（用满 3 次自动升）',
            ),
            promoted
              ? h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => {
                      if (navigator.clipboard) navigator.clipboard.writeText(promoted);
                      say('路径已复制');
                    },
                    style: BUTTON_STYLE,
                  },
                  '复制路径',
                )
              : null,
          ),
        );
      });

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h(
          'div',
          {
            style: {
              padding: '10px 12px',
              borderRadius: 10,
              border: '1px solid var(--dsw-alias-border-l1)',
              background: 'var(--dsw-alias-bg-layer-2)',
              fontSize: 12,
              lineHeight: 1.6,
              color: 'var(--dsw-alias-label-secondary)',
            },
          },
          h(
            'div',
            { style: { color: 'var(--dsw-alias-label-primary)', fontWeight: 600, marginBottom: 4 } },
            `经验库 · ${rows.filter((lesson) => lesson.status === 'active').length} 条在用`,
          ),
          '这页只读：经验由机器沉淀 —— 焦点收尾的结论自动变成经验（够扎实的直接进注入，不够的标「低置信」不进）、被查过 3 次的自动升级成 SKILL.md、依据丢失或被取代的自动退役/恢复。**没有任何需要你填的表**：要加一条或改一条，直接跟我说一句（「把这条记成经验」「改掉 l-414 的正文」），我调工具写，机器不把维护活推给你。',
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('input', {
            value: query,
            onChange: (event) => setQuery(event.target.value),
            placeholder: '搜标题 / 正文 / 标签',
            style: { ...INPUT_STYLE, flex: '1 1 200px' },
          }),
          h(
            'button',
            { type: 'button', onClick: () => setShowRetired((prev) => !prev), style: BUTTON_STYLE },
            showRetired ? '只看在用' : '连退役一起看',
          ),
        ),
        // 表单整块不再渲染：经验是机器沉淀的，人不填表（2026-11-07 望月：编辑/新增是倒反天罡）。
        cards.length
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } }, ...cards)
          : h(
              'div',
              { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
              query ? '没有匹配的经验。' : '还没有经验。等机器下一次踩坑就自动有了，不用你写。',
            ),
      );
    }



    function FocusPanel(props) {
      const [board, setBoard, refresh] = useBoard();
      const [notice, setNotice] = React.useState('');
      const [filterKind, setFilterKind] = React.useState('all');
      const [view, setView] = React.useState('items');
      // 折叠式列表：默认全收，同时只展开一条。
      const [expandedId, setExpandedId] = React.useState('');
      // 已决策的卡片默认锁住选项；点「重新选」才对这张卡放行（避免手滑静默改掉决定）。
      const [redecideIds, setRedecideIds] = React.useState({});
      // 未收尾 / 已收尾 两个视图；收尾的条目仍然翻得到。
      const [listMode, setListMode] = React.useState('open');
      const [closedId, setClosedId] = React.useState('');
      // 授权记录：卡在授权上的条目要就地改机制，所以面板自己也要有一份。
      const [grants, setGrants] = React.useState(null);
      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          const next = await getGrants();
          if (alive && next) setGrants(next);
        };
        load();
        const timer = setInterval(load, POLL_MS);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);

      // 两列要各自滚动，就需要一个确定的高度。父容器可能不限高（那样 height:100%
      // 会退化成内容高度、整个面板又变成一起滚）。
      // 做法：找最近的「可滚动祖先」，用它的可视高度减去面板在它内部的偏移。
      // 关键是不读父容器的 bottom —— 那会跟着我们自己的高度变，量出来是个自我循环、
      // 永远停在一个错的固定值上（上一版就是这么没吃满空间的）。
      const rootRef = React.useRef(null);
      const [bodyHeight, setBodyHeight] = React.useState(0);
      React.useEffect(() => {
        const el = rootRef.current;
        if (!el) return () => {};

        let last = 0;
        const chainSent = { done: false };
        const dumpChain = () => {
          // 一次性把祖先链的真实尺寸打给 Host：不再靠猜哪个容器是"可见区域"。
          if (chainSent.done) return;
          chainSent.done = true;
          try {
            const chain = [];
            let node = el;
            let depth = 0;
            while (node && node !== document.body && depth < 9) {
              const style = window.getComputedStyle(node);
              const rect = node.getBoundingClientRect();
              chain.push({
                tag: node.tagName.toLowerCase(),
                cls: String(node.className || '').slice(0, 60),
                ch: node.clientHeight,
                sh: node.scrollHeight,
                oy: style.overflowY,
                pos: style.position,
                top: Math.round(rect.top),
                h: Math.round(rect.height),
              });
              node = node.parentElement;
              depth += 1;
            }
            diag({ event: 'dom-chain', win: window.innerHeight, chain });
          } catch {
            /* 探针失败不影响功能 */
          }
        };
        const measure = () => {
          try {
            const rect = el.getBoundingClientRect();
            // 取「所有祖先里最紧的框」：每个有高度的祖先各算一次可用高度，取最小值。
            // 只挑最大的那个会选中外层滚动体（它把输入框那 100 多像素也算进去），
            // 面板就会高出可见区、被顶出去，表现得像「共享滚动」。
            let available = window.innerHeight - rect.top;
            let basis = 'window';
            let node = el.parentElement;
            let depth = 0;
            while (node && node !== document.body && depth < 6) {
              if (node.clientHeight > 0) {
                const box = node.getBoundingClientRect();
                const offset = rect.top - box.top + node.scrollTop;
                const room = node.clientHeight - offset;
                if (room > 0 && room < available) {
                  available = room;
                  basis = String(node.className || node.tagName).slice(0, 24);
                }
              }
              node = node.parentElement;
              depth += 1;
            }
            const next = Math.max(240, Math.floor(available - 8));
            if (Math.abs(next - last) > 2) {
              last = next;
              setBodyHeight(next);
              diag({ event: 'panel-height', height: next, basis, win: window.innerHeight });
            }
          } catch {
            /* 量不到就用 100% 兜底 */
          }
        };
        measure();
        dumpChain();
        const timer = setInterval(measure, 600);
        window.addEventListener('resize', measure);
        return () => {
          clearInterval(timer);
          window.removeEventListener('resize', measure);
        };
      }, []);
      const timerRef = React.useRef(null);

      const say = (text) => {
        setNotice(text);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setNotice(''), 6000);
      };

      /**
       * 卡内写操作串行化。所有会改账本的动作都必须从这里过：
       * 已经在跑就直接挡下并说清在等谁，不会排队、不会静默覆盖。
       * 20 秒没返回就解锁（服务端可能只是慢；解锁后人可以刷新看账本落地了没有）。
       */
      const runOp = async (item, label, fn) => {
        const current = cardOpOf(item.id);
        if (current) {
          say(`「${item.id}」正在执行「${current.label}」，等它返回再点（这张卡其余写入按钮已锁）`);
          return undefined;
        }
        beginCardOp(item.id, label);
        let timer = null;
        try {
          const timeout = new Promise((resolve) => {
            timer = setTimeout(() => resolve(SLOW_OP), 20000);
          });
          const result = await Promise.race([fn(), timeout]);
          if (result === SLOW_OP) {
            diag({ event: 'card-op-timeout', id: item.id, label });
            say(`「${item.id}」的「${label}」20 秒没返回：先解锁，等会儿刷新看账本有没有落`);
          }
          return result;
        } catch (error) {
          const reason = String((error && error.message) || error);
          diag({ event: 'card-op-error', id: item.id, label, reason });
          say(`「${label}」失败：${reason}`);
          return undefined;
        } finally {
          if (timer) clearTimeout(timer);
          endCardOp(item.id, label);
        }
      };

      React.useEffect(
        () => () => {
          if (timerRef.current) clearTimeout(timerRef.current);
        },
        [],
      );

      // f-785（望月 2026-11-08）：淘汰「机机 / 人工」两个子面板 —— 焦点页要能看见**全部**未收尾焦点。
      // 以前机机条目只在「机机」页，人问的东西被派成机机条目后就从焦点页消失，人以为它没在做。
      // f-785：因果链 —— 把「收尾的 / 执行中的」焦点按 links 串成链。
      // 判据：链上还有任何一条没收尾的整条链都显示；**人发起的链全收尾了也一直留着**（f-785），
      // 机器只过滤「全收尾且与人无关」的链，隐藏只能人来点（f-785 顺手把说明文案与代码对齐）。
      // 显示刻意做粗：只要看得出「谁牵着谁、哪一条还开着」，不展开细节（细节在「执行中」里点）。
      const chainGroups = React.useMemo(() => {
        const g = (board && board.graph) || { nodes: [], edges: [] };
        const nodes = Array.isArray(g.nodes) ? g.nodes : [];
        const edges = Array.isArray(g.edges) ? g.edges : [];
        const byId = new Map(nodes.map((n) => [n.id, n]));
        const parent = new Map(nodes.map((n) => [n.id, n.id]));
        const find = (x) => {
          let cur = parent.get(x);
          while (cur !== parent.get(cur)) cur = parent.get(cur);
          return cur;
        };
        const union = (a, b) => {
          const ra = find(a);
          const rb = find(b);
          if (ra !== rb) parent.set(ra, rb);
        };
        for (const e of edges) {
          if (!e || !byId.has(e.from) || !byId.has(e.to)) continue;
          union(e.from, e.to);
        }
        const groups = new Map();
        for (const n of nodes) {
          const root = find(n.id);
          if (!groups.has(root)) groups.set(root, []);
          groups.get(root).push(n);
        }
        const hidden = new Set(Array.isArray(g.hiddenChains) ? g.hiddenChains : []);
        const inGroup = (rows, id) => rows.some((row) => row.id === id);
        return [...groups.values()]
          .map((rows) => {
            // 链根：组内没有入边的那个；优先取「人发起」的（望月：第一条往往就是人的需求）。
            const hasIncoming = new Set(edges.filter((e) => inGroup(rows, e.to)).map((e) => e.to));
            const roots = rows.filter((row) => !hasIncoming.has(row.id));
            const humanRoot = rows.find((row) => row.origin === 'human');
            const root = humanRoot || roots[0] || rows[0];
            const hasOpen = rows.some((row) => !['done', 'dropped'].includes(String(row.status)));
            return { rows, root: root.id, human: rows.some((row) => row.origin === 'human'), hasOpen };
          })
          .filter((group) => group.rows.length > 1)
          // 机器可以过滤「全收尾且与人无关」的链；**人发起的链永远不收**（f-785）。
          .filter((group) => group.hasOpen || group.human)
          // 只有人类点过「隐藏」的链才不显示 —— 这个集合只由面板按钮写入。
          .filter((group) => !hidden.has(group.root))
          .sort((a, b) => b.rows.length - a.rows.length);
      }, [board]);

      /**
       * f-785：链节点那一行要能看出「处理到哪一步」——卡点优先，其次下一步，最后最近结论。
       * 判据来源是宿主给的 node 字段（chainNodeOf，从条目现成字段取，不推断）；
       * 三者都没有就返回空串，不占版面（望月：链上「不显示那么仔细」）。
       */
      const chainStepText = (row) => {
        const stall = String((row && row.stall) || '').trim();
        const stallNote = String((row && row.stallNote) || '').trim();
        if (stall || stallNote) return `⛔ ${stallNote || stall}`;
        const next = String((row && row.next) || '').trim();
        if (next) return `→ ${next}`;
        const conclusion = String((row && row.lastConclusion) || '').trim();
        if (conclusion) return `✓ ${conclusion}`;
        return '';
      };

      const latest = (() => {
        const human = board && Array.isArray(board.open) ? board.open : [];
        return human;
      })();
      // 活跃自动收缩：展开着的那条一旦「正在跑」，立刻收回去，版面让给还能动的事。
      // 只收展开的那一条，不动别的；跑完仍可手动展开（不代表锁死）。
      React.useEffect(() => {
        ensureFocusPulseStyle();
        if (!expandedId) return;
        const target = (latest || []).find((row) => row.id === expandedId);
        if (target && target.tone === 'active') setExpandedId('');
      }, [expandedId, latest]);
      // 排序优先级：待拍板的选择题 → 待复核 → 其余。决策优先，这是「快速决策」的入口。
      const rank = (item) => {
        // 待澄清的东西堵着所有后续动作，排最前。
        if ((item.kind || 'task') === 'clarify') return 0;
        if (item.kind === 'choice' && !item.decision) return 1;
        return item.review && item.review !== 'fresh' ? 2 : 3;
      };
      const kinds = ['all', 'clarify', 'choice', 'task', 'blocked', 'waiting'];
      const kindCount = (kind) =>
        kind === 'all' ? latest.length : latest.filter((item) => (item.kind || 'task') === kind).length;
      const visible = latest.filter((item) => filterKind === 'all' || (item.kind || 'task') === filterKind);
      /**
       * 层级排序：主焦点在前，它的子焦点紧跟其后并缩进；孙焦点再进一层。
       * 人只要看「主焦点那一行 + 它下面缩进的孩子」，就能判断该在哪一层切入决策。
       */
      const byParent = new Map();
      for (const item of visible) {
        const key = item.parentId || '';
        if (!byParent.has(key)) byParent.set(key, []);
        byParent.get(key).push(item);
      }
      const presentedIds = new Set(visible.map((item) => item.id));
      const ordered = [];
      const walk = (parentId, depth) => {
        const list = (byParent.get(parentId) || []).slice().sort((a, b) => rank(a) - rank(b));
        for (const item of list) {
          ordered.push({ item, depth });
          walk(item.id, depth + 1);
        }
      };
      // 根 = 没有 parentId，或父条目不在当前可见集合里（例如父被筛掉）
      walk('', 0);
      for (const item of visible) {
        if (!ordered.some((row) => row.item.id === item.id) && !presentedIds.has(item.parentId)) {
          ordered.push({ item, depth: 0 });
        }
      }
      const items = ordered.map((row) => row.item);
      const depthOf = (id) => {
        const row = ordered.find((entry) => entry.item.id === id);
        return row ? row.depth : 0;
      };
      /** 这条（含它的子）里有多少条在等人：人扫一眼就知道该往哪一层切。 */
      const humansUnder = (id) => {
        const self = visible.find((item) => item.id === id);
        const kids = visible.filter((item) => item.parentId === id);
        const count = (self && self.stall && self.stall.owner === 'human' ? 1 : 0) +
          kids.filter((kid) => kid.stall && kid.stall.owner === 'human').length;
        return count;
      };
      const counts = (board && board.counts) || { open: 0, doing: 0, blocked: 0, total: 0 };
      const mine = latest.filter((item) => sessionOf(item) && sessionOf(item) === props.sessionId).length;
      const due = latest.filter((item) => item.review && item.review !== 'fresh').length;
      const pending = latest.filter((item) => item.kind === 'choice' && !item.decision && (item.options || []).length > 0)
        .length;

      const fill = (item, payload) =>
        runOp(item, '回填', async () => {
          const next = await postItem({ id: item.id, status: 'fill', ...payload });
          diag({ event: 'panel-fill', id: item.id, ok: Boolean(next) });
          if (next) {
            setBoard(next);
            say(`已记录「${item.id}」的执行结果`);
          } else {
            say(`回填失败：「${item.id}」未能写入账本`);
          }
        });

      const decide = (item, optionId) =>
        runOp(item, '决策', async () => {
          const next = await postItem({ id: item.id, status: 'decide', optionId });
          diag({ event: 'panel-decide', id: item.id, optionId, ok: Boolean(next) });
          if (next) {
            setBoard(next);
            say(`已决策「${item.id}」：选 ${optionId}，下一步已改写`);
          } else {
            say(`决策失败：「${item.id}」未能写入账本`);
          }
        });

      /** 超级焦点（f-362）：唯一一条、置顶；人工指定后机器不再替换，直到它收尾。 */
      const markSuper = (item) =>
        runOp(item, '超级焦点', async () => {
          const isSuper = Boolean(board && board.superFocus && board.superFocus.id === item.id);
          const next = await postItem({ id: item.id, status: isSuper ? 'unsuper' : 'super' });
          if (next) {
            setBoard(next);
            say(
              isSuper
                ? `已交还机器自选（原超级焦点「${item.id}」保留为普通条目）`
                : `★「${item.id}」现在是超级焦点：机器不再替换它，直到它收尾或搁置`,
            );
          } else {
            say(`超级焦点设置失败：「${item.id}」未能写入账本`);
          }
        });

      const audit = (item) =>
        runOp(item, '复核', async () => {          const next = await postItem({ id: item.id, status: 'review' });
          diag({ event: 'panel-review', id: item.id, ok: Boolean(next) });
          if (next) {
            setBoard(next);
            say(`已复核「${item.id}」：产物基线重建，过期计时重置`);
          } else {
            say(`复核失败：「${item.id}」未能写入账本`);
          }
        });

      const finish = (item) =>
        runOp(item, '收尾', async () => {
          const next = await postItem({ id: item.id, status: 'done' });
          diag({ event: 'panel-finish', id: item.id, ok: Boolean(next) });
          if (next) {
            setBoard(next);
            say(`已把「${item.id}」标记收尾（仍能在「已收尾」里翻到）`);
          } else {
            say(`收尾失败：「${item.id}」未能写入账本`);
          }
        });

      /** 一键待定：搁置但没放弃，不进已收尾、不参与自动调度（望月 2026-11-04 要求）。 */
      const park = (item) =>
        runOp(item, '待定', async () => {
          const next = await postItem({ id: item.id, status: 'pending', reason: '人工在卡片上点「待定」' });
          diag({ event: 'panel-park', id: item.id, ok: Boolean(next) });
          if (next) {
            setBoard(next);
            say(`「${item.id}」已放进待定（没放弃，随时可恢复）`);
          } else {
            say(`置为待定失败：「${item.id}」未能写入账本`);
          }
        });

      /** 就地改授权：卡在授权的条目不用跳去「授权」页。 */
      const setGrantMode = async (grant, mode) => {
        const next = await postGrant({
          action: 'set',
          id: grant.id,
          mode,
          days: mode === 'timed' ? Number(grant.days) || 7 : undefined,
        });
        diag({ event: 'inline-grant', id: grant.id, mode, ok: Boolean(next) });
        if (next) {
          setGrants(next);
          say(`已把 ${grant.id} 改成「${GRANT_MODE_LABEL[mode]}」`);
        } else {
          say(`改 ${grant.id} 失败：授权台账没响应`);
        }
      };

      /**
       * 收尾条目不是「重开」，而是「重新判断」：把当初的初衷/过程/结论发给它，
       * 让它对当下的代码与文档重新判一遍，产出新条目——或者明确说不需要。
       */
      const rejudge = (entry) =>
        runOp(entry, '重新判断', async () => {
          if (!sessionOf(entry)) {
            say(`「${entry.id}」没有会话归属，发不出去`);
            return;
          }
          const lockedBy = lockReasonFor(entry, '', liveRunningSession(props));
          if (lockedBy) {
            say(lockedBy);
            return;
          }
          const text = framePrompt(
            entry,
            entry.rejudgePrompt ||
              `【重新判断】${entry.id}「${entry.title}」：请结合当下的代码与文档重新判断一次，结论写在答复里；该变的用 focus update / close 反映到账本。`,
          );
          setJudging(entry.id, true);
          try {
            const sid = await ensureSessionId(entry);
            await sendIntoSession(props, { ...entry, sessionId: sid }, text);
            diag({ event: 'rejudge-send', id: entry.id, ok: true });
            // 点完就缩回：卡片立刻收成一行（只剩标题 + 「⟳ 判断中」），把版面让给别的焦点。
            // 之前只有「发送」会收，重新判断不会——人点了看不到变化，还以为没生效（望月 2026-11-05）。
            // 缩回靠 FocusPanel 自己的 expandedId（setOpened 属于 useSender，这里不可用）。
            setExpandedId('');
            // 回写时间戳：同一个对话变动只触发一次，不会反复发
            postItem({ id: entry.id, lastJudgeAt: Date.now() }).then((next) => { if (next) setBoard(next); });
            setBusy(sid, entry.id);
            waitSessionIdle(props, sid, 30 * 60 * 1000)
              .catch(() => {})
              // f-991：自动级联（判断完顺手再发一轮）随连发一起下线 —— 要接着做由人再点一次。
              .then(() => {})
              .finally(() => {
                clearBusy(sid, entry.id);
                setJudging(entry.id, false);
              });
            say(`已让「${entry.id}」按当下的代码重新判断：它会给新条目，或明确说不需要`);
          } catch (error) {
            const reason = String((error && error.message) || error);
            diag({ event: 'rejudge-send', id: entry.id, ok: false, reason });
            setJudging(entry.id, false);
            say(`重新判断没能发出去：${reason}`);
          }
        });

      const open = (item) => {
        // 跳转只作为显式选项保留：默认发送完就留在这儿，不打断正在处理的别的焦点。
        const workspace = openWorkspaceService(props);
        const target = sessionOf(item);
        if (!workspace || !target) {
          say(`无法跳转（${target ? 'uiWorkspace.openSession 不可用' : '这条没有记录会话'}）`);
          return;
        }
        try {
          workspace.openSession(target);
          diag({ event: 'panel-open', id: item.id, navigated: true });
        } catch (error) {
          const reason = String((error && error.message) || error);
          diag({ event: 'panel-open', id: item.id, navigated: false, reason });
          say(`无法跳转（${reason}）`);
        }
      };

      /**
       * 「去对话」：切到这条记录所在的会话，并滚到它自己那一轮。
       * 轮次由宿主算（/focus-board/trace 里 turn —— 以 turn/start 为界，提示词提到这条 id 的那一轮），
       * 客户端不再自己猜；取不到就只做跳转，不阻断。
       */
      const openAtTurn = async (entry) => {
        const workspace = openWorkspaceService(props);
        // f-748：已收尾条目跳「干活处」而不是「提问处」，否则看到的是需求、不是结论。
        const target = workSessionOf(entry);
        if (!workspace || !target) {
          say(`无法跳转（${target ? 'uiWorkspace.openSession 不可用' : '这条没有记录会话'}）`);
          return;
        }
        let turn = 0;
        let head = '';
        try {
          const response = await fetch(
            `${API}trace?session=${encodeURIComponent(target)}&item=${encodeURIComponent(entry.id)}&limit=3`,
          );
          const data = await response.json();
          turn = Number(data.turn) || 0;
          head = String(data.promptHead || '');
        } catch {
          /* 取不到轮次就只切会话 */
        }
        try {
          workspace.openSession(target);
        } catch (error) {
          say(`无法跳转（${String((error && error.message) || error)}）`);
          return;
        }
        diag({ event: 'panel-open-turn', id: entry.id, turn });
        if (turn) {
          scrollToTurn(turn, head);
          say(`已切到这段对话 · 定位到第 ${turn} 轮`);
        } else {
          say('已切到这段对话（没记到具体轮次，往后翻一下）');
        }
      };

      // 面板里点「▶ 发到这条会话」= 直接送达，发完停在本页。
      const { sending, textFor, send, sendWith, toggleEdit, changeDraft, resetDraft, isEditing } = useSender(
        props,
        setBoard,
        say,
      );

      /** 复核状态徽标：过期 / 依据已变 / 依据丢失。 */
      const reviewBadge = (item) => {
        if (!item.review || item.review === 'fresh') {
          return item.reviewedAt ? h('span', null, '· 已复核') : null;
        }
        const text = {
          stale: `⟳ 过期 ${item.reviewDays} 天`,
          drifted: '⚠ 依据已变',
          missing: '⚠ 依据丢失',
        }[item.review] || '待复核';
        const title =
          Array.isArray(item.reviewChanged) && item.reviewChanged.length
            ? `变更：${item.reviewChanged.join(', ')}`
            : '超过复核周期，结论可能已不成立';
        return h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)' }, title }, `· ${text}`);
      };

      /** 流程可视化：一件事的步骤链，已走过的在上，当前步高亮，剩下的是待办。 */
      const STEP_META = {
        done: { glyph: '✓', color: 'var(--dsw-alias-state-success-primary)' },
        doing: { glyph: '▶', color: 'var(--dsw-alias-brand-primary)' },
        blocked: { glyph: '!', color: 'var(--dsw-alias-state-warn-primary)' },
        todo: { glyph: '○', color: 'var(--dsw-alias-label-secondary)' },
      };

      const planFlow = (item) => {
        const steps = Array.isArray(item.plan) ? item.plan : [];
        if (steps.length === 0) return null;
        const progress = item.progress || { done: 0, total: steps.length };
        return h(
          'div',
          {
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
              borderLeft: '1px solid var(--dsw-alias-border-l1)',
              paddingLeft: 10,
              marginTop: 2,
            },
          },
          h(
            'div',
            { style: { color: 'var(--dsw-alias-label-secondary)', marginBottom: 2 } },
            `流程 ${progress.done}/${progress.total}`,
          ),
          ...steps.map((step, index) => {
            const meta = STEP_META[step.state] || STEP_META.todo;
            return h(
              'div',
              {
                key: `${index}-${step.title}`,
                style: { display: 'flex', gap: 8, alignItems: 'baseline', lineHeight: '19px' },
              },
              h('span', { style: { flex: '0 0 auto', width: 14, color: meta.color, fontWeight: 600 } }, meta.glyph),
              h(
                'span',
                {
                  style: {
                    color:
                      step.state === 'todo'
                        ? 'var(--dsw-alias-label-secondary)'
                        : 'var(--dsw-alias-label-primary)',
                    fontWeight: step.state === 'doing' ? 600 : 400,
                  },
                },
                step.title,
                step.note
                  ? h(
                      'span',
                      { style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 400 } },
                      ` — ${step.note}`,
                    )
                  : null,
              ),
            );
          }),
        );
      };

      const card = (item) => {
        const owner = ownerBadge(item);
        // 这张卡此刻被哪个写动作占着：占着的时候，卡上所有写账本的按钮一起锁。
        const op = cardOpOf(item.id);
        const cardBusy = Boolean(op);
        const busyLabel = op ? op.label : '';
        // 推进中的卡：整张变灰、自动折叠、不许展开（望月 2026-11-05 明确要求）。
        const pulling = pullingReasons(item);
        const pullingLock = pulling.length > 0;
        const pullHint = pullingLock ? pullingHint(pulling) : '';
        const locked = cardBusy || pullingLock;
        const lockWhy = cardBusy ? `「${busyLabel}」正在执行，等账本返回；这张卡其余交互一起锁住（避免两次动作叠在一起）` : pullHint;
        // 展开与锁互斥：锁着的时候哪怕之前是展开的也不渲染，解锁后自动回到原状态。
        const expanded = !locked && expandedId === item.id;
        const cardLockWhy = lockWhy;
        // 「重新判断」是发消息，不是写账本：除了卡内锁，还要避开连发和正在跑的会话。
        const judgeState = judgingOf(item.id);
        const sessionHolder = busyOf(sessionOf(item));
        const judgeBlock = locked
          ? lockWhy
          : judgeState
            ? '已经发出去了，正在后台判断；这条会话跑完之前按钮不会解锁（结果会写回账本）'
            : sessionHolder
              ? `这个对话正在跑「${sessionHolder.itemId}」，等它这一轮跑完再判断（避免两条提示叠在一起）`
              : '';
        return h(
          'div',
          {
            key: item.id,
            id: `focus-card-${item.id}`,
            className: locked ? 'fb-pulling' : '',
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              padding: '10px 12px',
              border: `1px ${locked ? 'dashed' : 'solid'} var(--dsw-alias-border-l1)`,
              // 左侧色条 + 呼吸灯 = 「这条正在跑」：样式即状态，不用读字（望月 2026-11-05 第三次提）。
              borderLeft:
                item.tone === 'active'
                  ? '3px solid var(--dsw-alias-brand-primary)'
                  : item.tone === 'attention'
                    ? '3px solid var(--dsw-alias-state-warn-primary)'
                    : '3px solid var(--dsw-alias-border-l2)',
              animation: item.tone === 'active' ? 'fbPulse 2s ease-in-out infinite' : 'none',
              borderRadius: 10,
              background: 'var(--dsw-alias-bg-layer-1)',
              // 变得不显眼：降饱和 + 半透明，但文字仍读得清（0.55 以下就看不清标题了）。
              opacity: locked ? 0.58 : 1,
              filter: locked ? 'saturate(0.45)' : 'none',
            },
          },
          h(
            'div',
            {
              role: 'button',
              tabIndex: locked ? -1 : 0,
              onClick: () => {
                if (locked) {
                  say(cardLockWhy || '这张卡正在被推进，等它跑完再展开');
                  return;
                }
                setExpandedId(expanded ? '' : item.id);
              },
              title: locked
                ? `${cardLockWhy}（这张卡已折叠且不可展开）`
                : expanded
                  ? '收起这条'
                  : '展开这条（同一时间只展开一条）',
              // f-542：允许换行 + 标题可收缩 —— 否则长状态徽章会把后面的东西挤出卡片（按钮看不见）。
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                rowGap: 6,
                flexWrap: 'wrap',
                minWidth: 0,
                cursor: locked ? 'not-allowed' : 'pointer',
              },
            },
            dot(item.status),
            h(
              'span',
              { style: { color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' } },
              item.id,
            ),
            h(
              'span',
              { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' } },
              item.title,
            ),
            // 望月 2026-11-07（f-502）：超焦开关放进标题行，且**活跃（锁住）时也能点** ——
            // 以前活跃卡整张禁用、连展开都不许，于是「最该被提到最前面」的那条反而设不了超焦。
            // f-542（望月 2026-11-07「没找到提升为超级焦点的按钮」）：开关挪到标题之后、状态徽章之前，
            // 并且标题行允许换行 —— 原来它在长徽章后面，窗口窄时被挤出卡片右侧，等于看不见。
            (() => {
              const on = Boolean(board && board.superFocus && board.superFocus.id === item.id);
              return h(
                'button',
                {
                  type: 'button',
                  'data-fb-super-toggle': item.id,
                  onClick: (event) => {
                    // 标题行本身是「展开」按钮：别让一次点击同时切超焦和展开。
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
                    markSuper(item);
                  },
                  title: on
                    ? '点一下取消超级焦点（交还机器自选）'
                    : '点一下把这条设为超级焦点：全账本唯一、最高调度优先、单开一条对话专门推它（活跃/锁住时也能设）',
                  style: {
                    flex: '0 0 auto',
                    padding: '1px 8px',
                    borderRadius: 999,
                    border: '1px solid #f59e0b',
                    background: on ? '#f59e0b' : 'transparent',
                    color: on ? '#3b2400' : '#b45309',
                    fontFamily: 'inherit',
                    fontSize: 11,
                    fontWeight: 700,
                    lineHeight: '18px',
                    cursor: 'pointer',
                  },
                },
                on ? '★ 取消超焦' : '☆ 设为超焦',
              );
            })(),
            h(
              'span',
              {
                title: owner.title,
                style: {
                  marginLeft: 'auto',
                  flex: '0 1 auto',
                  minWidth: 0,
                  maxWidth: '100%',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  padding: '1px 7px',
                  borderRadius: 999,
                  border: '1px solid var(--dsw-alias-border-l1)',
                  color: 'var(--dsw-alias-label-secondary)',
                },
              },
              `${(STATUS_META[item.status] || STATUS_META.open).label} · ${
                { choice: '选择题', task: '执行', blocked: '受阻', waiting: '等待', clarify: '待澄清' }[item.kind || 'task']
              } · ${owner.text}${
                item.verify && item.verify.mode && item.verify.mode !== 'machine' && !item.verify.result
                  ? item.verify.mode === 'blind'
                    ? ' · 🙈 待回填'
                    : ' · 📝 待回报'
                  : ''
              } · ${agoText(item.updatedAt)}`,
            ),
            locked
              ? h(
                  'span',
                  {
                    title: cardLockWhy,
                    style: {
                      flex: '0 0 auto',
                      padding: '0 7px',
                      borderRadius: 999,
                      border: '1px solid var(--dsw-alias-state-warn-primary)',
                      color: 'var(--dsw-alias-state-warn-primary)',
                      fontSize: 11,
                    },
                  },
                  cardBusy
                    ? `⏳ ${busyLabel}中`
                    : judgingOf(item.id)
                      ? '⟳ 判断中'
                      : '◌ 刚有动静',
                )
              : null,
            // 推进中的微动态图标：这卡自己在动，不是卡住了；同时把展开箭头换掉。
            locked
              ? h('span', {
                  className: 'fb-spin',
                  title: cardLockWhy,
                  style: { flex: '0 0 auto', color: 'var(--dsw-alias-brand-primary)' },
                }, '◌')
              : h(
                  'span',
                  { style: { flex: '0 0 auto', color: 'var(--dsw-alias-label-secondary)' } },
                  expanded ? '▾' : '▸',
                ),
          ),
          // 锁住的时候：整张卡一起说明「在等什么、为什么点不动」，而不是让人对着灰按钮猜。
          locked
            ? h(
                'div',
                {
                  style: {
                    padding: '6px 8px',
                    borderRadius: 6,
                    border: '1px solid var(--dsw-alias-state-warn-primary)',
                    background: 'var(--dsw-alias-bg-layer-1)',
                    color: 'var(--dsw-alias-state-warn-primary)',
                    fontSize: 12,
                    lineHeight: '18px',
                  },
                },
                cardBusy
                  ? `⏳ 正在执行「${busyLabel}」… 这张卡的所有交互（展开 / 决策 / 回填 / 收尾 / 待定 / 复核 / 发送 / 重新判断）已一起锁住，等它返回再点。唯一例外：标题行的「☆ 设为超焦」始终可点。`
                  : `▶ ${cardLockWhy}。为了让你专心看别的，它已被折叠、变灰、展开也点不动；跑完自动恢复。唯一例外：标题行的「☆ 设为超焦」始终可点 —— 正在跑的那条恰好最需要提到最前面。`,
              )
            : null,
          // 默认折叠；同一时间只展开一条 —— 展开新的，旧的自然收起。
          expanded
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          item.parentId
            ? h(
                'div',
                { style: { color: 'var(--dsw-alias-label-secondary)', lineHeight: '18px' } },
                h('span', null, '属于主焦点：'),
                h(
                  'span',
                  {
                    role: 'button',
                    tabIndex: 0,
                    onClick: () => {
                      setExpandedId(item.parentId);
                      const node = document.getElementById(`focus-card-${item.parentId}`);
                      if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' });
                    },
                    style: { color: 'var(--dsw-alias-brand-primary)', cursor: 'pointer' },
                  },
                  item.parentId,
                ),
              )
            : null,
          // 主焦点：把散在各对话里的同一条事收在这下面，子条目各自保留出处。
          Array.isArray(item.children) && item.children.length > 0
            ? h(
                'div',
                {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    padding: '8px 10px',
                    border: '1px dashed var(--dsw-alias-border-l1)',
                    borderRadius: 8,
                  },
                },
                h('div', { style: { fontWeight: 600 } }, `主焦点 · 含 ${item.children.length} 条子焦点`),
                ...item.children.map((child) =>
                  h(
                    'div',
                    { key: child.id, style: { display: 'flex', gap: 8, alignItems: 'baseline', lineHeight: '18px' } },
                    h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, child.id),
                    h('span', { style: { flex: '1 1 auto' } }, child.title),
                    h(
                      'span',
                      { style: { color: 'var(--dsw-alias-label-secondary)', flex: '0 0 auto' } },
                      `${child.sessionId ? `会话 ${child.sessionId.slice(-6)}` : '无会话'} · ${agoText(child.updatedAt)}`,
                    ),
                  ),
                ),
              )
            : null,
          item.intent && item.intent !== item.title
            ? h(
                'div',
                { style: { color: 'var(--dsw-alias-label-secondary)', lineHeight: '18px' } },
                h('span', null, '初衷：'),
                item.intent,
              )
            : null,
          // 待澄清：把他话里的模糊点/矛盾点逐条摆出来，配上依据和要他答的问题。
          (item.kind || 'task') === 'clarify' && Array.isArray(item.issues) && item.issues.length > 0
            ? h(
                'div',
                {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    padding: '8px 10px',
                    border: '1px solid var(--dsw-alias-state-warn-primary)',
                    borderRadius: 8,
                    background: 'var(--dsw-alias-bg-layer-1)',
                  },
                },
                h(
                  'div',
                  { style: { fontWeight: 600, color: 'var(--dsw-alias-state-warn-primary)' } },
                  `⚠ 这句里还有 ${item.issues.length} 处没定死，先别动手：`,
                ),
                ...item.issues.map((issue, index) =>
                  h(
                    'div',
                    { key: `issue-${index}`, style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                    h(
                      'div',
                      { style: { color: 'var(--dsw-alias-label-primary)', lineHeight: '18px' } },
                      h(
                        'span',
                        { style: { fontWeight: 600, color: 'var(--dsw-alias-state-warn-primary)' } },
                        `${ISSUE_GLYPH[issue.kind] || '❓'} ${issue.label}`,
                      ),
                      `：${issue.point}`,
                    ),
                    issue.evidence
                      ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)', lineHeight: '18px' } }, `依据：${issue.evidence}`)
                      : null,
                    issue.ask
                      ? h('div', { style: { color: 'var(--dsw-alias-brand-primary)', lineHeight: '18px' } }, `要你答：${issue.ask}`)
                      : null,
                  ),
                ),
              )
            : null,
          planFlow(item),
          item.verify && item.verify.mode && item.verify.mode !== 'machine'
            ? h(FillForm, {
                item,
                locked: locked,
                busyLabel,
                lockWhy: cardLockWhy,
                onSubmit: (payload) => fill(item, payload),
              })
            : null,
          Array.isArray(item.options) && item.options.length > 0
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 2 } },
                h(
                  'div',
                  { style: { color: 'var(--dsw-alias-label-secondary)' } },
                  item.decision
                    ? `已选：${item.decision.optionId}「${item.decision.label}」${
                        item.decision.auto ? '（自动）' : '（你选的）'
                      }${item.decision.executor ? ` · ${EXECUTOR_LABEL[item.decision.executor] || '机器执行'}` : ''}${
                        item.decision.reason ? ` · ${item.decision.reason}` : ''
                      }`
                    : '选一个就能继续：',
                ),
                ...item.options.map((option) => {
                  const chosen = Boolean(item.decision && item.decision.optionId === option.id);
                  const decided = Boolean(item.decision && item.decision.optionId);
                  const redecide = Boolean(redecideIds[item.id]);
                  // 已决策的卡片默认把选项锁住：再点一下会静默改掉决定，那是最误导人的交互。
                  const optionLocked = locked || (decided && !redecide);
                  const optionLockWhy = locked
                    ? cardLockWhy
                    : decided && !redecide
                      ? `已决定选「${item.decision.optionId}」；要改选先点下面的「重新选」（避免手滑改掉已经写进账本的决定）`
                      : '';
                  const pref =
                    item.preference && item.preference.option && item.preference.option.id === option.id
                      ? item.preference
                      : null;
                  return h(
                    'button',
                    {
                      key: option.id,
                      type: 'button',
                      disabled: optionLocked,
                      onClick: () => {
                        if (optionLocked) {
                          say(optionLockWhy);
                          return;
                        }
                        decide(item, option.id);
                      },
                      title: optionLockWhy || `选 ${option.id}：${option.label}`,
                      style: {
                        display: 'flex',
                        alignItems: 'baseline',
                        gap: 8,
                        textAlign: 'left',
                        padding: '6px 10px',
                        borderRadius: 8,
                        border: `1px solid ${
                          chosen ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'
                        }`,
                        background: chosen ? 'var(--dsw-alias-bg-layer-2)' : 'var(--dsw-alias-bg-base)',
                        color: 'var(--dsw-alias-label-primary)',
                        fontFamily: 'inherit',
                        fontSize: 12,
                        cursor: optionLocked ? 'not-allowed' : 'pointer',
                        opacity: optionLocked && !chosen ? 0.5 : 1,
                      },
                    },
                    h(
                      'span',
                      { style: { fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' } },
                      option.id,
                    ),
                    h(
                      'span',
                      {
                        style: {
                          flex: '0 0 auto',
                          padding: '0 6px',
                          borderRadius: 999,
                          border: '1px solid var(--dsw-alias-border-l1)',
                          color: 'var(--dsw-alias-label-secondary)',
                          fontSize: 11,
                        },
                      },
                      EXECUTOR_LABEL[option.executor || 'machine'] || '机器执行',
                    ),
                    h(
                      'span',
                      { style: { flex: '1 1 auto' } },
                      option.label,
                      option.note
                        ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, ` — ${option.note}`)
                        : null,
                    ),
                    option.recommended
                      ? h('span', { style: { color: 'var(--dsw-alias-brand-primary)' } }, '推荐')
                      : null,
                    pref
                      ? h(
                          'span',
                          { style: { color: 'var(--dsw-alias-label-secondary)' } },
                          `历史 ${pref.hits}/${pref.total}`,
                        )
                      : null,
                  );
                }),
                item.decision && item.decision.optionId
                  ? h(
                      'div',
                      {
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          flexWrap: 'wrap',
                          fontSize: 12,
                          color: 'var(--dsw-alias-label-secondary)',
                        },
                      },
                      redecideIds[item.id]
                        ? h('span', null, '改选中：选一个就会覆盖上一次决定（账本里会留下新的一次）。')
                        : h('span', null, '选项已锁定，防止手滑改掉已经写进账本的决定。'),
                      redecideIds[item.id]
                        ? h(
                            'button',
                            {
                              type: 'button',
                              onClick: () => setRedecideIds((prev) => ({ ...prev, [item.id]: false })),
                              style: { ...BUTTON_STYLE, fontSize: 11 },
                            },
                            '取消改选',
                          )
                        : h(
                            'button',
                            {
                              type: 'button',
                              disabled: locked,
                              title: locked ? cardLockWhy : '允许这张卡重新选一次（会覆盖上一次决定）',
                              onClick: () => {
                                if (locked) return;
                                setRedecideIds((prev) => ({ ...prev, [item.id]: true }));
                              },
                              style: {
                                ...BUTTON_STYLE,
                                fontSize: 11,
                                opacity: locked ? 0.45 : 1,
                                cursor: locked ? 'not-allowed' : 'pointer',
                              },
                            },
                            '重新选',
                          ),
                    )
                  : null,
              )
            : null,
          Array.isArray(item.links) && item.links.length > 0
            ? h(
                'div',
                { style: { display: 'flex', flexWrap: 'wrap', gap: 10, color: 'var(--dsw-alias-label-secondary)' } },
                ...item.links.map((link, index) =>
                  h(
                    'span',
                    { key: `out-${index}` },
                    `${
                      link.kind === 'blocks' ? '阻塞' : link.kind === 'parent' ? '包含' : '相关'
                    } → ${link.to}`,
                  ),
                ),
              )
            : null,
          Array.isArray(item.inbound) && item.inbound.length > 0
            ? h(
                'div',
                { style: { display: 'flex', flexWrap: 'wrap', gap: 10, color: 'var(--dsw-alias-label-secondary)' } },
                ...item.inbound.map((link, index) =>
                  h(
                    'span',
                    { key: `in-${index}` },
                    `${
                      link.kind === 'blocks' ? '被阻塞于' : link.kind === 'parent' ? '属于' : '被关联于'
                    } ${link.from}`,
                  ),
                ),
              )
            : null,
          item.next
            ? h(
                'div',
                { style: { color: 'var(--dsw-alias-label-primary)', lineHeight: '18px' } },
                h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, nextLabel(item)),
                `：${item.next}`,
              )
            : null,
          item.lastNote
            ? h(
                'div',
                { style: { color: 'var(--dsw-alias-label-secondary)', lineHeight: '18px' } },
                h('span', null, '最近进展：'),
                item.lastNote,
              )
            : null,
          /** 缺授权：直接把「授权台」那一行搬进卡片（四档 + 限时 + 备注），点一下立即生效。 */
          (() => {
            const cats = Array.isArray(item.grantCategories) ? item.grantCategories : [];
            if (cats.length === 0) return null;
            const list = grants && Array.isArray(grants.grants) ? grants.grants : [];
            return h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              ...cats.map((category) =>
                h(InlineGrant, {
                  key: `inline-grant-${category}`,
                  category,
                  locked: locked,
                  lockWhy: cardLockWhy,
                  grant: list.find((entry) => entry.category === category) || null,
                  onSaved: (payload) => {
                    if (payload && Array.isArray(payload.grants)) setGrants(payload);
                  },
                }),
              ),
            );
          })(),

          h(HumanReply, {
            item,
            busy: sending === item.id,
            locked: locked,
            lockWhy: cardLockWhy,
            onSend: (text) => runOp(item, '发送', () => sendWith(item, text)),
          }),
          h(PromptSend, {
            text: textFor(item),
            editing: isEditing(item),
            busy: sending === item.id,
            compact: false,
            lockWhy: lockReasonFor(item, '', liveRunningSession(props)),
            cardLocked: locked,
            cardLockLabel: busyLabel,
            cardLockWhy,
            sentAt: item.sent && item.sent.at ? item.sent.at : 0,
            onChange: (value) => changeDraft(item, value),
            onToggleEdit: () => toggleEdit(item),
            onReset: () => resetDraft(item),
            onSend: () => runOp(item, '发送', () => send(item)),
          }),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, color: 'var(--dsw-alias-label-secondary)' } },
            h(
              'span',
              null,
              (() => {
                const sid = sessionOf(item);
                if (!sid) return '无会话归属';
                const where = sid === props.sessionId ? '当前会话' : `会话 ${sid.slice(-6)}`;
                return item.childCount
                  ? `主焦点 · 发往${where}（最近提到它的子焦点）`
                  : `属于${where}`;
              })(),
            ),
            item.artifacts ? h('span', null, `· ${item.artifacts} 个产出`) : null,
            reviewBadge(item),
            item.needsRejudge
              ? h(
                  'button',
                  {
                    type: 'button',
                    disabled: Boolean(judgeBlock),
                    onClick: () => {
                      if (judgeBlock) {
                        say(judgeBlock);
                        return;
                      }
                      rejudge(item);
                    },
                    title: judgeBlock
                      ? judgeBlock
                      : '最近一条 AI 回答的正文提到了这条（关键词命中），结论可能因此需要重判',
                    style: {
                      ...BUTTON_STYLE,
                      padding: '1px 7px',
                      borderRadius: 999,
                      fontSize: 11,
                      border: '1px solid var(--dsw-alias-state-warn-primary)',
                      color: 'var(--dsw-alias-state-warn-primary)',
                      opacity: judgeBlock ? 0.5 : 1,
                      cursor: judgeBlock ? 'not-allowed' : 'pointer',
                    },
                  },
                  '回答命中 · 重新判断',
                )
              : null,
            item.source === 'gitee'
              ? h(
                  'span',
                  {
                    title: '这条来自 Gitee / 本地 git（盘查发现），不是对话里提出的',
                    style: {
                      padding: '1px 7px',
                      borderRadius: 999,
                      border: '1px solid var(--dsw-alias-border-l2)',
                      color: 'var(--dsw-alias-label-secondary)',
                      fontSize: 11,
                    },
                  },
                  'Gitee',
                )
              : null,
            // 人自己提出的问题：标一下出处，方便和机器派出来的活区分。
            item.origin === 'human'
              ? h(
                  'span',
                  {
                    title: '这是你在对话里提出的需求（原话收在账本里，随时可以改、可以自己接手）。',
                    style: {
                      padding: '1px 7px',
                      borderRadius: 999,
                      border: '1px solid var(--dsw-alias-brand-primary)',
                      color: 'var(--dsw-alias-brand-primary)',
                      fontSize: 11,
                    },
                  },
                  '🙋 你提的',
                )
              : null,
            // 超级焦点开关已上移到标题行（f-502）：活跃/锁住的卡也要能设，body 里不再重复放一个。
            item.review && item.review !== 'fresh'
              ? h(
                  'button',
                  {
                    type: 'button',
                    disabled: locked,
                    onClick: () => {
                      if (locked) {
                        say(cardLockWhy);
                        return;
                      }
                      audit(item);
                    },
                    title: locked ? cardLockWhy : '已核对过产物：重建基线、把过期计时清零',
                    style: {
                      padding: '3px 10px',
                      borderRadius: 6,
                      border: '1px solid var(--dsw-alias-border-l2)',
                      background: 'var(--dsw-alias-bg-base)',
                      color: 'var(--dsw-alias-label-primary)',
                      fontFamily: 'inherit',
                      fontSize: 12,
                      opacity: locked ? 0.45 : 1,
                      cursor: locked ? 'not-allowed' : 'pointer',
                    },
                  },
                  locked && busyLabel === '复核' ? '复核中…' : '已核对，复核',
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                onClick: () => open(item),
                title: '只是过去看一眼：发送不需要跳转',
                style: {
                  marginLeft: 'auto',
                  padding: '3px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l1)',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-secondary)',
                  fontFamily: 'inherit',
                  fontSize: 12,
                  cursor: 'pointer',
                },
              },
              '过去看',
            ),
            (() => {
              return h(
                'button',
                {
                  type: 'button',
                  disabled: Boolean(judgeBlock),
                  onClick: () => {
                    if (judgeBlock) {
                      say(judgeBlock);
                      return;
                    }
                    rejudge(item);
                  },
                  title: judgeBlock
                    ? judgeBlock
                    : '拿它的初衷/过程/结论，对当下的代码与文档重新判一次；可能判出「按原样推进」或「该收尾了」',
                  style: {
                    ...BUTTON_STYLE,
                    opacity: judgeBlock ? 0.55 : 1,
                    cursor: judgeBlock ? 'not-allowed' : 'pointer',
                  },
                },
                judgeState ? '判断中…' : sessionHolder ? '等对话跑完…' : '重新判断',
              );
            })(),
            h(
              'button',
              {
                type: 'button',
                disabled: locked,
                onClick: () => {
                  if (locked) {
                    say(cardLockWhy);
                    return;
                  }
                  finish(item);
                },
                title: locked ? cardLockWhy : '这条已经做完：写结论、记产物，然后从「未收尾」里移走（仍能在已收尾翻到）',
                style: {
                  padding: '3px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-base)',
                  color: 'var(--dsw-alias-label-primary)',
                  fontFamily: 'inherit',
                  fontSize: 12,
                  opacity: locked ? 0.45 : 1,
                  cursor: locked ? 'not-allowed' : 'pointer',
                },
              },
              locked && busyLabel === '收尾' ? '收尾中…' : '✓ 收尾',
            ),
            h(
              'button',
              {
                type: 'button',
                disabled: locked,
                onClick: () => {
                  if (locked) {
                    say(cardLockWhy);
                    return;
                  }
                  park(item);
                },
                title: locked
                  ? cardLockWhy
                  : '不着急做、但还没放弃：放进「待定」子看板，随时能恢复',
                style: {
                  padding: '3px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-base)',
                  color: 'var(--dsw-alias-label-secondary)',
                  fontFamily: 'inherit',
                  fontSize: 12,
                  opacity: locked ? 0.45 : 1,
                  cursor: locked ? 'not-allowed' : 'pointer',
                },
              },
              locked && busyLabel === '待定' ? '待定中…' : '⏸ 待定',
            ),
          ),
              )
            : null,
        );
      };

      /** 拓扑图：条目=节点，关系=边。手绘 SVG，不引第三方依赖。 */
      const topology = (graph) => {
        const nodes = graph && Array.isArray(graph.nodes) ? graph.nodes : [];
        const edges = graph && Array.isArray(graph.edges) ? graph.edges : [];
        if (nodes.length === 0 || edges.length === 0) return null;

        const W = 152;
        const H = 44;
        const GX = 26;
        const GY = 30;
        const COLS = Math.max(2, Math.min(3, Math.ceil(Math.sqrt(nodes.length))));
        const rows = Math.ceil(nodes.length / COLS);
        const width = COLS * W + (COLS - 1) * GX;
        const height = rows * H + (rows - 1) * GY;

        const spot = new Map();
        nodes.forEach((node, index) => {
          spot.set(node.id, {
            x: (index % COLS) * (W + GX),
            y: Math.floor(index / COLS) * (H + GY),
          });
        });

        const lines = edges.map((edge, index) => {
          const from = spot.get(edge.from);
          const to = spot.get(edge.to);
          if (!from || !to) return null;
          const x1 = from.x + W / 2;
          const y1 = from.y + H;
          const x2 = to.x + W / 2;
          const y2 = to.y;
          const mid = (y1 + y2) / 2;
          return h('path', {
            key: `edge-${index}`,
            d: `M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`,
            fill: 'none',
            stroke: 'var(--dsw-alias-border-l2)',
            strokeWidth: 1.2,
            strokeDasharray: edge.kind === 'relates' ? '4 3' : undefined,
            markerEnd: 'url(#focus-board-arrow)',
          });
        });

        const boxes = nodes.map((node) => {
          const at = spot.get(node.id);
          if (!at) return null;
          return h(
            'g',
            {
              key: node.id,
              transform: `translate(${at.x}, ${at.y})`,
              style: { cursor: 'pointer' },
              onClick: () => {
                const target = document.getElementById(`focus-card-${node.id}`);
                if (target && typeof target.scrollIntoView === 'function') {
                  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
              },
            },
            h('rect', {
              width: W,
              height: H,
              rx: 9,
              fill: 'var(--dsw-alias-bg-layer-1)',
              stroke: (STATUS_META[node.status] || STATUS_META.open).color,
              strokeWidth: 1.4,
            }),
            h(
              'text',
              { x: 10, y: 18, fill: 'var(--dsw-alias-label-primary)', fontSize: 11, fontFamily: 'inherit' },
              `${node.id}${node.progress && node.progress.total ? ` ${node.progress.done}/${node.progress.total}` : ''}`,
            ),
            h(
              'text',
              { x: 10, y: 33, fill: 'var(--dsw-alias-label-secondary)', fontSize: 11, fontFamily: 'inherit' },
              node.title.length > 14 ? `${node.title.slice(0, 14)}…` : node.title,
            ),
          );
        });

        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h(
            'div',
            { style: { color: 'var(--dsw-alias-label-secondary)' } },
            `关系 ${nodes.length} 节点 / ${edges.length} 条边（实线=阻塞或从属，虚线=相关；点节点跳到该条）`,
          ),
          h(
            'div',
            { style: { overflowX: 'auto', paddingBottom: 4 } },
            h(
              'svg',
              {
                width: Math.max(width, 320),
                height: Math.max(height, 60),
                viewBox: `0 0 ${Math.max(width, 320)} ${Math.max(height, 60)}`,
                // 左列变窄时按比例缩，别把图裁掉
                style: { maxWidth: '100%', height: 'auto' },
              },
              h(
                'defs',
                null,
                h(
                  'marker',
                  {
                    id: 'focus-board-arrow',
                    viewBox: '0 0 8 8',
                    refX: 7,
                    refY: 4,
                    markerWidth: 6,
                    markerHeight: 6,
                    orient: 'auto',
                  },
                  h('path', { d: 'M 0 0 L 8 4 L 0 8 z', fill: 'var(--dsw-alias-border-l2)' }),
                ),
              ),
              ...lines,
              ...boxes,
            ),
          ),
        );
      };

      return h(
        'div',
        {
          className: 'dsh-focus-board-panel',
          id: 'dsh-focus-panel',
          ref: rootRef,
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
            boxSizing: 'border-box',
            height: bodyHeight ? `${bodyHeight}px` : '100%',
            padding: '10px 14px',
            // 外层不滚：滚动交给左右两列各自处理，互不影响
            overflow: 'hidden',
            fontFamily: 'inherit',
            fontSize: 13,
            color: 'var(--dsw-alias-label-primary)',
            background: 'var(--dsw-alias-bg-base)',
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'baseline', gap: 10 } },
          h('span', { style: { fontSize: 16, fontWeight: 600 } }, '焦点台'),
          h(
            'span',
            { style: { color: 'var(--dsw-alias-label-secondary)' } },
            `${counts.open || items.length} 项未收尾 · 进行中 ${counts.doing || 0} · 受阻 ${counts.blocked || 0} · 待决策 ${pending} · 待复核 ${due} · 本会话 ${mine}`,
          ),
          (() => {
            // 超级焦点状态（f-376）：不另开区域，只在标题行放一枚状态徽标，回答「现在是谁、怎么来的」。
            const sf = board && board.superFocus;
            if (!sf || !sf.id) return null;
            const title = sf.item ? sf.item.title : sf.id;
            return h(
              'span',
              {
                title: `${sf.id} ${title}\n${sf.by === 'human' ? '人工指定：机器不会换，直到它收尾/搁置' : '机器自选：出现更急的会自动换'}`,
                style: {
                  padding: '1px 8px',
                  borderRadius: 999,
                  border: '1px solid #f59e0b',
                  color: '#b45309',
                  background: 'rgba(245,158,11,.12)',
                  fontWeight: 700,
                  whiteSpace: 'nowrap',
                },
              },
              `★ 超级焦点 ${sf.id} · ${sf.by === 'human' ? '人工指定' : '机器自选'}`,
            );
          })(),
          h(
            'button',
            {
              type: 'button',
              onClick: refresh,
              style: {
                marginLeft: 'auto',
                padding: '3px 10px',
                borderRadius: 6,
                border: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-1)',
                color: 'var(--dsw-alias-label-primary)',
                fontFamily: 'inherit',
                fontSize: 12,
                cursor: 'pointer',
              },
            },
            '刷新',
          ),
        ),
        // 子面板切换：焦点 / 授权 / 习惯 / 大纲，同一个「焦点台」页里。
        h(
          'div',
          { style: { display: 'flex', gap: 6, borderBottom: '1px solid var(--dsw-alias-border-l1)', paddingBottom: 8 } },
          ...[
            ['items', `焦点 ${latest.length}`],
            ['lessons', `经验 ${(board && Array.isArray(board.lessons) ? board.lessons.filter((lesson) => lesson.status === 'active').length : 0)}`],
            ['pending', `待定 ${(board && Array.isArray(board.pending) ? board.pending.length : 0)}`],
            ['grants', '授权'],
            ['outline', '大纲'],
            ['habits', '习惯'],
            ['gitee', 'Gitee'],
            ['deploy', '部署'],
            ['secrets', '凭据'],
          ].map(([key, label]) => {
            const active = view === key;
            return h(
              'button',
              {
                key,
                type: 'button',
                onClick: () => setView(key),
                style: {
                  padding: '4px 14px',
                  borderRadius: 8,
                  border: `1px solid ${active ? 'var(--dsw-alias-brand-primary)' : 'transparent'}`,
                  background: active ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
                  color: active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
                  fontFamily: 'inherit',
                  fontSize: 13,
                  fontWeight: active ? 600 : 400,
                  cursor: 'pointer',
                },
              },
              label,
            );
          }),
        ),
        view === 'grants' || view === 'lessons' || view === 'pending' || view === 'deploy' || view === 'habits' || view === 'outline' || view === 'gitee' || view === 'secrets'
          ? h(
              'div',
              {
                className: 'fb-scroll',
                style: {
                  flex: '1 1 auto',
                  minHeight: 0,
                  boxSizing: 'border-box',
                  overflowY: 'auto',
                  padding: '12px',
                  border: '1px solid var(--dsw-alias-border-l1)',
                  borderRadius: 10,
                  background: 'var(--dsw-alias-bg-layer-1)',
                },
              },
              view === 'lessons'
                  ? h(LessonsPanel, { board: board, say: say, refresh: refresh })
                : view === 'pending'
                  ? h(PendingPanel, { board: board })
                : view === 'deploy'
                  ? h(DeployPanel)
                : view === 'grants'
                ? h(GrantsPanel, { services: props.services })
                : view === 'secrets'
                  ? h(SecretPanel)
                  : view === 'habits'
                    ? h(HabitsPanel)
                    : view === 'gitee'
                      ? h(GiteePanel, { sessionId: props.sessionId })
                      : h(OutlinePanel),
            )
          : h(
              'div',
              {
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                  flex: '1 1 0',
                  minHeight: 0,
                },
              },
        notice !== ''
          ? h('div', { style: { color: 'var(--dsw-alias-brand-primary)' } }, notice)
          : null,
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
          ...kinds.map((kind) => {
            const active = filterKind === kind;
            const label = { all: '全部', clarify: '待澄清', choice: '选择题', task: '执行', blocked: '受阻', waiting: '等待' }[kind];
            return h(
              'button',
              {
                key: kind,
                type: 'button',
                onClick: () => setFilterKind(kind),
                style: {
                  padding: '3px 10px',
                  borderRadius: 999,
                  border: `1px solid ${active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'}`,
                  background: active ? 'var(--dsw-alias-bg-layer-2)' : 'var(--dsw-alias-bg-layer-1)',
                  color: active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
                  fontFamily: 'inherit',
                  fontSize: 12,
                  cursor: 'pointer',
                },
              },
              `${label} ${kindCount(kind)}`,
            );
          }),
        ),
        h(
          'div',
          { style: { color: 'var(--dsw-alias-label-secondary)', lineHeight: '20px' } },
          '提示词先摆在按钮旁边，可以直接改。点「▶ 发到这条会话」＝发出去并自动接着推进：发 → 等它跑完 → 按账本重算 → 再发，不设轮数上限，直到它卡在你身上（要拍板 / 缺授权 / 要回填）、账本没有下一步、或你点停止。这条现在只能单发时（比如等你回报），按钮就只发一次。',
        ),
        h(
          'div',
          { style: { color: 'var(--dsw-alias-label-secondary)' } },
          board && board.outline
            ? `大纲：${board.outline.path} · ${board.outline.chars} 字（选项与自动决策都以它为依据）`
            : '大纲：未找到（建议建 docs/项目大纲.md：目标 / 原则 / 禁区 / 当前阶段 / 成功标准）',
        ),
        // f-785：拓扑图不再独占左列 —— 它成为「因果链」子板块的内容（见 listMode === 'chain'）。
              // 焦点列表（单列：概览 + 列表 + 因果链）
              h(
                'div',
                {
                  className: 'fb-scroll',
                  style: {
                    flex: '1 1 auto',
                    minWidth: 0,
                    minHeight: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    boxSizing: 'border-box',
                    overflowY: 'auto',
                    overflowX: 'hidden',
                    padding: '12px',
                    border: '1px solid var(--dsw-alias-border-l1)',
                    borderRadius: 10,
                    background: 'var(--dsw-alias-bg-layer-1)',
                  },
                },
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                  ...['open', 'closed', 'chain'].map((key) => {
                    const active = listMode === key;
                    const label =
                      key === 'open'
                        ? `执行中 ${latest.length}`
                        : key === 'closed'
                          ? `已收尾 ${(board && board.counts && board.counts.closed) || 0}`
                          : `因果链 ${chainGroups.length}`;
                    return h(
                      'button',
                      {
                        key,
                        type: 'button',
                        onClick: () => setListMode(key),
                        style: {
                          padding: '2px 10px',
                          borderRadius: 999,
                          border: `1px solid ${active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'}`,
                          background: active ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
                          color: active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
                          fontFamily: 'inherit',
                          fontSize: 12,
                          cursor: 'pointer',
                        },
                      },
                      label,
                    );
                  }),
                  h(
                    'span',
                    { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } },
                    listMode === 'open'
                      ? '点一行展开；同一时间只展开一条'
                      : listMode === 'closed'
                        ? '收尾不等于删除：这里能翻到结论、时间与产物数'
                        : '只列「链上还有没收尾的」整条链；人发起的链全收尾了也一直留着，只有你能隐藏',
                  ),
                ),
        listMode === 'chain'
          ? (() => {
              if (!chainGroups.length) {
                return h(
                  'div',
                  { style: { padding: '24px', border: '1px dashed var(--dsw-alias-border-l1)', borderRadius: 10, color: 'var(--dsw-alias-label-secondary)' } },
                  '没有「还牵着未收尾」的因果链 —— 眼下的活都是各自独立的。',
                );
              }
              return h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                ...chainGroups.map((group, index) => {
                  const rows = group.rows;
                  return h(
                    'div',
                    {
                      key: `chain-${index}`,
                      style: {
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        padding: '10px 12px',
                        border: group.human
                          ? '1px solid var(--dsw-alias-brand-primary)'
                          : '1px solid var(--dsw-alias-border-l1)',
                        borderRadius: 10,
                        background: 'var(--dsw-alias-bg-base)',
                      },
                    },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                      group.human ? h('span', { style: { color: 'var(--dsw-alias-brand-primary)', fontWeight: 600 } }, '🙋 人发起') : null,
                      h(
                        'span',
                        {},
                        `链 ${index + 1} · ${rows.length} 条 · 未收尾 ${rows.filter((r) => !['done', 'dropped'].includes(String(r.status))).length}`,
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          title: '只有你能隐藏（机器不会隐藏人发起的链）。隐藏后可在「已收尾」下面用恢复按钮找回。',
                          onClick: async () => {
                            try {
                              await fetch(`${API}chain-hide`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ root: group.root, hide: true }),
                              });
                              refresh();
                            } catch {
                              /* 隐藏失败不改本地状态，下一拍重拉 */
                            }
                          },
                          style: { ...BUTTON_STYLE, marginLeft: 'auto', fontSize: 11 },
                        },
                        '隐藏这条链',
                      ),
                    ),
                    ...rows.map((row) => {
                      const closedRow = ['done', 'dropped'].includes(String(row.status));
                      return h(
                        'div',
                        {
                          key: row.id,
                          style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, opacity: closedRow ? 0.62 : 1 },
                        },
                        h('span', { style: { color: closedRow ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-brand-primary)' } }, closedRow ? '✓' : '●'),
                        h('span', { style: { color: 'var(--dsw-alias-label-secondary)', flex: '0 0 auto' } }, row.id),
                        h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.title),
                        row.hasArtifact
                          ? h('span', { title: '有交付物', style: { flex: '0 0 auto', color: 'var(--dsw-alias-label-secondary)' } }, '📄')
                          : null,
                        chainStepText(row)
                          ? h(
                              'span',
                              {
                                title: chainStepText(row),
                                style: {
                                  flex: '0 1 auto',
                                  maxWidth: '42%',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                  color: 'var(--dsw-alias-label-secondary)',
                                },
                              },
                              chainStepText(row),
                            )
                          : null,
                        h('span', { style: { flex: '0 0 auto', color: 'var(--dsw-alias-label-secondary)' } }, closedRow ? '收尾' : row.status),
                      );
                    }),
                  );
                }),
              );
            })()
          : listMode === 'closed'
          ? (() => {
              const closed = (board && Array.isArray(board.closed) ? board.closed : []).filter(
                (entry) => closedId === '' || entry.id === closedId,
              );
              if (closed.length === 0) {
                return h(
                  'div',
                  {
                    style: {
                      padding: '24px',
                      border: '1px dashed var(--dsw-alias-border-l1)',
                      borderRadius: 10,
                      color: 'var(--dsw-alias-label-secondary)',
                    },
                  },
                  '还没有收尾过的条目。',
                );
              }
              return h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                ...closed.map((entry) => {
                  const open = closedId === entry.id;
                  return h(
                    'div',
                    {
                      key: entry.id,
                      id: `focus-closed-${entry.id}`,
                      style: {
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        padding: '10px 12px',
                        border: '1px solid var(--dsw-alias-border-l1)',
                        borderRadius: 10,
                        background: 'var(--dsw-alias-bg-base)',
                        opacity: 0.9,
                      },
                    },
                    h(
                      'div',
                      {
                        role: 'button',
                        tabIndex: 0,
                        onClick: () => setClosedId(open ? '' : entry.id),
                        style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' },
                      },
                      h(
                        'span',
                        { style: { color: entry.status === 'dropped' ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-state-success-primary)' } },
                        entry.status === 'dropped' ? '✗' : '✓',
                      ),
                      h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, entry.id),
                      h(
                        'span',
                        { style: { fontWeight: 600, flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis' } },
                        entry.title,
                      ),
                      h(
                        'span',
                        { style: { color: 'var(--dsw-alias-label-secondary)', flex: '0 0 auto' } },
                        `${entry.status === 'dropped' ? '搁置' : '收尾'}于 ${agoText(entry.updatedAt)}`,
                      ),
                      h('span', { style: { flex: '0 0 auto' } }, open ? '▾' : '▸'),
                    ),
                    open
                      ? h(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                          h(
                            'div',
                            { style: { color: 'var(--dsw-alias-label-primary)', lineHeight: '18px' } },
                            entry.conclusion || '（没有写结论）',
                          ),
                          h(
                            'div',
                            { style: { display: 'flex', alignItems: 'center', gap: 8, color: 'var(--dsw-alias-label-secondary)' } },
                            h('span', null, entry.artifacts ? `${entry.artifacts} 个产出` : '无产出登记'),
                            h('span', null, `· ${entry.kind === 'clarify' ? '待澄清' : '执行'}`),
                            (() => {
                              // f-748：判断「能不能跳」要用干活处的会话，不是提问处的。
                              const noSession = !workSessionOf(entry);
                              const hint = sessionHintOf(entry);
                              const button = h(
                                'button',
                                {
                                  type: 'button',
                                  disabled: noSession,
                                  onClick: () => openAtTurn(entry),
                                  title: noSession
                                    ? '这条没有记录会话（比如是从 git 盘查生成的），跳不过去'
                                    : hint || '回到它所在的那段对话，并滚动/高亮它自己那一轮',
                                  style: {
                                    ...BUTTON_STYLE,
                                    marginLeft: 'auto',
                                    opacity: noSession ? 0.45 : 1,
                                    cursor: noSession ? 'not-allowed' : 'pointer',
                                  },
                                },
                                '去对话',
                              );
                              // f-748：干活处与提问处不是一个会话时给第二个入口 ——
                              // 结论在「去对话」那边，需求原文在「提问处」那边，别让人自己猜。
                              const askSid = askSessionOf(entry);
                              if (!askSid) return button;
                              return h('span', { style: { display: 'inline-flex', gap: 4, marginLeft: 'auto' } }, [
                                button,
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    onClick: () => openAtTurn({ ...entry, sessionId: askSid, sendSessionId: askSid, status: 'open' }),
                                    title: '跳到提出这条需求的那段对话（结论不在那边，在「去对话」里）',
                                    style: { ...BUTTON_STYLE, opacity: 0.85 },
                                  },
                                  '提问处',
                                ),
                              ]);
                            })(),
                            (() => {
                              const closedOp = cardOpOf(entry.id);
                              const closedJudge = judgingOf(entry.id) || Boolean(busyOf(sessionOf(entry)));
                              const closedBlock = closedOp
                                ? `「${closedOp.label}」正在执行，等它返回`
                                : closedJudge
                                  ? '已经发出去了，正在后台判断；这条会话跑完之前按钮不会解锁'
                                  : '';
                              return h(
                                'button',
                                {
                                  type: 'button',
                                  disabled: Boolean(closedBlock),
                                  onClick: () => {
                                    if (closedBlock) {
                                      say(closedBlock);
                                      return;
                                    }
                                    rejudge(entry);
                                  },
                                  title: closedBlock
                                    ? closedBlock
                                    : '拿着它的初衷/过程/结论，对当下的代码与文档重新判断；可能判出没有新焦点',
                                  style: {
                                    ...BUTTON_STYLE,
                                    marginLeft: 'auto',
                                    opacity: closedBlock ? 0.45 : 1,
                                    cursor: closedBlock ? 'not-allowed' : 'pointer',
                                  },
                                },
                                closedJudge ? '判断中…' : '重新判断',
                              );
                            })(),
                          ),
                        )
                      : null,
                  );
                }),
              );
            })()
          : items.length === 0
          ? h(
              'div',
              {
                style: {
                  padding: '24px',
                  border: '1px dashed var(--dsw-alias-border-l1)',
                  borderRadius: 10,
                  color: 'var(--dsw-alias-label-secondary)',
                },
              },
              '账本里没有未收尾的条目。',
            )
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              ...items.map((item) => {
                const depth = depthOf(item.id);
                const kids = visible.filter((row) => row.parentId === item.id).length;
                const humans = humansUnder(item.id);
                return h(
                  'div',
                  {
                    key: item.id,
                    style: depth
                      ? {
                          marginLeft: 18 * depth,
                          paddingLeft: 10,
                          borderLeft: '2px solid var(--dsw-alias-border-l1)',
                        }
                      : null,
                  },
                  kids
                    ? h(
                        'div',
                        {
                          style: {
                            display: 'flex',
                            gap: 8,
                            alignItems: 'baseline',
                            fontSize: 11,
                            color: 'var(--dsw-alias-label-secondary)',
                            paddingBottom: 2,
                          },
                        },
                        h('span', { style: { fontWeight: 600, color: 'var(--dsw-alias-brand-primary)' } }, '主焦点'),
                        h('span', null, `含 ${kids} 条子焦点`),
                        humans
                          ? h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)' } }, `其中 ${humans} 条等你`)
                          : null,
                      )
                    : null,
                  h(CardBoundary, { key: item.id, id: item.id }, card(item)),
                );
              }),
            ),

              ),
            ),
      );
    }

    diag({ event: 'module-loaded' });

    return {
      // name 与 load({id}) 一致：能正常加载的插件（dsh-context 等）都带这个字段。
      // 缺它时加载器可能认不出「这条客户端半边属于哪个包」，于是既不注册、也不报错。
      name: 'dsh-focus-board',
      // 只硬依赖 slots：uiWorkspace / sessions 由下面 services 的 getter 容错读取。
      // Cordis 少一个注入服务就整个 apply 不执行 —— 表现就是面板凭空消失、零报错。
      inject: ['slots', 'uiWorkspace', 'sessions'],
      apply(ctx) {
        const services = {
          get uiWorkspace() {
            try {
              return ctx.uiWorkspace;
            } catch {
              return undefined;
            }
          },
          get sessions() {
            try {
              return ctx.sessions;
            } catch {
              return undefined;
            }
          },
        };

        const seen = new Set();

        const safeRender = (seat, props, Component) => {
          if (!seen.has(seat)) {
            seen.add(seat);
            diag({ event: 'first-render', seat });
          }
          try {
            return h(Component, { ...props, services });
          } catch (error) {
            diag({ event: 'render-error', seat, message: String((error && error.message) || error) });
            return null;
          }
        };

        // 全局入口：焦点台是跨会话 / 跨工作台的，按望月要求挪到「上下文洞察」「自动化任务」
        // 那一排（sidebar.panellist），并在 main 里占据自己的整块面板，而不是挂在某个对话的页签里。
        /** 单个座位挂不上不能让整条 apply 抛错 —— 一抛就是「entry 没激活 → 启动顶崩」。 */
        const mount = (slot, factory) => {
          try {
            ctx.slots.inject(slot, factory);
          } catch (error) {
            diag({ event: 'slot-inject-error', slot, message: String((error && error.message) || error) });
          }
        };

        mount('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: 'dsh-focus-board', order: 30, label: '焦点台' },
            (props) => h(FocusIcon, props),
          ),
        );

        mount('main', () =>
          ctx.slots.register({ name: 'main', key: 'dsh-focus-board' }, (props) => safeRender('main', props, FocusPanel)),
        );

        // The quick strip above the composer.
        // 焦点台公告：整框架最上方的状态带，回答「后台正在干啥」。
        mount('shell.overlay', () =>
          ctx.slots.register(
            { name: 'shell.overlay', id: 'dsh-focus-board-announce', order: 5 },
            () => safeRender('announce', {}, FocusAnnouncement),
          ),
        );
        mount('conversation.input.dock', () =>
          ctx.slots.register(
            { name: 'conversation.input.dock', id: 'dsh-focus-board-strip', order: 20 },
            (props) => safeRender('dock', props, FocusStrip),
          ),
        );
      },
    };
  },
  });
}
