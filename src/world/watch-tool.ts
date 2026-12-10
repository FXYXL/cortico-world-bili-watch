/**
 * world/watch-tool.ts — 陪看（bili_watch）：开窗、控制、取景、收尾落库，以及工具出图存进画集。
 *
 * 从 world.ts 拆出来的工具处理函数：第一个参数是 World 实例（原来的 `this`），
 * 行为与拆分前一致。World 的状态和依赖都还在 world.ts 里。
 */

import { randomUUID } from 'node:crypto';
import type { ToolOutcome } from 'cortico/core/types.ts';
import { isBiliInput } from '../core/client.ts';
import { getVideo, getSubtitles } from '../core/video.ts';
import type { WatchSession } from '../social/watchLog.ts';
import { clock } from '../read/probe-text.ts';
import type { BiliWatchWorld } from '../world.ts';
import { type Args } from './shared.ts';

/**
 * 收尾这一场陪看并落库。
 *
 * 三种结束方式都要收：`exit`（正常关窗）、`gone`（窗口/浏览器自己没了）、
 * `switch`（开着又 open 另一条 = 换片）。真机上 `gone` 才是常态 ——
 * 13:12 那次浏览器断开，exit 根本没调到，不收尾就永远停在"进行中"。
 *
 * @param frames 陪看层自己数的帧数；它比画集条数准（画集可能写失败）
 */
export function closeWatch(
  world: BiliWatchWorld,
  end: 'exit' | 'gone' | 'switch',
  summary?: string,
  frames?: number,
  /** 调用方先抓好的那一场（exit 时 browser.stop() 可能已经把它记成 gone 了）。 */
  only?: WatchSession,
): void {
  const w = only ?? world.currentWatch;
  if (!w) return;
  if (world.currentWatch?.id === w.id) world.currentWatch = null;
  const done: WatchSession = {
    ...w,
    endedAt: new Date().toISOString(),
    frames: Math.max(w.frames, Math.max(0, Math.round(Number(frames) || 0))),
    end,
    ...(summary?.trim() ? { summary: summary.trim().slice(0, 600) } : {}),
  };
  try {
    world.store.saveWatch(done);
  } catch (e) {
    world.log(`陪看记录落库失败：${(e as Error).message}`);
  }
}

/**
 * 工具交付的图也收进画集（分镜图、字幕长图）。
 *
 * 挂在**工具统一出口**上：`video_storyboard` / `video_subtitles` 都是"读完给图"，
 * 各自加一遍 hook 迟早漏一个。归属尽量从参数和当前闲逛轮次推：
 * 她闲逛时调的图，就归到那一轮，面板里点轮次能翻。
 */
export function recordToolImages(
  world: BiliWatchWorld,
  tool: string,
  args: Args,
  outcome: ToolOutcome,
): ToolOutcome {
  if (!outcome.blobs?.length) return outcome;
  // snap 由 watchTool 专职带 caption/frameAt 落库，避免重复入画集
  if (tool === 'bili_watch' && String(args.action ?? '') === 'snap') return outcome;
  try {
    const t = (args.target ?? {}) as { oid?: unknown };
    const oid = t.oid !== undefined && t.oid !== null ? String(t.oid) : undefined;
    // **不是** world.roaming.active —— Roaming 没有这个字段，活动轮次要经 status() 取
    const roamId =
      String(args.roamId ?? '').trim() || world.roaming.status().active?.id;
    const isWatchLook = tool === 'bili_watch';
    world.gallery.record(outcome.blobs, {
      kind: isWatchLook ? 'watch' : tool === 'video_subtitles' ? 'strip' : 'storyboard',
      tool,
      ...(oid ? { oid } : {}),
      ...(roamId ? { roamId } : {}),
      ...(isWatchLook && world.currentWatch ? { watchId: world.currentWatch.id, bvid: world.currentWatch.bvid, title: world.currentWatch.title } : {}),
    });
  } catch (e) {
    world.log(`画集记录失败：${(e as Error).message}`);
  }
  return outcome;
}

/**
 * 陪看（一起看）：主人发起——开一个**看得见的**浏览器窗口，鱼看同一个画面，
 * 观察帧（拼图+字幕+弹幕）定时推给她。工具只做控制与取景，观察循环在 CoWatch。
 */
export async function watchTool(
  world: BiliWatchWorld,
  args: Args,
  callCtx: { signal?: AbortSignal },
): Promise<ToolOutcome> {
  const cfg = world.cfg();
  if (!cfg.watch.enabled) throw new Error('陪看没开（配置页「陪看」开关）。');
  const action = String(args.action ?? 'status');

  if (action === 'status') {
    const s = await world.coWatch.detailedStatus();
    return {
      text: JSON.stringify({
        ...s,
        提示: s.state === 'off'
          ? '窗口没开。主人说「陪我看xxx」时用 open。'
          : s.autoPaused
            ? '观察已自动暂停（看太久了），窗口还开着；要继续 play，结束 exit。'
            : '观察帧会定时推过来；主人喊你看画面用 look。',
      }),
    };
  }

  if (action === 'open') {
    const rawInput = String(args.video ?? '').trim();
    if (!rawInput) throw new Error('action=open 需要 video（BV 号、短链或链接）。');
    const input = isBiliInput(rawInput)
      ? await world.client.resolveVideoInput(rawInput, callCtx.signal)
      : rawInput;
    // 已经开着又 open 一次 = 换片：先把上一场收尾，别把两场记成一场
    if (world.currentWatch) closeWatch(world, 'switch');
    const r = await world.coWatch.open(input);
    let info: { bvid?: string; title?: string } | null = null;
    if (!r.isLive) {
      // 点播字幕走 HTTP（复用 getSubtitles），灌给陪看层给观察帧用
      try {
        info = (await world.coWatch.detailedStatus()).video;
        await loadWatchSubtitles(world, info, callCtx.signal);
      } catch {
        /* 字幕失败不影响陪看 */
      }
    }
    // 先落一条"进行中"：窗口意外断开时，exit 根本调不到，靠的就是这条
    const watch: WatchSession = {
      id: randomUUID(),
      title: r.isLive
        ? `[直播] ${r.title || `直播间 ${r.roomId ?? ''}`}`
        : r.title || info?.title || '视频',
      ...(info?.bvid ? { bvid: info.bvid } : {}),
      duration: r.duration,
      startedAt: new Date().toISOString(),
      frames: 0,
      end: 'open',
    };
    world.currentWatch = watch;
    world.store.saveWatch(watch);
    return {
      text: r.isLive
        ? `直播陪看窗口已打开：${r.title ? `《${r.title}》` : '直播间'}${r.uname ? ` — ${r.uname}` : ''}（房间 ${r.roomId ?? ''}）。` +
          '观察帧每 ' + cfg.watch.observeIntervalSec + ' 秒推一次（带实时直播弹幕）。' +
          '聊你们都看得见的部分，精彩瞬间可 snap 抓拍；直播不支持 seek，结束用 exit。'
        : `窗口已打开：${r.title ? `《${r.title}》` : '视频'}（${clock(r.duration)}）。` +
          '观察帧每 ' + cfg.watch.observeIntervalSec + ' 秒推一次。主人和你看的是同一个画面——' +
          '聊你们都看得见的部分，别装作看了全片。结束用 exit。',
    };
  }

  if (action === 'play' || action === 'pause' || action === 'seek') {
    if (action === 'seek') {
      const to = Number(args.to);
      if (!Number.isFinite(to) || to < 0) throw new Error('action=seek 需要 to（秒）。');
      await world.coWatch.seek(to);
      return { text: `已跳到 ${clock(to)}。` };
    }
    if (action === 'play') await world.coWatch.play(Number(args.from) || undefined);
    else await world.coWatch.pause();
    return { text: action === 'play' ? '已播放。' : '已暂停。' };
  }

  if (action === 'look') {
    return await world.coWatch.look();
  }

  if (action === 'snap') {
    const caption = args.caption ? String(args.caption).trim() : undefined;
    const r = await world.coWatch.snap(caption);
    const label = `名场面 ${clock(r.frameAt)}${r.caption ? ` · ${r.caption.slice(0, 36)}` : ''}`;
    world.gallery.record(r.blobs, {
      kind: 'snap',
      tool: 'bili_watch',
      label,
      ...(r.caption ? { caption: r.caption } : {}),
      frameAt: r.frameAt,
      ...(world.currentWatch ? { watchId: world.currentWatch.id } : {}),
      ...(r.bvid ? { bvid: r.bvid } : {}),
      ...(r.title ? { title: r.title } : {}),
    });
    return { text: r.text, blobs: r.blobs };
  }

  if (action === 'quality') {
    if (args.set) {
      const active = await world.coWatch.setQuality(String(args.set));
      return { text: `已切到 ${active.join(' / ')}。` };
    }
    const opts = await world.coWatch.listQuality();
    return { text: `画质：${opts.map((q) => `${q.label}${q.active ? '（当前）' : ''}`).join(' / ') || '（读不到菜单）'}` };
  }

  if (action === 'exit') {
    const summary = String(args.summary ?? '').trim();
    // **先把这一场抓在手里**：coWatch.exit() 里的 browser.stop() 会触发 onLost，
    // 那一下会把 currentWatch 清掉并记成 gone —— 之后再按 exit 收尾就找不到对象了，
    // 总结会白写（真机最容易踩的就是这种顺序）。
    const w = world.currentWatch;
    const r = await world.coWatch.exit();
    closeWatch(world, 'exit', summary, r.scenes, w ?? undefined);
    return {
      text:
        `窗口已关。这轮一起看了约 ${r.watchedMin} 分钟、${r.scenes} 个观察帧，` +
        (summary ? '总结也记下了。' : '这条记录已经存进陪看记录（没写总结）。') +
        (r.watchedMin >= 3 ? '跟主人说一声收尾（你看了什么、印象最深的是什么）。' : ''),
    };
  }

  throw new Error(`未知 action: ${action}`);
}

/**
 * 给陪看层灌字幕（观察帧里要附"这段在说什么"）。
 *
 * open 之后和**自动连播换台之后**都要调：陪看层自己不发 B 站请求，
 * 换台了不重拉就是新画面配旧字幕。
 */
export async function loadWatchSubtitles(
  world: BiliWatchWorld,
  video: { bvid?: string; p?: number } | null | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (!video?.bvid) return;
  try {
    const meta = await getVideo(world.client, video.bvid, video.p || 1, signal ?? world.controller.signal);
    const sub = await getSubtitles(world.client, meta, signal ?? world.controller.signal).catch(() => null);
    if (sub?.available) {
      world.coWatch.setSubtitles(
        sub.segments.map((s) => ({ from: s.from, to: s.to, content: s.text })),
        sub.langDoc,
        Boolean(sub.auto),
      );
    }
  } catch {
    /* 字幕失败不影响陪看 */
  }
}
