/**
 * tools.ts — 本插件的工具契约（**不含 handler**）。
 *
 * 拆出来的理由和以前一样：市场只读 `describe.json`，不执行代码。声明必须和
 * 模型真正看到的一致，所以这里只有契约，handler 在 `world.ts`。
 *
 * ## 命名
 *
 * `video_*` 保持和 `cortico-world-video-reader` 一致 —— 引擎生成的清单文本里
 * 硬编码了 `video_zoom({ video, cellId: 7 })` 这种句子，改名会让提示指向不存在的工具。
 *
 * `bili_*` 是社交面。命名避开其它插件常用的 `socialmedia_*`，装在一起也不会互相覆盖。
 */

import type { ToolDef } from 'cortico/core/types.ts';
import type { BiliWatchConfig } from './config.ts';

const video = {
  type: 'string',
  description: 'BV/av, URL, b23.tv, ep/ss, or local path.',
} as const;

const part = {
  type: 'integer',
  minimum: 1,
  description: 'Part (分P), default 1.',
} as const;

const roamId = {
  type: 'string',
  description: 'Current roamId (required while roaming).',
} as const;

const target = {
  type: 'object',
  additionalProperties: false,
  properties: {
    oid: { type: 'string', description: 'Video aid/BV/URL, or dynamic numeric id.' },
    type: { type: 'integer', enum: [1, 11, 17] },
    root: { type: 'string', description: 'Root comment id, or "0".' },
    parent: { type: 'string', description: 'Parent comment id, or "0".' },
  },
  required: ['oid', 'type', 'root', 'parent'],
} as const;

/* ------------------------------------------------------------------ 视频阅读 */

const readTools = [
  {
    name: 'video_probe',
    tags: ['read'],
    description:
      'Inspect video details, numeric aid, parts, subtitles, audio kind, and AI summary without downloading or image tokens. Pass subtitles=true to include subtitle text.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        video,
        part,
        subtitles: { type: 'boolean', description: 'Include subtitle text lines.' },
        roamId,
      },
      required: ['video'],
    },
  },
  {
    name: 'video_storyboard',
    tags: ['read'],
    description:
      'Extract numbered shot cells (images + timestamped subtitles) to observe a video. For long videos, page sequentially with from + segment and follow "next: from=...". Use video_zoom({ video, cellId }) for close-ups, or cellRange:[n,n] + textOnly:true to read one cell in full.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        video,
        part,
        from: { type: 'number', description: 'Start sec (default 0).' },
        to: { type: 'number', description: 'End sec (omit to use segment).' },
        segment: { type: 'integer', minimum: 30, maximum: 3600, description: 'Window sec when from is set (e.g. 300).' },
        detail: { type: 'string', enum: ['low', 'med', 'high'], description: 'Subtitle chars/cell (default med).' },
        maxFrames: { type: 'integer', minimum: 0, description: 'Max frames (0=auto; ~36-40 usually enough).' },
        maxSheets: { type: 'integer', minimum: 0, maximum: 64, description: 'Max images to return.' },
        strategy: { type: 'string', enum: ['full', 'standard', 'compact', 'skim', 'brief'], description: 'Cell density (default compact).' },
        textOnly: { type: 'boolean', description: 'Text index only, no images.' },
        cellRange: { type: 'array', items: { type: 'integer' }, description: '1-based [first, last] cells for text index.' },
        roamId,
      },
      required: ['video'],
    },
  },
  {
    name: 'video_zoom',
    tags: ['read'],
    description: 'Re-read one cell (by cellId) or a short from/to window at higher resolution for faces or on-screen text.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        video,
        part,
        cellId: { type: 'integer', minimum: 1, description: 'Cell number from last video_storyboard.' },
        from: { type: 'number', description: 'Start sec (if no cellId).' },
        to: { type: 'number', description: 'End sec (if no cellId).' },
        maxFrames: { type: 'integer', minimum: 0, maximum: 48, description: 'Frame count (default 9).' },
        strategy: { type: 'string', enum: ['full', 'standard', 'compact', 'skim', 'brief'] },
        detail: { type: 'string', enum: ['low', 'med', 'high'] },
        roamId,
      },
      required: ['video'],
    },
  },
  {
    name: 'video_locate',
    tags: ['read'],
    description: 'Search transcript for where a phrase is spoken. Text only, zero image tokens.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        video,
        part,
        query: { type: 'string', description: 'Phrase to find.' },
        from: { type: 'number', description: 'Min sec.' },
        to: { type: 'number', description: 'Max sec.' },
        max: { type: 'number', description: 'Max matches, 1-20 (default 5).' },
      },
      required: ['video', 'query'],
    },
  },
  {
    name: 'video_subtitles',
    tags: ['read'],
    description: 'Stack burned-in hard subtitles into one tall image (for PV/lyrics with no subtitle track; refuses if track exists).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        video,
        part,
        from: { type: 'number', description: 'Start sec.' },
        to: { type: 'number', description: 'End sec.' },
        maxStrips: { type: 'integer', minimum: 1, maximum: 40, description: 'Max strips (default 24).' },
        stepSec: { type: 'number', description: 'Step sec (default 3).' },
        band: { type: 'array', items: { type: 'number' }, description: 'Crop [y0, y1] fraction (default [0.82, 0.98]).' },
        roamId,
      },
      required: ['video'],
    },
  },
];

/* ------------------------------------------------------------------ 社交 */

const socialTools = [
  {
    name: 'bili_comments',
    tags: ['read'],
    description:
      'Read comments or a thread. Top-level paging requires cursor (from nextCursor); thread paging (root!="0") uses page. Reuse returned target to reply.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target,
        page: { type: 'integer', minimum: 1, maximum: 500, description: 'Thread page (root!="0").' },
        cursor: { type: 'string', maxLength: 4000, description: 'Top-level nextCursor.' },
        roamId,
      },
      required: ['target'],
    },
  },
  {
    name: 'bili_prepare',
    tags: ['read', 'write'],
    description:
      'Prepare a public reply (context, voice advice, briefId) without sending. action=get loads a saved brief. Set recommend=true to prepare a video recommendation @-ing the operator (no @ in draft).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['prepare', 'get'] },
        target,
        inboxId: { type: 'string', description: 'Notification id (instead of raw target).' },
        briefId: { type: 'string', maxLength: 80, description: 'For action=get.' },
        roamId,
        purpose: { type: 'string', maxLength: 160, description: 'Short public intent.' },
        draft: { type: 'string', maxLength: 1000, description: 'Draft reply text.' },
        mentionFocus: { type: 'boolean', description: '@ bound focus owner (requires allowMentions + api).' },
        recommend: { type: 'boolean', description: 'Recommend video to operator (separate quota, api only).' },
      },
      required: ['action'],
    },
  },
  {
    name: 'bili_publish',
    tags: ['speak'],
    description:
      'Publish a public comment or video recommendation. Pass briefId from bili_prepare (omit target/requestId; re-prepare if text changes), or inboxId, or target + stable requestId for bare comments. Never repost unless delivery is rejected.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target,
        inboxId: { type: 'string', description: 'Notification id.' },
        briefId: { type: 'string', maxLength: 80, description: 'From bili_prepare.' },
        requestId: { type: 'string', maxLength: 180, description: 'Stable idempotency key (omit when briefId is given).' },
        text: { type: 'string', minLength: 1, maxLength: 1000 },
        mentionFocus: { type: 'boolean' },
        recommend: { type: 'boolean', description: 'Publish a recommend brief (auto-detected from briefId).' },
        retryRejected: { type: 'boolean', description: 'Retry a rejected attempt only.' },
        overrideJudgment: { type: 'boolean', description: 'Override a verified false-positive local keyword warning.' },
        roamId,
      },
      required: ['text'],
    },
  },
  {
    name: 'bili_inbox',
    tags: ['read', 'write'],
    description: 'Manage notifications & send receipts: list/get, handled (skip with reason), defer (minutes), verify (recheck visibility, never reposts).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'handled', 'defer', 'verify'] },
        id: { type: 'string', description: 'Inbox or send record id.' },
        reason: { type: 'string', maxLength: 500, description: 'For handled.' },
        minutes: { type: 'integer', minimum: 1, maximum: 1440, description: 'For defer (default 30).' },
        status: { type: 'string', enum: ['pending', 'handled', 'all'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['action'],
    },
  },
  {
    name: 'bili_roam',
    tags: ['read', 'write'],
    description:
      'Autonomous roaming control (status/begin/finish/skip) and local history lookup (history/video, on-demand only—never prefetch). Pass id + summary on finish/skip; action=video checks one BV/av or lists recent videos.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['status', 'begin', 'finish', 'skip', 'history', 'video'] },
        id: { type: 'string', maxLength: 80, description: 'roamId.' },
        summary: { type: 'string', maxLength: 1000, description: 'For finish/skip.' },
        limit: { type: 'integer', minimum: 1, maximum: 40, description: 'For history (def 5) or video list (def 15).' },
        video: { type: 'string', maxLength: 200, description: 'For action=video: BV/av/URL/aid.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'bili_dynamic',
    tags: ['read', 'write'],
    description:
      'Read dynamics (list scope=focus|feed, read, cached, posts) or publish a text-only dynamic via prepare -> publish(draftId). Autonomous offers require offerId.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'cached', 'prepare', 'publish', 'posts'] },
        scope: { type: 'string', enum: ['focus', 'feed'] },
        dynamic: { type: 'string', maxLength: 240, description: 'Dynamic URL or id.' },
        text: { type: 'string', maxLength: 500, description: 'For prepare.' },
        draftId: { type: 'string', maxLength: 80, description: 'For publish.' },
        offerId: { type: 'string', maxLength: 80, description: 'For autonomous prepare.' },
        mentionFocus: { type: 'boolean', description: '@ focus owner on prepare.' },
        limit: { type: 'integer', minimum: 1, maximum: 5 },
      },
      required: ['action'],
    },
  },
  {
    name: 'bili_dm',
    tags: ['read', 'write'],
    description: 'Bilibili DMs: list conversations, read messages, or send (<=300 chars). Never reply to system notices; trusted UIDs have no daily cap.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'send'] },
        talkerId: { type: 'string', maxLength: 20, description: 'Partner UID.' },
        text: { type: 'string', maxLength: 300, description: 'For send.' },
        size: { type: 'integer', minimum: 1, maximum: 50, description: 'For read (default 20).' },
      },
      required: ['action'],
    },
  },
  {
    name: 'bili_watch',
    tags: ['read', 'write'],
    description:
      'Operator-initiated co-watching window (receives ~30s frames + subtitles + danmaku). open accepts BV/av/short link/ep/ss/live:<roomId>; play/pause/seek control VOD; look grabs now; snap bookmarks with caption; exit closes (include summary).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['status', 'open', 'play', 'pause', 'seek', 'look', 'snap', 'quality', 'exit'] },
        video: { type: 'string', maxLength: 240, description: 'For open: video/ep/ss or live:<roomId>.' },
        from: { type: 'number', description: 'For play (sec).' },
        to: { type: 'number', description: 'For seek (sec).' },
        set: { type: 'string', maxLength: 20, description: 'For quality.' },
        caption: { type: 'string', maxLength: 160, description: 'For snap.' },
        summary: { type: 'string', maxLength: 600, description: 'For exit: one-line recap.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'bili_status',
    tags: ['read', 'snapshot'],
    description:
      'Read-only status: login, pending, quotas, roaming, dynamics, cooldown. Optional focus=status|refresh checks/refreshes special-focus works; recommend=true checks operator recommendation quota and liked list.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        focus: { type: 'string', enum: ['status', 'refresh'], description: 'Check or refresh special-focus account.' },
        recommend: { type: 'boolean', description: 'Check recommendation quota, wait sec, and liked list.' },
      },
    },
  },
  {
    name: 'bili_discover',
    tags: ['read'],
    description:
      'Find videos: search (keyword query, videos only), feed, popular, related (video), toview, fav_folders (mid or "owner"), fav_videos (mediaId), owner_history (private—never mention publicly).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['search', 'feed', 'popular', 'related', 'toview', 'fav_folders', 'fav_videos', 'owner_history'],
        },
        query: { type: 'string', maxLength: 120, description: 'For search.' },
        video: { type: 'string', maxLength: 240, description: 'For related.' },
        mid: { type: 'string', maxLength: 32, description: 'For fav_folders: UID, "owner", or omit.' },
        mediaId: { type: 'string', maxLength: 32, description: 'For fav_videos.' },
        page: { type: 'integer', minimum: 1, maximum: 50 },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
        roamId,
      },
      required: ['action'],
    },
  },
  {
    name: 'bili_react',
    tags: ['read', 'write'],
    description: 'Lightweight reactions (deduplicated, opt-in): status, like_video, fav_video, coin_video (1 coin), like_comment.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'like_video', 'fav_video', 'coin_video', 'like_comment'],
        },
        video: { type: 'string', maxLength: 240, description: 'For like/fav/coin_video.' },
        mediaId: { type: 'string', maxLength: 32, description: 'Optional folder for fav_video.' },
        withLike: { type: 'boolean', description: 'For coin_video (default true).' },
        target: {
          type: 'object',
          additionalProperties: false,
          description: 'For like_comment.',
          properties: {
            oid: { type: 'string' },
            type: { type: 'integer', enum: [1, 11, 17] },
            rpid: { type: 'string' },
          },
          required: ['oid', 'type', 'rpid'],
        },
        title: { type: 'string', maxLength: 160 },
        roamId,
      },
      required: ['action'],
    },
  },
  {
    name: 'bili_watchlist',
    tags: ['read', 'write'],
    description: 'Local watch-later notebook (list/add/done/remove; on-demand only). done reports next part/episode; follow=true saves it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'done', 'remove'] },
        filter: { type: 'string', enum: ['todo', 'done', 'all'] },
        video: { type: 'string', maxLength: 240, description: 'BV/av/URL or item id.' },
        title: { type: 'string', maxLength: 160 },
        author: { type: 'string', maxLength: 80 },
        part: { type: 'integer', minimum: 1 },
        atSec: { type: 'number', minimum: 0, description: 'Resume sec.' },
        note: { type: 'string', maxLength: 240 },
        follow: { type: 'boolean', description: 'For done: save next part/episode.' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['action'],
    },
  },
];

export const BILI_WATCH_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  ...readTools,
  ...socialTools,
] as ReadonlyArray<Omit<ToolDef, 'handler'>>;

/**
 * 按当前配置开关与本地状态决定这一轮要暴露给模型的工具集合。
 * 关掉的功能模块直接隐藏对应工具，由 Cortico 主循环通过 toolSignature 实时热更新，省去无效上下文。
 */
export function activeToolNames(
  cfg: BiliWatchConfig,
  state: { hasRoamHistory?: boolean; hasPendingInbox?: boolean } = {},
): Set<string> {
  const names = new Set<string>([
    'video_probe',
    'video_storyboard',
    'video_zoom',
    'video_locate',
    'video_subtitles',
    'bili_comments',
    'bili_dm',
    'bili_watch',
    'bili_status',
    'bili_discover',
    'bili_watchlist',
  ]);
  if (cfg.posting.enabled) {
    names.add('bili_prepare');
    names.add('bili_publish');
  }
  if (cfg.monitor.enabled || cfg.posting.enabled || state.hasPendingInbox) {
    names.add('bili_inbox');
  }
  if (cfg.roaming.enabled || state.hasRoamHistory) {
    names.add('bili_roam');
  }
  if (cfg.dynamics.enabled) {
    names.add('bili_dynamic');
  }
  if (cfg.engage.enabled) {
    names.add('bili_react');
  }
  return names;
}

/** 给人看的一句话（describe.json 的 summary 用它）。 */
export const TOOL_SUMMARY: Record<string, { zh: string; en: string }> = {
  video_probe: { zh: '只读视频详情、aid、字幕、音频类型与 AI 总结，不下载、不出图。', en: 'Reads video details, aid, subtitles, audio kind, and AI summary without downloading.' },
  video_storyboard: { zh: '把一段视频压成带时间戳的分镜图，附逐格台词。', en: 'Compresses a video into a timestamped storyboard.' },
  video_zoom: { zh: '对某一格近距离重看。', en: 'Re-reads one cell at higher resolution.' },
  video_locate: { zh: '纯文本定位台词在第几秒。', en: 'Text-only: where a phrase is spoken.' },
  video_subtitles: { zh: '把烧死在画面里的字幕拼成一张长图。', en: 'Stacks burned-in subtitles into one tall image.' },
  bili_comments: { zh: '读评论与楼中楼（游标分页）。', en: 'Reads comments and threads.' },
  bili_prepare: { zh: '发评或推荐给主人前读上下文、拿建议、生成凭据。', en: 'Prepares a reply or operator recommendation with context and briefId.' },
  bili_publish: { zh: '发评论或推荐给主人（四层防重 + 可见性核验）。', en: 'Publishes a comment or recommendation with idempotency and visibility checks.' },
  bili_inbox: { zh: '处理通知待办与发送回执。', en: 'Handles notifications and send receipts.' },
  bili_roam: { zh: '闲逛的限额、开始、结束与本地记录查询。', en: 'Roaming limits, begin/finish, and local history lookup.' },
  bili_dm: { zh: 'B站私信：看会话、读对话、回一条。', en: 'Bilibili DMs: list, read, reply.' },
  bili_watch: { zh: '陪看：开关窗口、控制播放、立刻取景。', en: 'Watch-together: window, playback, on-demand frame.' },
  bili_dynamic: { zh: '读/发 B 站动态。', en: 'Reads or publishes Bilibili dynamics.' },
  bili_status: { zh: '读连接状态、额度、特别关注与推荐清单。', en: 'Reads connection state, quotas, special-focus works, and recommendation status.' },
  bili_discover: { zh: '搜视频或刷首页推荐、热门榜、相关推荐、稍后再看与收藏夹。', en: 'Searches or discovers feed, popular, related videos, Watch Later, and favorites.' },
  bili_react: { zh: '轻互动：给视频点赞/收藏/投1币，或给评论点赞（带独立额度与防重）。', en: 'Lightweight reactions: like/favorite/coin videos or like comments with quotas and dedupe.' },
  bili_watchlist: { zh: '自己的待看小本本：记下想看或没看完的视频与进度，下次续追。', en: 'Personal local watch-later notebook with resume progress.' },
};

/** 我们发出的事件（给 describe.json 用，也是运行时真实推送的类型）。 */
export const EVENT_TYPES = [
  {
    type: 'bili.inbox',
    description: {
      zh: '有人在评论或动态里回复 / @ 了你，或特别关注有了新作品。',
      en: 'Someone replied to or mentioned you, or a focus account posted.',
    },
  },
  {
    type: 'bili.roam',
    description: { zh: '给了一个闲逛机会，带 roamId 与限额。', en: 'A roaming opportunity with an id and limits.' },
  },
  {
    type: 'bili.dynamic',
    description: {
      zh: '给了一个可放弃的主动发动态机会，带 offerId。',
      en: 'A skippable autonomous dynamic opportunity with an offer id.',
    },
  },
  {
    type: 'bili.watch',
    description: {
      zh: '陪看观察帧：拼图画面 + 进度 + 字幕 + 弹幕。主人和鱼看同一个窗口。',
      en: 'A watch-together observation frame: grid picture + progress + subtitles + danmaku.',
    },
  },
  {
    type: 'bili.dm',
    description: {
      zh: '收到 B 站私信（真人；系统通知不推）。先读对话再决定回不回。',
      en: 'A Bilibili direct message from a real person; system notices are not pushed.',
    },
  },
  {
    type: 'bili.live',
    description: {
      zh: '关注的 B 站主播开播提醒（含直播间标题、分区与链接，同一场不重推）。',
      en: 'A followed Bilibili streamer went live (deduplicated per live session).',
    },
  },
  {
    type: 'bili.state',
    description: { zh: '登录、浏览器或播放状态变化。', en: 'Login, browser or playback state changed.' },
  },
] as const;
