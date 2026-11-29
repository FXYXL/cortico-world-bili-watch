import type { CommentPage } from '../core/comments.ts';
import type { CommentTarget, PublicComment } from '../core/types.ts';

/** `readComments` uses root to select a thread; parent is only needed for target validation. */
export function replyContextTarget(target: CommentTarget): CommentTarget {
  return target.root === '0' ? { ...target, parent: '0' } : { ...target, parent: target.root };
}

export interface ReplyContext {
  parent?: PublicComment;
  nearby: PublicComment[];
  /** A phrase shared by several replies in the same thread; never identifies who wrote them. */
  chorus?: { phrase: string; count: number };
}

function normalizedPhrase(text: string): string[] {
  return [...String(text ?? '').normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s@]/gu, '')];
}

function repeatedPhrase(parent: string, comments: readonly PublicComment[], parentId?: string) {
  const chars = normalizedPhrase(parent).slice(0, 240);
  if (chars.length < 12) return undefined;
  const texts = comments
    .filter((comment) => comment.id !== parentId)
    .map((comment) => normalizedPhrase(comment.text).join(''));
  if (texts.length < 3) return undefined;

  let best: { phrase: string; count: number } | undefined;
  const maxLength = Math.min(20, chars.length);
  const minLength = Math.min(12, maxLength);
  for (let length = minLength; length <= maxLength; length += 1) {
    for (let start = 0; start + length <= chars.length; start += 1) {
      const phrase = chars.slice(start, start + length).join('');
      const count = texts.reduce((sum, text) => sum + Number(text.includes(phrase)), 0);
      if (count >= 3 && (!best || count > best.count || (count === best.count && phrase.length > best.phrase.length))) {
        best = { phrase, count };
      }
    }
  }
  return best;
}

/**
 * Select a compact context around the actual reply target. Top-level targets get a few comments
 * from the video; replies get their root, the exact parent when present, and adjacent replies.
 */
export function selectReplyContext(
  target: CommentTarget,
  page: CommentPage,
  cachedParent?: PublicComment,
  maxNearby = 4,
): ReplyContext {
  const limit = Math.max(0, Math.min(6, Math.floor(maxNearby)));
  if (target.root === '0') {
    return {
      ...(cachedParent ? { parent: cachedParent } : {}),
      nearby: page.items.slice(0, limit),
    };
  }

  const root = page.root;
  const replies = new Map<string, PublicComment>();
  for (const comment of [...page.items, ...(root?.replies ?? [])]) {
    if (comment?.id) replies.set(comment.id, comment);
  }
  const exactParent = target.parent === root?.id ? root : replies.get(target.parent);
  const parent = exactParent ?? cachedParent;
  const chorus = parent
    ? repeatedPhrase(parent.text, [
        ...(root ? [root] : []),
        ...replies.values(),
      ], parent.id)
    : undefined;

  let surrounding: PublicComment[];
  if (exactParent?.id === root?.id) {
    surrounding = [...replies.values()];
  } else if (exactParent) {
    const ordered = [...replies.values()];
    const index = ordered.findIndex((comment) => comment.id === exactParent.id);
    surrounding = [
      ...(root ? [root] : []),
      ...(index > 0 ? [ordered[index - 1]] : []),
      ...(index >= 0 ? ordered.slice(index + 1, index + 3) : []),
      ...ordered.filter((comment) => comment.id !== exactParent.id),
    ];
  } else {
    surrounding = [...(root ? [root] : []), ...replies.values()];
  }

  const seen = new Set<string>();
  const nearby = surrounding.filter((comment) => {
    if (!comment?.id || comment.id === parent?.id || seen.has(comment.id)) return false;
    seen.add(comment.id);
    return true;
  });
  if (chorus) nearby.length = 0;
  return {
    ...(parent ? { parent } : {}),
    nearby: nearby.slice(0, limit),
    ...(chorus ? { chorus } : {}),
  };
}
