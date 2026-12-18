/**
 * webui/client.ts — 「B站伴侣」的两个面板：**视频与对话**（记录）+ **配置**。
 *
 * ## 设计取舍
 *
 * 1. **记录页按作品聚合，不按消息排**。同一支视频下的"别人回复我 / 我发的评论 /
 *    闲逛读过"收在一张卡里 —— 消息列表看不出"这一楼到底在聊什么"。
 * 2. **配置页从 schema 生成**。`config-group.ts` 是唯一来源：加一个配置项不用动前端，
 *    标题、说明、上下限、枚举全跟着走。保存走宿主配置面（`ctx.setConfig`，
 *    校验与热更新由框架做），失败再回落到本 World 的 `save`。
 * 3. **登录区常驻**。以前只有"未登录"才渲染，cookie 一存在二维码入口就消失了。
 *    现在三种状态都摆出来：未登录 / 有凭据未核验 / 已核验。
 *
 * ## 依赖
 *
 * 样式在 `dist/webui.css`（`package.json` 的 `cortico.webUiStyle`），
 * 所以这里**不注入 `<style>`**，结构直接用 `bw-*` 类名。
 */

import type { WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';

import { BILI_WATCH_CONFIG_GROUP } from '../config-group.ts';
import { ROAMING_PRESETS } from '../config.ts';
import type { DigestSnapshot, TimelineEvent, TimelineSnapshot, TimelineThread, VideoCard } from './data.ts';
import { detectPreset, PRESET_LABEL } from './preset.ts';

const PREFIX = 'worlds.bili-watch.';

type Prop = (typeof BILI_WATCH_CONFIG_GROUP)['schema']['properties'][string];
type Values = Record<string, unknown>;

/* ------------------------------------------------------------------ 小工具 */

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string | null,
  cls?: string,
): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  if (text !== undefined && text !== null) n.textContent = text;
  if (cls) n.className = cls;
  return n;
};

const short = (v: string, max = 240) => (v.length > max ? `${v.slice(0, max)}…` : v);

function when(value: string | number | undefined): string {
  if (value === undefined) return '';
  // 数据面已统一成**毫秒数字**（或 ISO 字符串）——这里只管建 Date，**不要**再乘 1000。
  const t = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(t)) return String(value ?? '');
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? `${p(d.getHours())}:${p(d.getMinutes())}`
    : `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const statusLabel = (s?: string): string =>
  s === 'queued'
    ? '待批准'
    : s === 'sent'
      ? '已受理'
      : s === 'unknown'
        ? '待核实'
        : s === 'sending'
          ? '提交中'
          : '未发出';

const visLabel = (v?: string): string =>
  v === 'public' ? '访客可见' : v === 'self-only' ? '仅自己可见' : '待核验';

function tag(text: string, kind?: string): HTMLElement {
  const t = el('span', text, 'bw-tag');
  if (kind) t.dataset.k = kind;
  return t;
}

/**
 * 保存配置。
 *
 * 走本 World 的 `save`：服务端用**同一份 schema** 校验（`coerceGroupValues`），
 * 再 `ctx.persist` 写回活配置 —— 不需要另开一套字段白名单。
 */
async function saveConfig(ctx: WebUiPanelContext, values: Values): Promise<string> {
  const r = await ctx.invoke<{ message?: string }>('save', [values]);
  return r?.message ?? '已保存，即时生效';
}

/* ------------------------------------------------------------------ 登录区 */

interface LoginBox {
  node: HTMLElement;
  hasCookie(): boolean;
  lastVerified: boolean;
  check(quiet?: boolean): Promise<void>;
  update(state: TimelineSnapshot['state']): void;
}

function buildLogin(ctx: WebUiPanelContext, onChanged: () => void): LoginBox {
  const node = el('div', null, 'bw-login');
  const head = el('div', null, 'bw-login-head');
  const stateText = el('span', '', 'bw-muted');
  head.append(el('strong', '登录'), stateText);

  const qrBox = el('div', null, 'bw-qr');
  const row = el('div', null, 'bw-login-row');
  const msg = el('div', null, 'bw-login-msg');
  const renewText = el('div', null, 'bw-login-renew');
  const rateText = el('div', null, 'bw-login-rate');
  rateText.hidden = true;

  const btnCheck = el('button', '检查登录');
  const btnQr = el('button', '获取二维码');
  const btnRenew = el('button', '立即续期');
  const btnLogout = el('button', '退出登录');
  btnRenew.hidden = true;
  row.append(btnCheck, btnQr, btnRenew, btnLogout);
  node.append(head, rateText, renewText, qrBox, row, msg);

  let cookie = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  const say = (text: string, bad = false) => {
    msg.textContent = text;
    msg.dataset.tone = bad ? 'bad' : 'ok';
  };
  const stop = () => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  };
  ctx.signal.addEventListener('abort', stop);

  const box: LoginBox = {
    node,
    hasCookie: () => cookie,
    lastVerified: false,
    update(state) {
      cookie = Boolean(state.login);
      box.lastVerified = Boolean(state.verified);
      node.dataset.state = !cookie ? 'none' : state.verified ? 'ok' : 'unverified';
      stateText.textContent = !cookie
        ? '未登录 —— 只能看低清晰度，多半也没有字幕'
        : state.verified
          ? `已核验：${state.account ?? '（账号未知）'}`
          : '有凭据，但还没核验过账号（可能已过期）';
      btnLogout.hidden = !cookie;
      if (!cookie) qrBox.textContent = '';

      const renew = state.autoRenew;
      btnRenew.hidden = !cookie || !renew?.hasToken;
      renewText.textContent = !cookie || !renew
        ? ''
        : renew.needsRescan
          ? `自动续期：救不回来了，需要重新扫码。${renew.lastResult ?? ''}`
          : renew.hasToken
            ? `自动续期：已开启${renew.lastRefreshAt ? ` · 上次续期 ${new Date(renew.lastRefreshAt).toLocaleString()}` : ''}`
            : '自动续期：未开启（这份登录没有续期凭据，重新扫码一次即可开启）';
      renewText.dataset.tone = renew?.needsRescan ? 'bad' : renew?.hasToken ? 'ok' : 'warn';

      const rate = state.rateLimit;
      rateText.hidden = !rate?.cooling;
      rateText.textContent = rate?.cooling
        ? `B站风控冷却中（${rate.lastSignal ?? '风控'}）：所有 B 站接口暂停，约 ${Math.max(1, Math.ceil(rate.remainingSec / 60))} 分钟后自动恢复。`
        : '';
      node.title = state.cookieSecret ? `凭据变量：${state.cookieSecret}` : '';
    },
    async check(quiet = false) {
      if (!quiet) say('正在核对账号…');
      try {
        const r = await ctx.invoke<{ ok?: boolean; account?: string; error?: string }>('check-login');
        if (r?.ok) {
          say(`已登录：${r.account ?? ''}`);
          box.lastVerified = true;
          onChanged();
        } else {
          say(r?.error ?? '核验失败', true);
        }
      } catch (error) {
        say((error as Error).message, true);
      }
    },
  };

  btnCheck.addEventListener('click', () => {
    btnCheck.disabled = true;
    void box.check().finally(() => {
      btnCheck.disabled = false;
    });
  });

  btnQr.addEventListener('click', () => {
    btnQr.disabled = true;
    say('正在生成二维码…');
    void ctx
      .invoke<{ image?: string; key?: string; url?: string; error?: string }>('qr-start')
      .then((r) => {
        if (!r || r.error) {
          say(`生成失败：${r?.error ?? '未知错误'}`, true);
          return;
        }
        qrBox.textContent = '';
        if (r.image) {
          const img = el('img') as HTMLImageElement;
          img.src = r.image;
          img.alt = 'B站登录二维码';
          img.width = 220;
          qrBox.append(img);
        } else {
          qrBox.append(el('p', '二维码组件不可用。', 'bw-muted'));
          if (r.url) {
            const a = el('a', '改用手机打开这个登录链接');
            (a as HTMLAnchorElement).href = r.url;
            (a as HTMLAnchorElement).target = '_blank';
            (a as HTMLAnchorElement).rel = 'noopener noreferrer';
            qrBox.append(a);
          }
        }
        say('用手机 B站 App 扫码');
        stop();
        pollTimer = setInterval(() => {
          void ctx
            .invoke<{ status?: string; message?: string; account?: string }>('qr-poll', [r.key])
            .then((p) => {
              if (!p) return;
              if (p.status === 'success') {
                stop();
                qrBox.textContent = '';
                say(`登录成功${p.account ? `：${p.account}` : ''}`);
                onChanged();
              } else if (p.status === 'scanned') {
                say('已扫码，请在手机上确认');
              } else if (p.status === 'expired') {
                stop();
                say('二维码过期了，重新获取', true);
              } else if (p.status === 'error') {
                stop();
                say(p.message ?? '登录失败', true);
              }
            });
        }, 2000);
      })
      .finally(() => {
        btnQr.disabled = false;
      });
  });

  btnRenew.addEventListener('click', () => {
    btnRenew.disabled = true;
    say('正在续期…');
    void ctx
      .invoke<{ lastResult?: string | null; needsRescan?: boolean }>('renew-login')
      .then((r) => {
        say(r?.lastResult ?? '已检查', Boolean(r?.needsRescan));
        onChanged();
      })
      .catch((e) => say((e as Error).message, true))
      .finally(() => {
        btnRenew.disabled = false;
      });
  });

  btnLogout.addEventListener('click', () => {
    void ctx
      .invoke<{ ok?: boolean; note?: string; error?: string }>('logout')
      .then((r) => {
        say(r?.ok ? (r.note ?? '已退出') : (r.error ?? '退出失败'), !r?.ok);
        onChanged();
      });
  });

  return box;
}

/* ------------------------------------------------------------------ 主人账号登录 */

interface OwnerState {
  enabled?: boolean;
  loggedIn?: boolean;
  account?: { id: string; name: string } | null;
  mismatch?: boolean;
  secret?: string;
  autoRenew?: { hasToken?: boolean; needsRescan?: boolean };
}

/**
 * 「读主人的观看历史」用的第二份登录。和上面鱼自己的登录卡分开：
 * 这份只读历史，扫的是**主人自己的号**。
 */
function buildOwnerLogin(ctx: WebUiPanelContext): { node: HTMLElement; refresh(): void } {
  const node = el('div', null, 'bw-login bw-owner-login');
  const head = el('div', null, 'bw-login-head');
  const stateText = el('span', '', 'bw-muted');
  head.append(el('strong', '主人账号（只读观看历史）'), stateText);
  const qrBox = el('div', null, 'bw-qr');
  const row = el('div', null, 'bw-login-row');
  const msg = el('div', null, 'bw-login-msg');
  const btnQr = el('button', '用我的号扫码');
  const btnLogout = el('button', '退出主人账号');
  row.append(btnQr, btnLogout);
  node.append(
    head,
    el(
      'p',
      '这里扫的是你自己的 B站号，不是鱼的号。这份登录只用来读你的观看历史，不发评论、不点赞、不发私信。',
      'bw-section-note',
    ),
    qrBox,
    row,
    msg,
  );

  let pollTimer: ReturnType<typeof setInterval> | null = null;
  const stop = () => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  };
  ctx.signal.addEventListener('abort', stop);
  const say = (text: string, bad = false) => {
    msg.textContent = text;
    msg.dataset.tone = bad ? 'bad' : 'ok';
  };

  const refresh = () => {
    void ctx
      .invoke<OwnerState>('owner-state')
      .then((s) => {
        const logged = Boolean(s?.loggedIn);
        node.dataset.state = !logged ? 'none' : s?.mismatch ? 'unverified' : s?.account ? 'ok' : 'unverified';
        stateText.textContent = !s?.enabled
          ? '「读主人的观看历史」没开，扫了也不会读'
          : !logged
            ? '还没扫码'
            : s.mismatch
              ? `扫的是「${s.account?.name ?? '?'}」，和要 @ 的主人 UID 不一致，请换主人的号扫`
              : s.account
                ? `已登录：${s.account.name}${s.autoRenew?.hasToken ? ' · 自动续期已开启' : ''}`
                : '有登录，但核验没通过（可能已过期，重新扫码）';
        btnLogout.hidden = !logged;
        node.title = s?.secret ? `凭据变量：${s.secret}` : '';
      })
      .catch((e) => say((e as Error).message, true));
  };

  btnQr.addEventListener('click', () => {
    btnQr.disabled = true;
    say('正在生成二维码…');
    void ctx
      .invoke<{ image?: string; key?: string; url?: string; error?: string }>('owner-qr-start')
      .then((r) => {
        if (!r || r.error) {
          say(`生成失败：${r?.error ?? '未知错误'}`, true);
          return;
        }
        qrBox.textContent = '';
        if (r.image) {
          const img = el('img') as HTMLImageElement;
          img.src = r.image;
          img.alt = '主人账号登录二维码';
          img.width = 220;
          qrBox.append(img);
        } else if (r.url) {
          const a = el('a', '改用手机打开这个登录链接') as HTMLAnchorElement;
          a.href = r.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          qrBox.append(a);
        }
        say('用你自己的 B站 App 扫码');
        stop();
        pollTimer = setInterval(() => {
          void ctx
            .invoke<{ status?: string; message?: string; account?: string }>('owner-qr-poll', [r.key])
            .then((p) => {
              if (!p) return;
              if (p.status === 'success') {
                stop();
                qrBox.textContent = '';
                say(`登录成功${p.account ? `：${p.account}` : ''}`);
                refresh();
              } else if (p.status === 'scanned') {
                say('已扫码，请在手机上确认');
              } else if (p.status === 'expired') {
                stop();
                say('二维码过期了，重新获取', true);
              } else if (p.status === 'error') {
                stop();
                qrBox.textContent = '';
                say(p.message ?? '登录失败', true);
                refresh();
              }
            });
        }, 2000);
      })
      .finally(() => {
        btnQr.disabled = false;
      });
  });

  btnLogout.addEventListener('click', () => {
    void ctx.invoke<{ ok?: boolean; note?: string; error?: string }>('owner-logout').then((r) => {
      say(r?.ok ? (r.note ?? '已退出') : (r?.error ?? '退出失败'), !r?.ok);
      refresh();
    });
  });

  return { node, refresh };
}

/* ------------------------------------------------------------------ 记录页 */

export function mountDesk(ctx: WebUiPanelContext): void {
  const root = ctx.root;
  root.classList.add('bw-desk');

  // 不再放自己的大标题：宿主的 World 页头已经有「B站伴侣」，重复一份会把版面撑乱
  const overview = el('div', null, 'bw-overview');
  root.append(overview);

  const banner = el('div', null, 'bw-feedback');
  banner.hidden = true;
  banner.setAttribute('role', 'status');
  root.append(banner);

  const loginBox = buildLogin(ctx, () => void load());
  root.append(loginBox.node);

  const toolbar = el('div', null, 'bw-toolbar');
  const filters = el('div', null, 'bw-filters');
  // 默认打开「已发出」：用户最常看的是"我说过什么、谁回了我"；
  // 待回应有顶部读数盯着，需要时再切。
  let filter: 'pending' | 'queued' | 'sent' | 'all' = 'sent';
  const filterButtons: Record<string, HTMLButtonElement> = {};
  for (const [key, label] of [
    ['queued', '待批准'],
    ['pending', '待回应'],
    ['sent', '已发出'],
    ['all', '全部'],
  ] as const) {
    const b = el('button', label);
    b.addEventListener('click', () => {
      filter = key;
      for (const [k, x] of Object.entries(filterButtons)) {
        x.setAttribute('aria-pressed', String(k === key));
      }
      void load();
    });
    b.setAttribute('aria-pressed', String(key === filter));
    filterButtons[key] = b;
    filters.append(b);
  }
  const search = el('input') as HTMLInputElement;
  search.type = 'search';
  search.placeholder = '搜视频、作者或正文';
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  search.addEventListener('input', () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void load(), 380);
  });
  const syncBtn = el('button', '立即同步');
  syncBtn.addEventListener('click', () => {
    syncBtn.disabled = true;
    void ctx
      .invoke('sync')
      .then(() => void ctx.timeout(() => void load(), 1500))
      .finally(() => {
        syncBtn.disabled = false;
      });
  });
  toolbar.append(filters, search, syncBtn);
  root.append(toolbar);

  const list = el('div', null, 'bw-list');
  root.append(list);

  const dynamics = el('div', null, 'bw-roam');
  dynamics.hidden = true;
  root.append(dynamics);

  const roam = el('div', null, 'bw-roam');
  root.append(roam);

  const expanded = new Set<string>(ctx.memo.get<string[]>('expanded', []) ?? []);
  // 暂存主人正在微调的待批草稿文案，避免面板刷新冲掉刚改过的字
  const draftEdits = new Map<string, string>();

  function say(text: string, bad = false): void {
    banner.textContent = text;
    banner.dataset.tone = bad ? 'bad' : 'ok';
    banner.hidden = false;
  }

  async function act(run: () => Promise<unknown>, okText: string): Promise<void> {
    try {
      const r = (await run()) as { ok?: boolean; error?: string } | undefined;
      if (r && r.ok === false) say(String(r.error ?? '操作失败'), true);
      else say(okText);
      await load();
    } catch (error) {
      say((error as Error).message, true);
    }
  }

  function eventNode(e: TimelineEvent, thread: TimelineThread): HTMLElement {
    const wrap = el('div', null, 'bw-event');
    wrap.dataset.k = e.direction;

    // 第一行：种类标签 + 状态标签 + 时间（照搬那套 meta 行，不把状态塞进说话人里）
    const meta = el('div', null, 'bw-event-meta');
    const tags = el('div', null, 'bw-tags');
    tags.append(tag(e.label));
    if (e.direction === 'outgoing') {
      if (e.status) {
        tags.append(
          tag(
            statusLabel(e.status),
            e.status === 'rejected'
              ? 'bad'
              : e.status === 'sent'
                ? 'good'
                : e.status === 'queued'
                  ? 'queued'
                  : undefined,
          ),
        );
      }
      if (e.visibility) tags.append(tag(visLabel(e.visibility), e.visibility === 'public' ? 'good' : undefined));
    } else if (e.pending) {
      tags.append(tag('待回应', 'pending'));
    }
    meta.append(tags, el('time', when(e.at)));
    wrap.append(meta);

    wrap.append(el('div', e.direction === 'incoming' ? e.author || '（未知）' : '我', 'bw-speaker'));

    // 引用块**要去重**：被接的原话已经作为 incoming 楼层出现在同一线程里时，
    // 不再重复显示引用 —— 否则同一句话既单独一条又嵌在回复里，看两遍。
    if (
      e.quote?.text &&
      !thread.entries.some(
        (i) => i.direction === 'incoming' && i.target?.parent === e.quote?.target?.parent,
      )
    ) {
      const quote = el('blockquote', null, 'bw-quote');
      quote.append(el('span', `回复 ${e.quote.author || '原评论'}`, 'bw-quote-author'));
      quote.append(el('div', short(e.quote.text, 300)));
      wrap.append(quote);
    }
    const actions = el('div', null, 'bw-event-actions');
    if (e.direction === 'outgoing' && e.status === 'queued') {
      if (e.mention) {
        wrap.append(
          el('div', `发送时会自动 @ ${e.mention.name}（UID ${e.mention.id}），正文里不用手写 @`, 'bw-draft-mention'),
        );
      }
      const editor = el('textarea', null, 'bw-draft-edit') as HTMLTextAreaElement;
      editor.maxLength = 1000;
      editor.rows = 3;
      editor.value = draftEdits.has(e.id) ? draftEdits.get(e.id)! : e.text || '';
      editor.addEventListener('input', () => {
        draftEdits.set(e.id, editor.value);
      });
      wrap.append(editor);

      const approveBtn = el('button', '批准并发送', 'bw-btn-approve');
      const rejectBtn = el('button', '驳回');
      approveBtn.addEventListener('click', () => {
        const nextText = editor.value.trim();
        if (!nextText) {
          say('草稿正文不能为空。', true);
          return;
        }
        approveBtn.disabled = true;
        rejectBtn.disabled = true;
        approveBtn.textContent = '发送中…';
        void act(async () => {
          const res = (await ctx.invoke('approve-draft', [e.id, nextText])) as {
            ok?: boolean;
            status?: string;
            error?: string;
          };
          if (res?.ok !== false) draftEdits.delete(e.id);
          return res;
        }, '已批准并发送到 B 站。').finally(() => {
          approveBtn.disabled = false;
          rejectBtn.disabled = false;
          approveBtn.textContent = '批准并发送';
        });
      });
      rejectBtn.addEventListener('click', () => {
        approveBtn.disabled = true;
        rejectBtn.disabled = true;
        void act(async () => {
          const res = await ctx.invoke('reject-draft', [e.id, '主人在面板驳回']);
          draftEdits.delete(e.id);
          return res;
        }, '已驳回该草稿，不会发送。');
      });
      actions.append(approveBtn, rejectBtn);
    } else {
      wrap.append(el('div', short(e.text || '（空）', 900), 'bw-body'));
      if (e.direction === 'outgoing' && e.status === 'rejected' && e.detail) {
        wrap.append(el('div', `说明：${short(e.detail, 200)}`, 'bw-draft-mention'));
      }
    }
    if (e.href) {
      const go = el('a', '定位到这条评论');
      (go as HTMLAnchorElement).href = e.href;
      (go as HTMLAnchorElement).target = '_blank';
      (go as HTMLAnchorElement).rel = 'noopener noreferrer';
      actions.append(go);
    }
    if (e.direction === 'incoming' && e.pending) {
      const done = el('button', '标记已处理');
      done.addEventListener('click', () =>
        void act(
          () => ctx.invoke('handled', [e.id, '在面板上标记已处理']),
          '已标记处理，这条不会回复。',
        ),
      );
      const later = el('button', '30 分钟后再看');
      later.addEventListener('click', () =>
        void act(() => ctx.invoke('defer', [e.id, 30]), '已延后 30 分钟。'),
      );
      actions.append(done, later);
    }
    if (e.direction === 'outgoing' && (e.status === 'unknown' || e.status === 'sent')) {
      const verify = el('button', '核验可见性');
      verify.addEventListener('click', () =>
        void act(() => ctx.invoke('verify', [e.id]), '已重新核验（不会重发）。'),
      );
      actions.append(verify);
    }
    if (actions.childElementCount) wrap.append(actions);
    return wrap;
  }

  function cardNode(card: VideoCard): HTMLElement {
    const wrap = el('details', undefined, 'bw-card') as HTMLDetailsElement;
    if (expanded.has(card.oid) || (filter === 'queued' && card.counts.queued > 0)) wrap.open = true;

    const sum = el('summary');
    const main = el('div', null, 'bw-card-main');
    main.append(el('h4', card.title || `作品 ${card.oid}`));
    const tags = el('div', null, 'bw-tags');
    if (card.counts.queued) tags.append(tag(`待批准 ${card.counts.queued}`, 'queued'));
    if (card.counts.pending) tags.append(tag(`待回应 ${card.counts.pending}`, 'pending'));
    if (card.counts.reply) tags.append(tag(`收到 ${card.counts.reply}`, 'reply'));
    if (card.counts.sent) tags.append(tag(`已发出 ${card.counts.sent}`, 'sent'));
    main.append(tags);

    const side = el('div', null, 'bw-card-side');
    side.append(el('time', when(card.lastAt)));
    if (card.counts.queued) side.append(el('span', '点开审批草稿', 'bw-open-label'));
    else if (card.counts.pending) side.append(el('span', '点开看这一楼', 'bw-open-label'));
    sum.append(main, side);
    wrap.append(sum);

    // 展开时才渲染：卡片可能很多，没必要一次全建。
    // **按线程排**：同一段对话（对方的话 + 我接的那句）挨在一起，不是两类各一堆。
    const body = el('div', null, 'bw-threads');
    let filled = false;
    const fill = () => {
      if (filled) return;
      filled = true;
      if (!card.threads.length) body.append(el('div', '这一楼还没有记录。', 'bw-empty'));
      for (const t of card.threads) {
        const box = el('div', null, 'bw-thread');
        for (const e of t.entries) box.append(eventNode(e, t));
        body.append(box);
      }
      // 「打开原页」放展开后的左下角，一条链接就够，不跟着每条楼层走
      const footer = el('div', null, 'bw-card-footer');
      const href = card.url ?? (card.bvid ? `https://www.bilibili.com/video/${card.bvid}` : null);
      if (href) {
        const a = el('a', '打开原页');
        (a as HTMLAnchorElement).href = href;
        (a as HTMLAnchorElement).target = '_blank';
        (a as HTMLAnchorElement).rel = 'noopener noreferrer';
        footer.append(a);
      }
      body.append(footer);
    };
    if (wrap.open) fill();
    wrap.addEventListener('toggle', () => {
      if (wrap.open) {
        fill();
        expanded.add(card.oid);
      } else {
        expanded.delete(card.oid);
      }
      ctx.memo.set('expanded', [...expanded]);
    });
    wrap.append(body);
    return wrap;
  }

  function renderOverview(snap: TimelineSnapshot): void {
    overview.textContent = '';
    const queuedCount = snap.usage.queued ?? 0;
    if (filterButtons.queued) {
      filterButtons.queued.textContent = queuedCount > 0 ? `待批准 (${queuedCount})` : '待批准';
    }
    const items: Array<[string, string, boolean]> = [
      ...(snap.usage.requireApproval || queuedCount > 0
        ? [['待批准', String(queuedCount), queuedCount > 0] as [string, string, boolean]]
        : []),
      ['待回应', String(snap.usage.pending), snap.usage.pending > 0],
      ['今日回复', `${snap.usage.repliesToday}/${snap.usage.repliesLimit}`, false],
      ['今日主动', `${snap.usage.proactiveToday}/${snap.usage.proactiveLimit}`, false],
      ['今日闲逛', `${snap.usage.roamToday}/${snap.usage.roamLimit}`, false],
      ...(snap.usage.dynamicsPublishing
        ? [
            [
              '今日动态',
              `${snap.usage.dynamicsToday ?? 0}/${snap.usage.dynamicsLimit ?? 0}`,
              (snap.usage.dynamicsUnknown ?? 0) > 0,
            ] as [string, string, boolean],
          ]
        : []),
    ];
    for (const [k, v, warn] of items) {
      const m = el('div', null, 'bw-metric');
      if (warn) m.dataset.tone = 'warn';
      m.append(el('span', k), el('strong', v));
      overview.append(m);
    }
  }

  function renderDynamics(snap: TimelineSnapshot): void {
    dynamics.textContent = '';
    const recent = snap.dynamicsRecent ?? [];
    if (!snap.usage.dynamicsPublishing && !recent.length) {
      dynamics.hidden = true;
      return;
    }
    dynamics.hidden = false;
    const headerText = snap.usage.dynamicsPublishing
      ? `最近动态（今日 ${snap.usage.dynamicsToday ?? 0}/${snap.usage.dynamicsLimit ?? 0}${
          (snap.usage.dynamicsUnknown ?? 0) > 0 ? ` · ${snap.usage.dynamicsUnknown} 条待核实` : ''
        }）`
      : '最近动态';
    dynamics.append(el('h3', headerText));
    if (!recent.length) {
      dynamics.append(el('p', '还没有发过动态。', 'bw-muted'));
      return;
    }
    for (const d of recent) {
      const statusLabel =
        d.status === 'sent'
          ? '已发'
          : d.status === 'unknown'
            ? '待核实'
            : d.status === 'sending'
              ? '发送中'
              : d.status === 'rejected'
                ? '未通过'
                : '草稿';
      const row = el('div', null, 'bw-roam-row');
      row.append(el('time', when(d.at)));
      const textSpan = el(
        'span',
        `${statusLabel}${d.autonomous ? '（自主）' : ''} · ${short(d.text, 140)}${
          d.detail && d.status !== 'sent' ? ` · ${short(d.detail, 80)}` : ''
        }`,
      );
      if (d.url) {
        const link = el('a', ' 查看原动态') as HTMLAnchorElement;
        link.href = d.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        textSpan.append(link);
      }
      row.append(textSpan);
      dynamics.append(row);
    }
  }

  function renderRoam(snap: TimelineSnapshot): void {
    roam.textContent = '';
    const recent = snap.roamingRecent ?? [];
    roam.append(el('h3', '最近闲逛'));
    if (!recent.length) {
      roam.append(el('p', '还没逛过。开启闲逛后，主会话空闲够久它会自己去看。', 'bw-muted'));
      return;
    }
    for (const r of recent) {
      const status =
        r.status === 'finished' ? '逛完' : r.status === 'skipped' ? '跳过' : r.status === 'expired' ? '超时' : '进行中';
      const row = el('div', null, 'bw-roam-row');
      row.append(
        el('time', when(r.at)),
        el(
          'span',
          `${status}${r.summary ? ` · ${short(r.summary, 160)}` : ''}${
            r.videos.length ? ` · 读了 ${r.videos.join('、')}` : ''
          }`,
        ),
      );
      roam.append(row);
    }
  }

  async function load(): Promise<void> {
    let snap: TimelineSnapshot;
    try {
      snap = await ctx.invoke<TimelineSnapshot>('timeline', [
        { filter, query: search.value, limit: 60 },
      ]);
    } catch (error) {
      list.textContent = '';
      list.append(el('div', `读取失败：${(error as Error).message}`, 'bw-empty'));
      return;
    }

    renderOverview(snap);
    loginBox.update(snap.state);

    if (snap.state.lastError) {
      banner.textContent = `同步有问题：${short(snap.state.lastError, 200)}`;
      banner.dataset.tone = 'bad';
      banner.hidden = false;
    }

    list.textContent = '';
    if (!snap.cards.length) {
      list.append(
        el(
          'div',
          filter === 'queued'
            ? '没有待批准的评论草稿。开启「发评论前先经我批准（草稿门）」后，桌宠拟好的评论会先出现在这里等你确认。'
            : filter === 'pending'
              ? '没有待回应的消息。有人回复你、@ 你，或特别关注发了新作品，会出现在这里。'
              : search.value
                ? `没有匹配「${search.value}」的记录。`
                : '还没有任何互动记录。',
          'bw-empty',
        ),
      );
    } else {
      for (const c of snap.cards) list.append(cardNode(c));
    }
    renderDynamics(snap);
    renderRoam(snap);
  }

  void load();
  ctx.interval(() => {
    // 主人正在草稿编辑框里打字时，跳过自动轮询重绘，防止冲掉未保存的改动
    if (document.activeElement instanceof HTMLTextAreaElement && root.contains(document.activeElement)) return;
    void load();
  }, 15_000);
  // 有 cookie 但没核验过：每分钟顺手核一次（只在面板开着时）
  ctx.interval(() => {
    if (loginBox.hasCookie() && !loginBox.lastVerified) void loginBox.check(true);
  }, 60_000);
}

/* ------------------------------------------------------------------ 配置页 */

/** 每个配置项落在哪张卡里。schema 是唯一来源，这里只管分组。 */
function sectionOf(path: string): string {
  const key = path.slice(PREFIX.length);
  if (key === 'enabled' || key === 'cookieSecret') return 'login';
  if (key.startsWith('read.') || key.startsWith('media.') || key.startsWith('asr.')) return 'read';
  if (key.startsWith('monitor.') || key.startsWith('posting.')) return 'social';
  if (key.startsWith('engage.')) return 'engage';
  if (key.startsWith('roaming.')) return 'roam';
  if (key.startsWith('focus.')) return 'focus';
  if (key.startsWith('recommend.') || key.startsWith('ownerHistory.')) return 'recommend';
  if (key.startsWith('dm.')) return 'dm';
  if (key.startsWith('watch.')) return 'watch';
  if (key.startsWith('dynamics.')) return 'dynamics';
  return 'advanced';
}

export function mountSettings(ctx: WebUiPanelContext): void {
  const root = ctx.root;
  root.classList.add('bw-desk', 'bw-settings');

  root.append(
    el(
      'p',
      '从上往下填就能用：先登录，再决定要不要自己去看视频、要不要在评论区说话。改动要保存才生效。',
      'bw-summary',
    ),
  );

  const feedback = el('div', null, 'bw-feedback');
  feedback.hidden = true;
  feedback.setAttribute('role', 'status');
  root.append(feedback);

  const savebar = el('div', null, 'bw-savebar');
  const dirtyNote = el('span', '没有未保存的改动', 'bw-muted');
  const saveBtn = el('button', '保存修改');
  const reloadBtn = el('button', '放弃改动');
  savebar.append(saveBtn, reloadBtn, dirtyNote);
  root.append(savebar);

  const loginBox = buildLogin(ctx, () => void reload());
  root.append(loginBox.node);
  // `enabled` / `cookieSecret` 属于"连接"，放在登录卡下面，不单独占一张卡
  const loginFields = el('div');
  loginFields.append(
    el('p', '下面两项控制这个 World 开不开、以及登录凭据存在哪个变量里。', 'bw-section-note'),
  );
  root.append(loginFields);

  const inputs = new Map<string, HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>();
  const dirty = new Set<string>();
  let values: Values = {};

  /* ------------------------------------------------ 闲逛档位状态
   * 档位是**派生状态**，不存进配置：判定逻辑在 `preset.ts`（可离线测试），
   * 这里只负责把结果画成按钮高亮和状态条。
   */
  const presetButtons: Record<string, HTMLButtonElement> = {};
  let customChip: HTMLButtonElement | null = null;
  let presetStatus: HTMLElement | null = null;

  function syncPreset(): void {
    if (!presetStatus) return;
    const key = detectPreset(values, PREFIX);
    for (const [k, b] of Object.entries(presetButtons)) {
      b.setAttribute('aria-pressed', String(k === key));
    }
    customChip?.setAttribute('aria-pressed', String(key === 'custom'));
    const unsaved = [...dirty].some((p) => p.startsWith(`${PREFIX}roaming.`));
    presetStatus.textContent =
      (key === 'custom' ? '当前档位：自定义（手动改过参数）' : `当前档位：${PRESET_LABEL[key]}`) +
      (unsaved ? ' · 有未保存的改动' : '');
  }

  const sections: Record<string, HTMLDetailsElement> = {};
  const ownerLogin = buildOwnerLogin(ctx);
  // **默认全部收起**：点开哪张卡就看哪组，别一进来糊一屏字段。
  const defs: Array<[string, string, string, boolean]> = [
    ['read', '看视频', '清晰度、出图预算、没有字幕时的语音识别。', false],
    ['social', '社交发言', '监听通知、发评开关，以及两条评论之间的最小间隔。', false],
    ['engage', '轻互动（点赞/收藏/投币）', '不想硬憋评论时顺手点个赞、收个藏或投 1 币。默认关闭，带独立每日上限。', false],
    ['roam', '闲逛（自己去看）', '四档预设 + 逐项微调。关着的时候它不会自己去看。', false],
    ['focus', '特别关注', '某个 UP 主的新作品，以及他作品下值得接的评论。', false],
    ['recommend', '推荐给我', '鱼看到你喜欢的视频时在评论区 @ 你。清单只是参考，次数单独算。', false],
    ['dm', '私信', '收 B 站私信并回复。系统通知不回，每天有上限。', false],
    ['watch', '陪看', '主人发起的一起看：共同窗口 + 观察帧。注意每帧的 token 开销。', false],
    ['dynamics', '动态', '读/发文字动态，以及空闲时自主发。', false],
    ['advanced', '高级', 'ffmpeg 路径、语音模型细节。一般不用动。', false],
  ];

  function markDirty(path?: string): void {
    if (path) dirty.add(path);
    dirtyNote.textContent = dirty.size ? `${dirty.size} 项未保存` : '没有未保存的改动';
    dirtyNote.className = dirty.size ? 'bw-dirty' : 'bw-muted';
    saveBtn.disabled = dirty.size === 0;
  }

  function applyToInputs(patch: Values): void {
    for (const [path, v] of Object.entries(patch)) {
      const input = inputs.get(path);
      if (!input) continue;
      if (input instanceof HTMLInputElement && input.type === 'checkbox') input.checked = v === true;
      else input.value = String(v ?? '');
      values[path] = v;
    }
  }

  function fieldRow(path: string, prop: Prop): HTMLElement {
    const label = el('label', undefined, 'bw-field');
    const copy = el('span');
    copy.append(el('strong', prop.title));
    if (prop.description) copy.append(el('small', prop.description));

    let control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
    if ((prop as Prop & { 'x-multiline'?: boolean })['x-multiline']) {
      // 清单这类自由文本要能换行；save() 按 prop.type==='string' 读 value 即可
      const area = el('textarea') as HTMLTextAreaElement;
      area.rows = 5;
      control = area;
    } else if (prop.enum) {
      const select = el('select') as HTMLSelectElement;
      for (const v of prop.enum) {
        const o = el('option', String(v)) as HTMLOptionElement;
        o.value = String(v);
        select.append(o);
      }
      control = select;
    } else {
      const input = el('input') as HTMLInputElement;
      input.type = prop.type === 'boolean' ? 'checkbox' : prop.type === 'integer' ? 'number' : 'text';
      if (prop.minimum !== undefined) input.min = String(prop.minimum);
      if (prop.maximum !== undefined) input.max = String(prop.maximum);
      if (prop.type === 'integer') input.step = '1';
      control = input;
    }
    control.setAttribute('aria-label', prop.title);
    const current = values[path];
    if (control instanceof HTMLInputElement && control.type === 'checkbox') {
      control.checked = current === true;
    } else {
      control.value = current === undefined || current === null ? '' : String(current);
    }
    control.addEventListener(
      'input',
      () => {
        // **同步 values**：档位判定读的是 values 不是 DOM，不同步的话
        // 手动改了参数却仍显示旧档位（也不会自动切到"自定义"）。
        values[path] =
          control instanceof HTMLInputElement && control.type === 'checkbox'
            ? control.checked
            : prop.type === 'integer'
              ? Number(control.value === '' ? 0 : control.value)
              : control.value;
        markDirty(path);
        if (path.startsWith(`${PREFIX}roaming.`)) syncPreset();
        feedback.hidden = true;
      },
      { signal: ctx.signal },
    );
    inputs.set(path, control);
    label.append(copy, control);
    return label;
  }

  /** 四档预设 + 自定义状态：点一档填一组参数，改任意一项自动变成「自定义」。 */
  function presets(): HTMLElement {
    const wrap = el('div', null, 'bw-presets-wrap');
    const grid = el('div', null, 'bw-presets');
    for (const key of Object.keys(ROAMING_PRESETS) as Array<keyof typeof ROAMING_PRESETS>) {
      const preset = ROAMING_PRESETS[key];
      const b = el('button');
      b.append(
        el('strong', PRESET_LABEL[key]),
        el('small', key === 'free' ? '阅读不限轮次' : `${preset.maxDailySessions} 轮/天`),
        el('small', key === 'free' ? '不超时' : `间隔 ${preset.minIntervalMinutes} 分`),
      );
      b.addEventListener(
        'click',
        () => {
          const patch: Values = {
            [`${PREFIX}roaming.enabled`]: true,
            [`${PREFIX}roaming.mode`]: preset.mode,
          };
          for (const [k, v] of Object.entries(preset)) patch[`${PREFIX}roaming.${k}`] = v;
          applyToInputs(patch);
          // 预设里可能带着配置页没有的历史字段（如 maxTextChars），
          // 别把它们算进「N 项未保存」，也别让保存时提交空项。
          for (const p of Object.keys(patch)) if (inputs.has(p)) markDirty(p);
          syncPreset();
          ctx.ui.toast(`「${PRESET_LABEL[key]}」档已填入，点保存生效`);
        },
        { signal: ctx.signal },
      );
      b.setAttribute('aria-pressed', 'false');
      presetButtons[key] = b;
      grid.append(b);
    }

    // 第五格是**只读状态**，不是可点的档位 —— 点它没有任何语义
    const custom = el('button', undefined, 'bw-preset-custom') as HTMLButtonElement;
    custom.append(
      el('strong', '自定义'),
      el('small', '手动改过参数'),
      el('small', '点档位可一键还原'),
    );
    custom.disabled = true;
    custom.title = '改动任何一项参数就自动变成自定义；点左边任意一档可一键还原';
    custom.setAttribute('aria-pressed', 'false');
    customChip = custom;
    grid.append(custom);
    wrap.append(grid);

    presetStatus = el('p', '', 'bw-preset-status');
    wrap.append(presetStatus);
    wrap.append(
      el(
        'p',
        '放养档运行时会忽略「每日轮次 / 每轮视频数 / 单轮时长上限」，改这三项不算改档；其它项一改就变成自定义。',
        'bw-section-note',
      ),
    );
    return wrap;
  }

  for (const [id, title, note, open] of defs) {
    const box = el('details', undefined, 'bw-section') as HTMLDetailsElement;
    box.dataset.section = id;
    box.open = open;
    box.append(el('summary', title));
    if (id === 'roam') box.append(presets());
    box.append(el('p', note, 'bw-section-note'));
    if (id === 'recommend') {
      // 卡片收起时不去核验主人的号：点开才查
      box.addEventListener('toggle', () => {
        if (box.open) ownerLogin.refresh();
      });
    }
    sections[id] = box;
    root.append(box);
  }

  async function reload(): Promise<void> {
    let r: { values?: Values; state?: TimelineSnapshot['state'] } | undefined;
    try {
      r = await ctx.invoke('config');
    } catch (error) {
      feedback.textContent = `读配置失败：${(error as Error).message}`;
      feedback.dataset.tone = 'bad';
      feedback.hidden = false;
      return;
    }
    values = r?.values ?? {};
    inputs.clear();
    for (const box of [...Object.values(sections), loginFields]) {
      for (const row of [...box.querySelectorAll('.bw-field')]) row.remove();
    }
    for (const [path, prop] of Object.entries(BILI_WATCH_CONFIG_GROUP.schema.properties)) {
      const id = sectionOf(path);
      const target = id === 'login' ? loginFields : (sections[id] ?? sections.advanced);
      target.append(fieldRow(path, prop as Prop));
    }
    // 主人账号登录卡放在「推荐给我」那几项下面（字段每次重载都会重新追加，所以它也跟着挪到最后）
    sections.recommend?.append(ownerLogin.node);
    dirty.clear();
    markDirty();
    // 档位是从值反推的：重载后重新算一次，保存后 / 下次进面板都能回显当前状态
    syncPreset();
    if (r?.state) loginBox.update(r.state);
  }

  async function save(): Promise<void> {
    if (!dirty.size) return;
    const patch: Values = {};
    for (const path of dirty) {
      const prop = BILI_WATCH_CONFIG_GROUP.schema.properties[path] as Prop | undefined;
      const input = inputs.get(path);
      if (!prop || !input) continue;
      if (prop.type === 'boolean') {
        patch[path] = input instanceof HTMLInputElement ? input.checked : false;
      } else if (prop.type === 'integer') {
        patch[path] = Number(input.value === '' ? 0 : input.value);
      } else {
        patch[path] = input.value;
      }
    }
    saveBtn.disabled = true;
    try {
      const message = await saveConfig(ctx, patch);
      feedback.textContent = message || '已保存，即时生效';
      feedback.dataset.tone = 'ok';
      feedback.hidden = false;
      dirty.clear();
      markDirty();
      await reload();
    } catch (error) {
      feedback.textContent = `保存失败：${(error as Error).message}`;
      feedback.dataset.tone = 'bad';
      feedback.hidden = false;
      saveBtn.disabled = false;
    }
  }

  saveBtn.addEventListener('click', () => void save());
  reloadBtn.addEventListener('click', () => void reload());

  void reload();
}

/* ------------------------------------------------------------------ 画集 */

interface GalleryItem {
  id: string;
  at: string;
  kind: string;
  label: string;
  caption?: string;
  frameAt?: number;
  bytes: number;
  title?: string;
  bvid?: string;
}

/**
 * 点开一张图（全屏浮层）。
 *
 * 图是**按需**取的：列表只回元数据，点哪张取哪张 —— 一场陪看 180 张，
 * 一次性 base64 塞进面板会直接卡死。
 */
async function openImage(ctx: WebUiPanelContext, id: string, caption: string): Promise<void> {
  const layer = el('div', null, 'bw-lightbox');
  const box = el('div', null, 'bw-lightbox-box');
  const img = document.createElement('img');
  img.alt = caption;
  const note = el('div', caption, 'bw-lightbox-note');
  box.append(img, note);
  layer.append(box);
  const close = () => layer.remove();
  layer.addEventListener('click', close);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      close();
      document.removeEventListener('keydown', onKey);
    }
  };
  document.addEventListener('keydown', onKey);
  document.body.append(layer);
  try {
    const r = await ctx.invoke<{ dataUrl?: string; error?: string }>('gallery-image', [{ id }]);
    if (r?.dataUrl) img.src = r.dataUrl;
    else note.textContent = r?.error ?? '这张图打不开了';
  } catch (error) {
    note.textContent = `取图失败：${(error as Error).message}`;
  }
}

/**
 * 一个画集格子：按钮 + 缩略图。
 *
 * 缩略图用 IntersectionObserver 懒加载 —— 打开面板时通常只看得到前几张，
 * 不该把 60 张都读进内存。滚到了才取。
 */
function galleryBlock(
  ctx: WebUiPanelContext,
  query: { watchId?: string; roamId?: string; oid?: string },
): { box: HTMLElement; load: () => void } {
  const box = el('div', null, 'bw-gallery');
  let started = false;

  const load = (): void => {
    if (started) return;
    started = true;
    box.append(el('div', '读取画集…', 'bw-muted'));
    void (async () => {
      try {
        const r = await ctx.invoke<{ total: number; items: GalleryItem[] }>('gallery', [
          { ...query, limit: 60 },
        ]);
        box.textContent = '';
        if (!r?.total) {
          box.append(el('div', '这一场没留图（陪看/阅读时才会有）。', 'bw-muted'));
          return;
        }
        const snaps = r.items.filter((i) => i.kind === 'snap');
        let onlySnap = false;
        const grid = el('div', null, 'bw-gallery-grid');
        const io =
          typeof IntersectionObserver === 'function'
            ? new IntersectionObserver(
                (entries) => {
                  for (const e of entries) {
                    if (!e.isIntersecting) continue;
                    io?.unobserve(e.target);
                    const cell = e.target as HTMLElement;
                    const id = cell.dataset.id ?? '';
                    void ctx
                      .invoke<{ dataUrl?: string }>('gallery-image', [{ id }])
                      .then((img) => {
                        if (!img?.dataUrl) return;
                        const im = document.createElement('img');
                        im.src = img.dataUrl;
                        im.alt = cell.dataset.label ?? '';
                        cell.prepend(im);
                      })
                      .catch(() => {
                        /* 单张失败就算了 */
                      });
                  }
                },
                { rootMargin: '240px' },
              )
            : null;
        const renderCells = (): void => {
          grid.textContent = '';
          const visible = onlySnap ? snaps : r.items;
          for (const item of visible) {
            const isSnap = item.kind === 'snap';
            const cell = el('button', null, isSnap ? 'bw-thumb bw-thumb-snap' : 'bw-thumb') as HTMLButtonElement;
            cell.dataset.id = item.id;
            const fullCaption = item.caption
              ? `${item.label} — ${item.caption} · ${when(item.at)}`
              : `${item.label} · ${when(item.at)}`;
            cell.dataset.label = fullCaption;
            cell.title = fullCaption;
            if (isSnap) cell.append(el('span', '名场面', 'bw-thumb-badge'));
            cell.append(el('span', item.caption ? `${item.label} · ${short(item.caption, 24)}` : `${item.label}`, 'bw-thumb-label'));
            cell.addEventListener('click', () =>
              void openImage(ctx, item.id, fullCaption),
            );
            grid.append(cell);
            io?.observe(cell);
          }
        };
        if (snaps.length) {
          const bar = el('div', null, 'bw-gallery-bar');
          const seg = el('div', null, 'bw-filters');
          const bAll = el('button', `全部 (${r.items.length})`) as HTMLButtonElement;
          const bSnap = el('button', `只看名场面 (${snaps.length})`) as HTMLButtonElement;
          bAll.setAttribute('aria-pressed', 'true');
          bSnap.setAttribute('aria-pressed', 'false');
          bAll.addEventListener('click', () => {
            onlySnap = false;
            bAll.setAttribute('aria-pressed', 'true');
            bSnap.setAttribute('aria-pressed', 'false');
            renderCells();
          });
          bSnap.addEventListener('click', () => {
            onlySnap = true;
            bSnap.setAttribute('aria-pressed', 'true');
            bAll.setAttribute('aria-pressed', 'false');
            renderCells();
          });
          seg.append(bAll, bSnap);
          bar.append(seg);
          box.append(bar);
        }
        renderCells();
        box.append(grid);
        if (r.total > r.items.length) {
          box.append(
            el('div', `还有 ${r.total - r.items.length} 张没列出来（一次最多 60 张）`, 'bw-muted'),
          );
        }
      } catch (error) {
        box.textContent = '';
        box.append(el('div', `画集读取失败：${(error as Error).message}`, 'bw-muted'));
      }
    })();
  };

  return { box, load };
}

/** 闲逛记录页：全量轮次，分页翻。 */
export function mountRoams(ctx: WebUiPanelContext): void {
  const root = ctx.root;
  root.classList.add('bw-desk', 'bw-roams');

  root.append(
    el(
      'p',
      '它自己去看视频的每一轮：什么时候逛的、看了什么、说了什么、为什么收尾。最近在前。',
      'bw-summary',
    ),
  );

  const info = el('p', '', 'bw-summary');
  const list = el('div', null, 'bw-list');
  const pager = el('div', null, 'bw-pager');
  const prev = el('button', '上一页');
  const next = el('button', '下一页');
  const pageLabel = el('span', '', 'bw-muted');
  pager.append(prev, pageLabel, next);
  root.append(info, list, pager);

  let page = 1;
  let total = 0;
  const pageSize = 20;

  interface RoamItem {
    id: string;
    at: string;
    status: string;
    searches: number;
    summary?: string;
    videos: Array<{ title: string; url?: string; commentsRead: number }>;
    /** 这一轮她收到的图（分镜图/字幕长图）。 */
    images?: number;
  }

  const statusText = (s: string) =>
    s === 'finished' ? '逛完' : s === 'skipped' ? '跳过' : s === 'expired' ? '超时' : s === 'active' ? '进行中' : '等它接';

  async function load(): Promise<void> {
    try {
      const r = await ctx.invoke<{ total: number; items: RoamItem[] }>('roams', [
        { page, pageSize },
      ]);
      total = r.total;
      const pages = Math.max(1, Math.ceil(total / pageSize));
      page = Math.min(page, pages);
      info.textContent = `共 ${total} 轮 · 每页 ${pageSize} 条`;
      pageLabel.textContent = `${page} / ${pages}`;
      prev.disabled = page <= 1;
      next.disabled = page >= pages;

      list.textContent = '';
      if (!r.items.length) {
        list.append(
          el(
            'div',
            '还没有闲逛记录。开启闲逛后，主会话空闲够久它会自己去看，每一轮都会记在这里。',
            'bw-empty',
          ),
        );
        return;
      }
      for (const item of r.items) {
        const card = el('details', null, 'bw-card') as HTMLDetailsElement;
        const sum = el('summary');
        const main = el('div', null, 'bw-card-main');
        main.append(el('h4', `${statusText(item.status)} · ${when(item.at)}`));
        const tags = el('div', null, 'bw-tags');
        tags.append(tag(`看了 ${item.videos.length} 个视频`));
        tags.append(tag(`搜索 ${item.searches} 次`));
        if (item.summary) tags.append(tag('有心得'));
        if (item.images) tags.append(tag(`画集 ${item.images} 张`, 'roam'));
        main.append(tags);
        const side = el('div', null, 'bw-card-side');
        side.append(el('span', '点开看明细', 'bw-open-label'));
        sum.append(main, side);
        card.append(sum);

        const body = el('div', null, 'bw-thread');
        if (item.summary) {
          const row = el('div', null, 'bw-event');
          row.append(el('div', '心得', 'bw-speaker'), el('div', item.summary, 'bw-body'));
          body.append(row);
        }
        if (!item.videos.length) {
          body.append(el('div', '这一轮没读视频。', 'bw-muted'));
        }
        for (const v of item.videos) {
          const row = el('div', null, 'bw-event');
          const line = el('div', null, 'bw-speaker');
          if (v.url) {
            const a = el('a', `《${short(v.title, 60)}》`);
            (a as HTMLAnchorElement).href = v.url;
            (a as HTMLAnchorElement).target = '_blank';
            (a as HTMLAnchorElement).rel = 'noopener noreferrer';
            line.append(a);
          } else {
            line.append(el('span', `《${short(v.title, 60)}》`));
          }
          if (v.commentsRead) line.append(tag(`评论 ${v.commentsRead} 条`));
          row.append(line);
          body.append(row);
        }
        if (item.images) {
          const g = galleryBlock(ctx, { roamId: item.id });
          const toggle = el('button', `看这一轮的画集（${item.images} 张）`, 'bw-gallery-toggle');
          toggle.addEventListener('click', () => {
            const open = g.box.classList.toggle('is-open');
            toggle.textContent = open
              ? `收起画集（${item.images} 张）`
              : `看这一轮的画集（${item.images} 张）`;
            if (open) g.load();
          });
          body.append(toggle, g.box);
        }
        card.append(body);
        list.append(card);
      }
    } catch (error) {
      list.textContent = '';
      list.append(el('div', `读取失败：${(error as Error).message}`, 'bw-empty'));
    }
  }

  prev.addEventListener('click', () => {
    if (page > 1) {
      page -= 1;
      void load();
    }
  });
  next.addEventListener('click', () => {
    if (page * pageSize < total) {
      page += 1;
      void load();
    }
  });

  void load();
  ctx.interval(() => void load(), 60_000);
}

/** 陪看记录页：每一场「一起看」一条，能翻当时的画集。 */
export function mountWatches(ctx: WebUiPanelContext): void {
  const root = ctx.root;
  root.classList.add('bw-desk', 'bw-watches');

  root.append(
    el(
      'p',
      '每一场一起看：看的哪条、看了多久、留了哪些画面、她自己写的一句话。最近在前。',
      'bw-summary',
    ),
  );

  const info = el('p', '', 'bw-summary');
  const list = el('div', null, 'bw-list');
  const pager = el('div', null, 'bw-pager');
  const prev = el('button', '上一页');
  const next = el('button', '下一页');
  const pageLabel = el('span', '', 'bw-muted');
  pager.append(prev, pageLabel, next);
  root.append(info, list, pager);

  interface WatchItem {
    id: string;
    title: string;
    bvid?: string;
    duration: number;
    startedAt: string;
    endedAt?: string;
    frames: number;
    summary?: string;
    end?: 'exit' | 'gone' | 'switch' | 'open';
    images?: number;
  }

  const lenText = (sec: number): string => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const endText = (end: string | undefined): string =>
    end === 'gone' ? '窗口自己关了' : end === 'switch' ? '换片了' : end === 'exit' ? '正常关窗' : '还开着';

  let page = 1;
  let total = 0;
  const pageSize = 20;

  async function load(): Promise<void> {
    try {
      const r = await ctx.invoke<{ total: number; items: WatchItem[] }>('watches', [
        { page, pageSize },
      ]);
      total = r.total;
      const pages = Math.max(1, Math.ceil(total / pageSize));
      page = Math.min(page, pages);
      info.textContent = `共 ${total} 场 · 每页 ${pageSize} 条`;
      pageLabel.textContent = `${page} / ${pages}`;
      prev.disabled = page <= 1;
      next.disabled = page >= pages;

      list.textContent = '';
      if (!r.items.length) {
        list.append(
          el('div', '还没有陪看记录。主人说「陪我看xxx」之后，每一场都会记在这里。', 'bw-empty'),
        );
        return;
      }
      for (const item of r.items) {
        const card = el('details', null, 'bw-card') as HTMLDetailsElement;
        const sum = el('summary');
        const main = el('div', null, 'bw-card-main');
        main.append(el('h4', `《${short(item.title, 60)}》 · ${when(item.startedAt)}`));
        const tags = el('div', null, 'bw-tags');
        tags.append(tag(item.duration > 0 ? `${lenText(item.duration)} 的片子` : '时长未知'));
        tags.append(tag(`${item.frames} 帧`));
        tags.append(tag(endText(item.end)));
        if (item.summary) tags.append(tag('有总结', 'sent'));
        else tags.append(tag('没写总结'));
        if (item.images) tags.append(tag(`画集 ${item.images} 张`, 'roam'));
        main.append(tags);
        const side = el('div', null, 'bw-card-side');
        side.append(el('span', '点开看明细', 'bw-open-label'));
        sum.append(main, side);
        card.append(sum);

        const body = el('div', null, 'bw-thread');
        if (item.bvid) {
          const a = el('a', `打开这条视频（${item.bvid}）`);
          (a as HTMLAnchorElement).href = `https://www.bilibili.com/video/${item.bvid}/`;
          (a as HTMLAnchorElement).target = '_blank';
          (a as HTMLAnchorElement).rel = 'noopener noreferrer';
          body.append(a);
        }
        if (item.summary) {
          const row = el('div', null, 'bw-event');
          row.append(el('div', '她的总结', 'bw-speaker'), el('div', item.summary, 'bw-body'));
          body.append(row);
        } else {
          body.append(
            el(
              'div',
              item.end === 'open'
                ? '这一场还开着，关窗时她会写一句（可选）。'
                : '这一场没写总结（关窗时是可选的）。画面都留着，在下面的画集里。',
              'bw-muted',
            ),
          );
        }
        if (item.images) {
          const g = galleryBlock(ctx, { watchId: item.id });
          const toggle = el('button', `看这一场的画集（${item.images} 张）`, 'bw-gallery-toggle');
          toggle.addEventListener('click', () => {
            const open = g.box.classList.toggle('is-open');
            toggle.textContent = open
              ? `收起画集（${item.images} 张）`
              : `看这一场的画集（${item.images} 张）`;
            if (open) g.load();
          });
          body.append(toggle, g.box);
        }
        card.append(body);
        list.append(card);
      }
    } catch (error) {
      list.textContent = '';
      list.append(el('div', `读取失败：${(error as Error).message}`, 'bw-empty'));
    }
  }

  prev.addEventListener('click', () => {
    if (page > 1) {
      page -= 1;
      void load();
    }
  });
  next.addEventListener('click', () => {
    if (page * pageSize < total) {
      page += 1;
      void load();
    }
  });

  void load();
  ctx.interval(() => void load(), 60_000);
}

/** 冲浪小结页：纯本地统计 + 常看 UP 主 + 待看小本本 + 名场面精选。 */
export function mountDigest(ctx: WebUiPanelContext): void {
  const root = ctx.root;
  root.classList.add('bw-desk', 'bw-digest');

  let days: 7 | 30 | 0 = 7;

  // 顶栏：左侧说明，右侧与「视频与对话」同款的分段胶囊 + 刷新按钮
  const head = el('div', null, 'bw-digest-head');
  const intro = el(
    'p',
    '纯本地冲浪与口味手账，不消耗额外 B 站接口；含常看 UP、待看小本本与名场面精选。',
    'bw-digest-intro',
  );
  const controls = el('div', null, 'bw-digest-controls');
  const seg = el('div', null, 'bw-filters');
  const btns: Array<[7 | 30 | 0, HTMLButtonElement]> = [
    [7, el('button', '近 7 天') as HTMLButtonElement],
    [30, el('button', '近 30 天') as HTMLButtonElement],
    [0, el('button', '全部') as HTMLButtonElement],
  ];
  for (const [d, b] of btns) {
    b.setAttribute('aria-pressed', String(d === days));
    b.addEventListener('click', () => {
      days = d;
      for (const [dd, bb] of btns) bb.setAttribute('aria-pressed', String(dd === d));
      void load();
    });
    seg.append(b);
  }
  const btnRefresh = el('button', '刷新', 'bw-digest-refresh') as HTMLButtonElement;
  btnRefresh.addEventListener('click', () => void load());
  controls.append(seg, btnRefresh);
  head.append(intro, controls);
  root.append(head);

  const body = el('div', null, 'bw-digest-body');
  root.append(body);

  const statCard = (opts: {
    tone: 'accent' | 'good' | 'warn' | 'rose';
    eyebrow: string;
    badge: string;
    value: string;
    unit?: string;
    sub: string;
  }): HTMLElement => {
    const c = el('div', null, 'bw-stat');
    c.dataset.tone = opts.tone;
    const top = el('div', null, 'bw-stat-top');
    top.append(el('span', opts.eyebrow, 'bw-stat-eyebrow'), el('span', opts.badge, 'bw-stat-badge'));
    const num = el('div', null, 'bw-stat-num');
    num.append(el('strong', opts.value, 'bw-stat-val'));
    if (opts.unit) num.append(el('span', opts.unit, 'bw-stat-unit'));
    c.append(top, num, el('div', opts.sub, 'bw-stat-sub'));
    return c;
  };

  const secHead = (title: string, rightText?: string): HTMLElement => {
    const h = el('div', null, 'bw-digest-sec-head');
    h.append(el('h3', title, 'bw-digest-h'));
    if (rightText) h.append(el('span', rightText, 'bw-tag'));
    return h;
  };

  async function load(): Promise<void> {
    btnRefresh.disabled = true;
    try {
      const d = await ctx.invoke<DigestSnapshot>('digest', [{ days }]);
      body.textContent = '';

      // 1. 四张核心指标卡
      const grid = el('div', null, 'bw-stat-grid');
      const totalLikes = d.engage.likeVideo + d.engage.likeComment;
      const totalEngage = totalLikes + d.engage.favVideo + d.engage.coinVideo;
      grid.append(
        statCard({
          tone: 'accent',
          eyebrow: '自主闲逛',
          badge: `读片 ${d.roams.videosRead}`,
          value: String(d.roams.rounds),
          unit: '轮',
          sub: `完成 ${d.roams.finished} 轮 · 探索不重复作品 ${d.roams.videosRead} 条`,
        }),
        statCard({
          tone: 'good',
          eyebrow: '评论交流',
          badge: `回复 ${d.comments.replies}`,
          value: String(d.comments.total),
          unit: '条',
          sub: `通知回复 ${d.comments.replies} · 主动发言 ${d.comments.proactive}`,
        }),
        statCard({
          tone: 'warn',
          eyebrow: '轻互动',
          badge: d.engage.coinVideo ? `投币 ${d.engage.coinVideo}` : `收藏 ${d.engage.favVideo}`,
          value: String(totalEngage),
          unit: '次',
          sub: `赞 ${totalLikes}（视频 ${d.engage.likeVideo} / 评 ${d.engage.likeComment}）· 藏 ${d.engage.favVideo} · 币 ${d.engage.coinVideo}`,
        }),
        statCard({
          tone: 'rose',
          eyebrow: '一起陪看',
          badge: `名场面 ${d.watch.snaps}`,
          value: String(d.watch.totalMinutes),
          unit: '分',
          sub: `共 ${d.watch.sessions} 场陪看 · 收藏名场面 ${d.watch.snaps} 张`,
        }),
      );
      body.append(grid);

      // 2. 中部双栏：左「常看 UP 主 & 轻互动构成」，右「待看小本本」
      const two = el('div', null, 'bw-digest-two');

      // 2a. 常看 UP 主 + 轻互动占比条
      const upSec = el('section', null, 'bw-digest-sec');
      upSec.append(secHead('常看 UP 主', d.topAuthors.length ? `Top ${d.topAuthors.length}` : '暂无'));
      if (!d.topAuthors.length) {
        upSec.append(el('div', '这段时间里还没有足够的作品记录，多逛几轮就会长出偏好榜。', 'bw-digest-empty'));
      } else {
        const maxCount = Math.max(1, ...d.topAuthors.map((a) => a.count));
        const upList = el('div', null, 'bw-up-list');
        d.topAuthors.forEach((a, idx) => {
          const item = el('div', null, 'bw-up-item');
          const row = el('div', null, 'bw-up-row');
          const left = el('div', null, 'bw-up-name');
          const rank = el('span', String(idx + 1), idx < 3 ? 'bw-up-rank is-top' : 'bw-up-rank');
          left.append(rank, el('span', a.name));
          row.append(left, el('span', `${a.count} 次`, 'bw-up-cnt'));
          const track = el('div', null, 'bw-up-track');
          const fill = el('div', null, 'bw-up-fill');
          fill.style.width = `${Math.max(12, Math.round((a.count / maxCount) * 100))}%`;
          track.append(fill);
          item.append(row, track);
          upList.append(item);
        });
        upSec.append(upList);
      }

      if (totalEngage > 0) {
        const mix = el('div', null, 'bw-engage-mix');
        mix.append(el('div', '轻互动分布', 'bw-mix-title'));
        const bar = el('div', null, 'bw-mix-bar');
        const segs: Array<[string, number, string]> = [
          ['like', totalLikes, `点赞 ${totalLikes}`],
          ['fav', d.engage.favVideo, `收藏 ${d.engage.favVideo}`],
          ['coin', d.engage.coinVideo, `投币 ${d.engage.coinVideo}`],
        ];
        const legend = el('div', null, 'bw-mix-legend');
        for (const [k, n, label] of segs) {
          if (n <= 0) continue;
          const part = el('span', null, `bw-mix-seg is-${k}`);
          part.style.flexGrow = String(n);
          part.title = label;
          bar.append(part);
          const leg = el('span', null, 'bw-mix-item');
          leg.append(el('i', null, `bw-mix-dot is-${k}`), el('span', label));
          legend.append(leg);
        }
        mix.append(bar, legend);
        upSec.append(mix);
      }
      two.append(upSec);

      // 2b. 待看小本本
      const wlSec = el('section', null, 'bw-digest-sec');
      const wlHead = el('div', null, 'bw-digest-sec-head');
      wlHead.append(el('h3', '待看小本本', 'bw-digest-h'));
      const wlBadges = el('div', null, 'bw-tags');
      wlBadges.append(tag(`待看 ${d.watchlist.todo}`, 'pending'), tag(`已看 ${d.watchlist.done}`, 'sent'));
      wlHead.append(wlBadges);
      wlSec.append(wlHead);

      if (!d.watchlist.items.length) {
        wlSec.append(
          el('div', '小本本还是空的。没看完的长视频或想追的系列，她会随手记在这里。', 'bw-digest-empty'),
        );
      } else {
        const list = el('div', null, 'bw-wl-list');
        for (const it of d.watchlist.items) {
          const isDone = it.status === 'done';
          const row = el('div', null, isDone ? 'bw-wl-row is-done' : 'bw-wl-row');
          const top = el('div', null, 'bw-wl-top');
          const titleWrap = el('div', null, 'bw-wl-title-wrap');
          titleWrap.append(tag(isDone ? '已看' : '待看', isDone ? 'sent' : 'pending'));
          const link = el('a', it.title || it.bvid, 'bw-wl-link') as HTMLAnchorElement;
          link.href = `https://www.bilibili.com/video/${it.bvid}/`;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          titleWrap.append(link);

          const del = el('button', '移除', 'bw-wl-del') as HTMLButtonElement;
          del.title = '从小本本移除';
          del.addEventListener('click', () => {
            void ctx.invoke('watchlist-remove', [{ id: it.id }]).then(() => void load());
          });
          top.append(titleWrap, del);
          row.append(top);

          const metaBits: string[] = [];
          if (it.author) metaBits.push(it.author);
          if (it.part && it.part > 1) metaBits.push(`P${it.part}${it.totalParts ? `/${it.totalParts}` : ''}`);
          if (it.season) metaBits.push(`合集 ${it.season.index}/${it.season.total}`);
          if (it.atSec && it.atSec > 0) {
            metaBits.push(`看到 ${Math.floor(it.atSec / 60)}:${String(it.atSec % 60).padStart(2, '0')}`);
          }
          if (metaBits.length) {
            const metaRow = el('div', null, 'bw-wl-meta');
            for (const b of metaBits) metaRow.append(el('span', b, 'bw-tag'));
            row.append(metaRow);
          }
          if (it.note) {
            row.append(el('div', it.note, 'bw-wl-note'));
          }
          list.append(row);
        }
        wlSec.append(list);
      }
      two.append(wlSec);
      body.append(two);

      // 3. 底栏：名场面精选画廊
      const snapSec = el('section', null, 'bw-digest-sec');
      snapSec.append(secHead('名场面精选', `${d.recentSnaps.length} 张`));
      if (!d.recentSnaps.length) {
        snapSec.append(
          el('div', '还没有名场面抓拍。陪看遇到高能瞬间时喊她抓拍一张，就会收进这里。', 'bw-digest-empty'),
        );
      } else {
        const sGrid = el('div', null, 'bw-snap-grid');
        for (const s of d.recentSnaps) {
          const cell = el('button', null, 'bw-thumb bw-thumb-snap bw-snap-card') as HTMLButtonElement;
          const cap = s.caption ? `${s.label} — ${s.caption} · ${when(s.at)}` : `${s.label} · ${when(s.at)}`;
          cell.title = cap;
          cell.append(el('span', '名场面', 'bw-thumb-badge'));
          const foot = el('div', null, 'bw-snap-foot');
          foot.append(el('span', s.caption ? short(s.caption, 40) : s.label, 'bw-snap-cap'));
          foot.append(el('span', when(s.at), 'bw-snap-time'));
          cell.append(foot);
          cell.addEventListener('click', () => void openImage(ctx, s.id, cap));
          void ctx.invoke<{ dataUrl?: string }>('gallery-image', [{ id: s.id }]).then((img) => {
            if (!img?.dataUrl) return;
            const im = document.createElement('img');
            im.src = img.dataUrl;
            im.alt = cap;
            cell.prepend(im);
          });
          sGrid.append(cell);
        }
        snapSec.append(sGrid);
      }
      body.append(snapSec);
    } catch (error) {
      body.textContent = '';
      body.append(el('div', `读取冲浪小结失败：${(error as Error).message}`, 'bw-empty'));
    } finally {
      btnRefresh.disabled = false;
    }
  }

  void load();
  ctx.interval(() => void load(), 60_000);
}

export default {
  panels: {
    desk: { mount: mountDesk },
    settings: { mount: mountSettings },
    roams: { mount: mountRoams },
    watches: { mount: mountWatches },
    digest: { mount: mountDigest },
  },
};
