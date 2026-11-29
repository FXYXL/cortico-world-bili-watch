/**
 * core/engage.ts — 轻量互动写接口：视频点赞 / 投币 / 收藏、评论点赞。
 *
 * 全部写请求走 `BiliClient.api`（强制已登录 + `csrf = bili_jct` + 补齐 buvid + 具体视频页 Referer），
 * 仅做最小原子操作，额度、开关与本地防重由上层 `World` / `SocialStore` 把关。
 */

import { type BiliClient, numericId } from './client.ts';
import { fetchFavFolders } from './discover.ts';
import { BiliError } from './types.ts';

function requireCsrf(client: BiliClient): string {
  if (!client.loggedIn) throw new BiliError('尚未登录，无法点赞/收藏/投币。请先在面板扫码。', 'auth');
  const csrf = client.cookieField('bili_jct');
  if (!csrf) throw new BiliError('登录凭据缺少 bili_jct，请重新扫码登录。', 'auth');
  return csrf;
}

/** 构造具体视频播放页 Referer（B 站投币/三连接口对 Referer 校验比点赞更严格）。 */
function videoReferer(aid: string, bvid?: string): string {
  const cleanBv = bvid && /^BV[0-9A-Za-z]{10}$/.test(bvid) ? bvid : '';
  return cleanBv
    ? `https://www.bilibili.com/video/${cleanBv}/`
    : `https://www.bilibili.com/video/av${aid}/`;
}

/** 给视频点赞（`like=1`）。B 站返回 65006 代表已赞过，视为幂等成功。 */
export async function likeVideo(
  client: BiliClient,
  aid: string,
  signal?: AbortSignal,
  bvid?: string,
): Promise<{ already: boolean }> {
  const csrf = requireCsrf(client);
  const id = numericId(aid);
  await client.prepareSession(signal).catch(() => {});
  try {
    await client.api(
      '/x/web-interface/archive/like',
      {},
      signal,
      {
        referer: videoReferer(id, bvid),
        form: { aid: id, like: 1, csrf },
      },
    );
    return { already: false };
  } catch (e) {
    if (e instanceof BiliError && /65006/.test(e.message)) return { already: true };
    throw e;
  }
}

/**
 * 给视频投 1 枚硬币（单次固定 `multiply=1`，绝不一次投多币）。
 *
 * 补齐 buvid、具体视频页 Referer 与网页端常规表单字段，尽量贴近真实网页投币；
 * B 站返回 34005 代表已投满，视为幂等返回；若返回 -403 则多半是账号侧触发风控，
 * 给出明确提示并避免模型反复重试。
 */
export async function coinVideo(
  client: BiliClient,
  aid: string,
  opts: { withLike?: boolean; bvid?: string; signal?: AbortSignal } = {},
): Promise<{ already: boolean }> {
  const csrf = requireCsrf(client);
  const id = numericId(aid);
  await client.prepareSession(opts.signal).catch(() => {});
  try {
    await client.api(
      '/x/web-interface/coin/add',
      {},
      opts.signal,
      {
        referer: videoReferer(id, opts.bvid),
        form: {
          aid: id,
          multiply: 1,
          select_like: opts.withLike ? 1 : 0,
          cross_domain: 'true',
          eab_x: 2,
          ramval: 0,
          source: 'web_normal',
          ga: 1,
          csrf,
        },
      },
    );
    return { already: false };
  } catch (e) {
    if (e instanceof BiliError && /34005/.test(e.message)) return { already: true };
    if (e instanceof BiliError && /-403/.test(e.message)) {
      throw new BiliError(
        '投币被 B 站风控拦截（-403 账号异常）：可能是账号近期异地/重新登录触发临时风控，' +
          '建议先在浏览器手动投一次币通过验证，不要连续重试。',
        'rate',
      );
    }
    throw e;
  }
}

/** 把视频加入收藏夹（未传 mediaId 时自动选默认收藏夹）。 */
export async function favVideo(
  client: BiliClient,
  aid: string,
  opts: { mediaId?: string; bvid?: string; signal?: AbortSignal } = {},
): Promise<{ mediaId: string; folderTitle?: string }> {
  const csrf = requireCsrf(client);
  const rid = numericId(aid);
  await client.prepareSession(opts.signal).catch(() => {});
  let mediaId = String(opts.mediaId ?? '').trim();
  let folderTitle: string | undefined;
  if (!mediaId) {
    const folders = await fetchFavFolders(client, { signal: opts.signal });
    const def = folders.find((f) => f.isDefault) ?? folders[0];
    if (!def) throw new BiliError('找不到默认收藏夹，请先在 B 站创建一个收藏夹。', 'invalid');
    mediaId = def.id;
    folderTitle = def.title;
  } else {
    mediaId = numericId(mediaId);
  }
  await client.api(
    '/x/v3/fav/resource/deal',
    {},
    opts.signal,
    {
      referer: videoReferer(rid, opts.bvid),
      form: {
        rid,
        type: 2,
        add_media_ids: mediaId,
        del_media_ids: '',
        platform: 'web',
        csrf,
      },
    },
  );
  return { mediaId, ...(folderTitle ? { folderTitle } : {}) };
}

/** 给一条评论点赞（`action=1`）。 */
export async function likeComment(
  client: BiliClient,
  target: { oid: string; type: 1 | 11 | 17; rpid: string },
  signal?: AbortSignal,
): Promise<void> {
  const csrf = requireCsrf(client);
  const oid = numericId(target.oid);
  const rpid = numericId(target.rpid);
  if (![1, 11, 17].includes(Number(target.type))) {
    throw new BiliError('评论类型仅支持视频(1)、动态(11/17)。', 'invalid');
  }
  await client.prepareSession(signal).catch(() => {});
  await client.api(
    '/x/v2/reply/action',
    {},
    signal,
    {
      referer: target.type === 1 ? videoReferer(oid) : `https://t.bilibili.com/${oid}`,
      form: {
        type: target.type,
        oid,
        rpid,
        action: 1,
        csrf,
      },
    },
  );
}
