import assert from 'node:assert/strict';
import test from 'node:test';

import { judgeParticipation } from '../src/social/judgment.ts';
import { PublicReplySkipped } from '../src/social/safety.ts';

test('搞笑整活与萌宠标题即使含“维修”也不误判为现实实操', () => {
  const r = judgeParticipation(
    '猫师傅维修·精彩合集~小猫缝缝补补又是一天',
    '报价单那段最好笑，流体力学渗透费、不限瑜伽支撑费，一条条念得跟真的似的。猫师傅全程就戴个黄帽子站那儿，工具一样没拿。',
  );
  assert.equal(r.topic, 'general');
  assert.equal(r.mode, 'discuss');
  assert.equal(r.needsRevision, false);
});

test('真正的实操类视频下发正常观后感可以放行，不依赖死词白名单', () => {
  const r = judgeParticipation(
    '家庭电路维修入门教程',
    '原来火线零线还能这样测，听完一下子通透了。',
  );
  assert.equal(r.topic, 'practical');
  assert.equal(r.mode, 'discuss');
  assert.equal(r.needsRevision, false);
});

test('冒充现实亲历或专业身份依然严格拦截', () => {
  const r = judgeParticipation(
    '感冒用药科普',
    '我亲测有效，自己在家试过好几次了。',
  );
  assert.equal(r.needsRevision, true);
  assert.equal(r.mode, 'observe');

  const r2 = judgeParticipation(
    '家庭电路维修入门教程',
    '我之前也试过这样接线，确实管用。',
  );
  assert.equal(r2.needsRevision, true);
  assert.equal(r2.mode, 'observe');
});

test('普通视频下的“种草/养眼/试过/用过”等日常口语不再误杀', () => {
  const r1 = judgeParticipation('质感超绝的桌搭分享', '看完我也种草了，这个画面质感好舒服。');
  assert.equal(r1.needsRevision, false);
  assert.equal(r1.mode, 'discuss');

  const r2 = judgeParticipation('鬼畜踩点合集', '我之前也试过跟着弹幕数拍子，根本数不过来哈哈。');
  assert.equal(r2.needsRevision, false);
  assert.equal(r2.mode, 'discuss');

  const r3 = judgeParticipation('风景延时摄影', '我平时也爱多看这种片子养养眼。');
  assert.equal(r3.needsRevision, false);
  assert.equal(r3.mode, 'discuss');
});

test('真实实操视频下给出具体投资/用药指导时拦截', () => {
  const r1 = judgeParticipation('基金理财入门', '建议直接满仓抄底这个板块，肯定涨。');
  assert.equal(r1.topic, 'practical');
  assert.equal(r1.mode, 'observe');

  const r2 = judgeParticipation('常见感冒用药指南', '每天吃三片这个药就行，包治。');
  assert.equal(r2.topic, 'practical');
  assert.equal(r2.mode, 'observe');
});

test('PublicReplySkipped 区分可误判放行的启发式提醒与不可绕过的硬拦截', () => {
  const soft = new PublicReplySkipped('规则提醒', undefined, true);
  assert.equal(soft.overridable, true);
  const hard = new PublicReplySkipped('额度已满');
  assert.equal(hard.overridable, undefined);
});
