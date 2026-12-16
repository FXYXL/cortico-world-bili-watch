import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { mergeConfig } from '../src/config.ts';
import { activeToolNames, BILI_WATCH_TOOL_DECLS } from '../src/tools.ts';

function estTokens(text: string): number {
  const cjk = (text.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/g) || []).length;
  const other = text.length - cjk;
  return Math.round(cjk * 0.75 + other / 3.6);
}

test('上下文预算护栏：全部 17 个工具声明与常驻 ENV_PROMPT 控制在轻量阈值内', () => {
  const describe = JSON.parse(readFileSync(new URL('../describe.json', import.meta.url), 'utf8'));
  const toolTokens = estTokens(JSON.stringify(describe.tools));
  const promptText = String(describe.prompts?.[0]?.content ?? '');
  const promptTokens = estTokens(promptText);

  assert.equal(describe.tools.length, 17);
  assert.ok(toolTokens <= 5200, `Tool tokens 过高：~${toolTokens}（目标 <= 5200）`);
  assert.ok(promptTokens < 950, `EnvPrompt tokens 过高：~${promptTokens}（目标 < 950）`);
  // 4 组合并后的契约完整存在
  const byName = new Map(describe.tools.map((t: any) => [t.name, t]));
  assert.ok(byName.get('video_probe').parameters.properties.subtitles);
  assert.ok(byName.get('bili_status').parameters.properties.focus);
  assert.ok(byName.get('bili_status').parameters.properties.recommend);
  assert.ok(byName.get('bili_discover').parameters.properties.action.enum.includes('search'));
  assert.ok(byName.get('bili_discover').parameters.properties.query);
  assert.ok(byName.get('bili_prepare').parameters.properties.recommend);
  assert.ok(byName.get('bili_publish').parameters.properties.recommend);
  // 所有动态占位符完整保留
  for (const key of ['biliWatch.login', 'biliWatch.state', 'biliWatch.roaming', 'biliWatch.quota', 'biliWatch.focus', 'biliWatch.dynamics']) {
    assert.ok(promptText.includes(`{{${key}}}`), `ENV_PROMPT 缺少占位符 {{${key}}}`);
  }
});

test('动态暴露工具：默认配置下隐藏未开启的社交模块工具，返回 describe.tools 子集', () => {
  const declared = new Set(BILI_WATCH_TOOL_DECLS.map((t) => t.name));
  const def = activeToolNames(mergeConfig({}));

  for (const name of def) {
    assert.ok(declared.has(name), `未知工具名：${name}`);
  }
  assert.equal(def.size, 12);
  assert.ok(def.has('video_probe'));
  assert.ok(def.has('video_storyboard'));
  assert.ok(def.has('bili_watch'));
  assert.ok(def.has('bili_discover'));
  assert.ok(def.has('bili_status'));
  assert.ok(def.has('bili_inbox')); // 默认 monitor.enabled = true

  assert.equal(def.has('bili_prepare'), false);
  assert.equal(def.has('bili_publish'), false);
  assert.equal(def.has('bili_roam'), false);
  assert.equal(def.has('bili_dynamic'), false);
  assert.equal(def.has('bili_react'), false);
});

test('动态暴露工具：逐项打开开关或存在历史记录时自动恢复对应工具', () => {
  const full = activeToolNames(
    mergeConfig({
      posting: { enabled: true },
      roaming: { enabled: true },
      dynamics: { enabled: true },
      engage: { enabled: true },
      monitor: { enabled: true },
    }),
  );
  assert.equal(full.size, BILI_WATCH_TOOL_DECLS.length);

  // 关掉闲逛但有历史记录时仍保留 bili_roam 供查看过/评过
  const withHistory = activeToolNames(mergeConfig({ roaming: { enabled: false } }), {
    hasRoamHistory: true,
  });
  assert.equal(withHistory.has('bili_roam'), true);
});
