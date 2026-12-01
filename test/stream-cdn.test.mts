import assert from 'node:assert/strict';
import test from 'node:test';

import { orderTrackUrls, streamUrlPriority } from '../src/core/video.ts';

test('streamUrlPriority 将官方 UPOS CDN 排在最前，将 PCDN 与非标端口排在兜底位', () => {
  const upos = 'https://upos-sz-estgoss.bilivideo.com/upgcxcode/demo.m4s';
  const mirror = 'https://upos-sz-mirrorcoso1.bilivideo.com/upgcxcode/demo.m4s';
  const pcdn1 = 'https://pv5br67a.edge.mountaintoys.cn:4483/v1/resource/demo.m4s';
  const pcdn2 = 'https://xy111x222x33x44xy.mcdn.bilivideo.cn:8082/v1/resource/demo.m4s';
  const pcdn3 = 'https://cn-gd-ct-01.bilivideo.com:8082/upgcxcode/demo.m4s';

  assert.ok(streamUrlPriority(upos) < streamUrlPriority(pcdn1));
  assert.ok(streamUrlPriority(mirror) < streamUrlPriority(pcdn2));
  assert.ok(streamUrlPriority(upos) < streamUrlPriority(pcdn3));
});

test('orderTrackUrls 自动跳过 PCDN 主链优先选 backupUrls 中的官方 UPOS，并去重', () => {
  const ordered = orderTrackUrls({
    url: 'https://pv5br67a.edge.mountaintoys.cn:4483/v1/resource/demo.m4s',
    backupUrls: [
      'https://upos-sz-estgoss.bilivideo.com/upgcxcode/demo.m4s',
      'https://upos-sz-estgoss.bilivideo.com/upgcxcode/demo.m4s',
      'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/demo.m4s',
    ],
  });

  assert.deepEqual(ordered, [
    'https://upos-sz-estgoss.bilivideo.com/upgcxcode/demo.m4s',
    'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/demo.m4s',
    'https://pv5br67a.edge.mountaintoys.cn:4483/v1/resource/demo.m4s',
  ]);
});
