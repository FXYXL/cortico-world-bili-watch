import assert from 'node:assert/strict';
import test from 'node:test';

import { readComments } from '../src/core/comments.ts';
import type { CommentTarget } from '../src/core/types.ts';
import { replyContextTarget, selectReplyContext } from '../src/social/reply-context.ts';

const target: CommentTarget = {
  oid: '12345',
  type: 1,
  root: '100',
  parent: '102',
};

const reply = (id: string, text: string) => ({
  rpid: id,
  root: '100',
  mid: '900',
  member: { uname: `用户${id}` },
  content: { message: text },
});

test('reply preparation reads and summarizes the target thread, not unrelated top-level comments', async () => {
  let call: { path: string; params: Record<string, unknown> } | undefined;
  const root = {
    rpid: '100',
    root: '0',
    mid: '800',
    member: { uname: '楼主' },
    content: { message: '根评论' },
    replies: [reply('101', '前一条回复'), reply('102', '正在回复的这句'), reply('103', '后一条回复')],
  };
  const client = {
    api: async (path: string, params: Record<string, unknown>) => {
      call = { path, params };
      return { root, replies: root.replies, page: { count: 3 } };
    },
    wbi: async () => {
      throw new Error('楼中楼目标不应走顶层接口');
    },
  };

  const page = await readComments(client as any, replyContextTarget(target));
  const context = selectReplyContext(target, page, undefined, 4);

  assert.equal(call?.path, '/x/v2/reply/reply');
  assert.equal(call?.params.root, '100');
  assert.equal(context.parent?.id, '102');
  assert.equal(context.parent?.text, '正在回复的这句');
  assert.ok(context.nearby.some((item) => item.text === '根评论'));
  assert.ok(context.nearby.some((item) => item.text === '前一条回复'));
  assert.ok(context.nearby.some((item) => item.text === '后一条回复'));
});

test('roaming reply context can be capped without losing the exact parent', () => {
  const page = {
    page: 1,
    root: {
      id: '100', authorId: '800', author: '楼主', text: '根评论',
      target: { ...target, root: '100', parent: '100' },
      replies: [],
    },
    items: [
      { id: '101', authorId: '901', author: '甲', text: '前一条', target: { ...target, parent: '101' }, replies: [] },
      { id: '102', authorId: '902', author: '乙', text: '目标回复', target: { ...target }, replies: [] },
      { id: '103', authorId: '903', author: '丙', text: '后一条', target: { ...target, parent: '103' }, replies: [] },
    ],
  };
  const context = selectReplyContext(target, page as any, undefined, 2);

  assert.equal(context.parent?.id, '102');
  assert.equal(context.nearby.length, 2);
});

test('top-level targets stay on the video comment list and respect the requested cap', () => {
  const topLevel: CommentTarget = { oid: '12345', type: 1, root: '0', parent: '0' };
  assert.deepEqual(replyContextTarget(topLevel), topLevel);
  const page = {
    page: 1,
    items: [
      { id: '200', authorId: '', author: '甲', text: '评论一', target: topLevel, replies: [] },
      { id: '201', authorId: '', author: '乙', text: '评论二', target: topLevel, replies: [] },
    ],
  };
  assert.equal(selectReplyContext(topLevel, page as any, undefined, 1).nearby.length, 1);
});

test('repeated exact phrase in the same thread is counted without copying the reply chorus', () => {
  const phrase = '桌宠好不好看不在表情多在没人管的时候还活不活';
  const comments = [
    { id: '201', authorId: '1', author: '甲', text: `我就记住${phrase}这句。`, target, replies: [] },
    { id: '202', authorId: '2', author: '乙', text: `${phrase}，说得太准了。`, target, replies: [] },
    { id: '203', authorId: '3', author: '丙', text: `「${phrase}」就是桌宠的标准。`, target, replies: [] },
    { id: '204', authorId: '4', author: '丁', text: '我喜欢这个配色。', target, replies: [] },
  ];
  const parent = {
    id: '200', authorId: '9', author: '原作者', text: `作品里说：${phrase}。`, target, replies: [],
  };
  const page = { page: 1, root: parent, items: comments };
  const context = selectReplyContext({ ...target, parent: '200' }, page as any, parent as any, 2);

  assert.equal(context.chorus?.count, 3);
  assert.ok(context.chorus?.phrase.length >= 12);
  assert.equal(context.nearby.length, 0);
});
