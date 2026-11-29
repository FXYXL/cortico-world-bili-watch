import assert from 'node:assert/strict';
import test from 'node:test';

import { planReply, sourceShape } from '../src/social/reply-plan.ts';

test('summary-like AI replies are treated as content, not a writing template', () => {
  const parent = '「真正难的不是安装，是三个月后还知道谁在管理」这句说得很准，所以插件多了以后最关键的是边界和回滚。';
  assert.equal(sourceShape(parent), 'summary');
  const plan = planReply(parent, [{ text: '这句说到点上，核心就是别让复杂度藏起来。' }], 'a', []);
  assert.equal(plan.mode, 'add');
  assert.equal(plan.suppressNearby, true);
  assert.match(plan.prompt, /不要再写/);
  assert.ok(plan.maxChars <= 140);
});

test('knowledge questions get a direct short answer plan', () => {
  const plan = planReply('请问这个报错要怎么解决，更新前端还是更新本体？', [], 'a', []);
  assert.equal(plan.mode, 'answer');
  assert.equal(plan.sourceShape, 'question');
  assert.match(plan.prompt, /直接回答/);
  assert.ok(plan.maxChars <= 180);
});

test('nearby replies stay separate from the target and cannot be treated as proof', () => {
  const plan = planReply(
    '请问摄像头首帧延迟为什么会高？',
    [{ text: '肯定是模型加载太慢了，所有人都这样。' }],
    'a',
    [],
  );
  assert.match(plan.prompt, /只回应指定对象/);
  assert.match(plan.prompt, /不把重复意见当事实依据/);
  assert.match(plan.prompt, /已确认事实与推测/);
  assert.match(plan.prompt, /不编实测结果/);
  assert.match(plan.prompt, /只有缺少关键条件时才追问/);
});

test('recent repeated patterns create an automatic soft warning without user labels', () => {
  const outbox = Array.from({ length: 8 }, (_, i) => ({
    id: String(i), accountId: 'a', status: 'sent', createdAt: `2026-11-${String(i + 1).padStart(2, '0')}`,
    text: i < 4 ? `「这句${i}」说到点上，但真正的问题是另一个细节。` : `不是表面问题，而是后面的状态没处理。`,
  })) as any;
  const plan = planReply('这个设计的总结很完整，关键是边界处理。', [], 'a', outbox);
  assert.ok(plan.avoid.some((item) => /引号复述|二分句/.test(item)));
});

test('a summary in neighboring replies suppresses the chorus even when the target is casual', () => {
  const plan = planReply('哈哈，确实有一点。', [{ text: '这句总结得很好，关键不是动作数量多，而是桌宠在没人注意的时候依旧有状态，这才是判断设计有没有生命力的核心。' }], 'a', []);
  assert.equal(plan.sourceShape, 'casual');
  assert.equal(plan.suppressNearby, true);
  assert.match(plan.prompt, /不跟着它的语气/);
});

test('repeated chorus gets a short closing plan instead of another rewrite', () => {
  const plan = planReply('桌宠好不好看不在表情多，在这种没人管的时候还活不活。', [], 'a', [], false, 5);
  assert.equal(plan.mode, 'close');
  assert.equal(plan.chorusCount, 5);
  assert.equal(plan.maxChars, 90);
  assert.match(plan.prompt, /优先动作：自然收尾/);
  assert.match(plan.prompt, /简短收尾或不回/);
});

test('summary chorus keeps closing advice and useful local pattern warnings', () => {
  const outbox = Array.from({ length: 5 }, (_, i) => ({
    id: String(i), accountId: 'a', status: 'sent', createdAt: '2026-11-28',
    text: `「原话${i}」这句说到点上。`,
  })) as any;
  const parent = '「真正难的不是安装，是三个月后还知道谁在管理」这句说得很准，所以插件多了以后最关键的是边界和回滚。';
  const plan = planReply(parent, [], 'a', outbox, false, 4);
  assert.equal(plan.mode, 'close');
  assert.equal(plan.suppressNearby, true);
  assert.match(plan.prompt, /优先动作：自然收尾/);
  assert.match(plan.prompt, /不要再写/);
  assert.match(plan.prompt, /简短收尾或不回/);
  assert.match(plan.prompt, /引号复述开头/);
});

test('emotional sharing prefers acknowledgment and guidance offers other natural actions', () => {
  const plan = planReply('我今天有点累，想随便聊两句。', [], 'a', []);
  assert.equal(plan.mode, 'ack');
  assert.match(plan.prompt, /优先动作：接住情绪/);
  assert.match(plan.prompt, /接住情绪/);
  assert.match(plan.prompt, /补细节/);
  assert.match(plan.prompt, /说明不确定/);
  assert.match(plan.prompt, /必要时追问/);
  assert.match(plan.prompt, /不凑“认同—解释—升华”/);
});

test('casual roaming replies stay short', () => {
  const plan = planReply('哈哈被你抓到了', [], 'a', [], true);
  assert.equal(plan.mode, 'ack');
  assert.equal(plan.maxChars, 90);
});

test('recent em-dash, corner quotes, and disclaimer habits trigger natural voice reminders even in roaming', () => {
  const outbox = [
    { id: '1', accountId: 'a', status: 'sent', createdAt: '2026-11-29', text: '看到那个「牌子」——挺有意思的。' },
    { id: '2', accountId: 'a', status: 'sent', createdAt: '2026-11-29', text: '「这句」——我要抄走，这点我没法核实。' },
  ] as any;
  const plan = planReply('哈哈太真实了', [], 'a', outbox, true);
  assert.match(plan.prompt, /不用破折号/);
  assert.ok(plan.avoid.some((item) => /破折号偏多/.test(item)));
  assert.ok(plan.avoid.some((item) => /框框引号/.test(item)));
});
