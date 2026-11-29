import type { SendRecord } from '../core/types.ts';

export type ReplyMode = 'ack' | 'answer' | 'add' | 'close';
export type SourceShape = 'casual' | 'question' | 'summary' | 'technical';

export interface ReplyPlan {
  mode: ReplyMode;
  sourceShape: SourceShape;
  suppressNearby: boolean;
  chorusCount: number;
  maxChars: number;
  avoid: string[];
  prompt: string;
}

const STRUCTURE_MARKERS = /这句|这条|真正|所以|因此|关键|不是|而是|比我|说到点|总结|本质|核心/g;
const TECHNICAL_MARKERS = /API|SDK|HTTP|插件|模型|参数|代码|报错|显存|节点|接口|配置|延迟|算法|测试|版本|部署|摄像头|音频|协议|兼容/i;
const FACTUAL_QUESTION_MARKERS = /原因|原理|证据|数据|实验|实测|真假|是否正确|靠谱吗|为什么|怎么(?:解决|运行|配置|判断)|如何(?:处理|验证|区分)|报错|参数|延迟|版本|兼容|性能|摄像头|音频|算法/i;
const EMOTIONAL_MARKERS = /有点累|好累|难受|委屈|焦虑|崩溃|心烦|烦死|开心|激动|想哭|担心|害怕|孤单|失落|压力大|好想你/;

function markerCount(text: string): number {
  return [...String(text ?? '').matchAll(STRUCTURE_MARKERS)].length;
}

/** Heuristic only: it labels the shape of incoming text, never whether the author is human. */
export function sourceShape(text: string): SourceShape {
  const t = String(text ?? '').trim();
  if (
    /[?？]$/.test(t) ||
    /^(?:请问|求助|怎么|如何|为什么|为何|怎么办|能不能|有没有|是否|什么|哪一个|哪里)/.test(t)
  )
    return 'question';
  const unicodeLength = [...t].length;
  if (
    unicodeLength > 44 &&
    (markerCount(t) >= 2 ||
      (/[「“]/.test(t) && /[」”]/.test(t)) ||
      /(?:不是|而是|真正|所以|核心|关键)/.test(t) ||
      /(?:所以|因此|核心|关键|本质).{0,16}(?:不是|而是|在于)/.test(t))
  ) {
    return 'summary';
  }
  if (TECHNICAL_MARKERS.test(t)) return 'technical';
  return 'casual';
}

function ownStyleWarnings(outbox: readonly SendRecord[], accountId: string): string[] {
  const recent = outbox
    .filter((record) => record.accountId === accountId && record.status === 'sent' && record.text)
    .slice(-16);
  if (recent.length < 2) return [];
  const warnings: string[] = [];
  if (recent.length >= 5) {
    const startsWithEcho = recent.filter((record) => /^\s*[「“"']/.test(record.text)).length;
    const binary = recent.filter((record) => /不是.{0,32}(?:而是|是)/.test(record.text)).length;
    if (startsWithEcho >= 4 && startsWithEcho / recent.length >= 0.35) {
      warnings.push('最近已经常用引号复述开头，这次换个直接反应。');
    }
    if (binary >= 3) warnings.push('最近“不是……而是……”偏多，这次别用二分句。');
  }
  const latest = recent.slice(-8);
  const dashCount = latest.filter((record) => /——|--/.test(record.text)).length;
  const cornerQuoteCount = latest.filter((record) => /[「」『』]/.test(record.text)).length;
  const metaDisclaimerCount = latest.filter((record) => /没法核实|只说我看到的|无法确认/.test(record.text)).length;
  if (dashCount >= 2) {
    warnings.push('最近评论破折号偏多，这次用普通逗号句号说大白话，别用破折号。');
  }
  if (cornerQuoteCount >= 2) {
    warnings.push('最近常用框框引号括词，这次直接把词说出来就行，别加框框引号。');
  }
  if (metaDisclaimerCount >= 1) {
    warnings.push('不确定的细节直接跳过不提，别把“没法核实、只说我看到的”写成评论正文。');
  }
  return warnings;
}

/**
 * Decide how much conversational work this turn needs. The result is deliberately tiny so it can
 * be placed in a prepare receipt without turning every roaming round into a style essay.
 */
export function planReply(
  parent: string,
  nearby: readonly { text: string }[],
  accountId: string,
  outbox: readonly SendRecord[],
  roaming = false,
  chorusCount = 0,
): ReplyPlan {
  const shape = sourceShape(parent);
  const suppressNearby =
    shape === 'summary' || nearby.some((comment) => sourceShape(comment.text) === 'summary') || chorusCount >= 3;
  const mode: ReplyMode =
    shape === 'question'
      ? 'answer'
      : shape === 'summary'
        ? 'add'
        : EMOTIONAL_MARKERS.test(parent) || /^.{0,28}(哈哈|嘿|哼|？|\[doge\])/.test(parent.trim())
          ? 'ack'
          : 'add';
  const effectiveMode: ReplyMode = chorusCount >= 3 && shape !== 'question' ? 'close' : mode;
  const maxChars = chorusCount >= 3
    ? (roaming ? 70 : 90)
    : roaming
    ? effectiveMode === 'answer'
      ? 130
      : 90
    : effectiveMode === 'answer'
      ? 180
      : effectiveMode === 'ack'
        ? 80
        : shape === 'summary'
          ? 140
          : 160;

  const avoid = [
    '只回应指定对象；旁边评论只是参考，不照搬语气，也不把重复意见当事实依据。',
  ];
  avoid.push('只做一种交流动作；可接情绪、直接答、补细节、说明不确定、必要时追问或收住，不凑“认同—解释—升华”。');
  avoid.push('像平时聊天顺手接一句，保留自己的性格和口语节奏；不用破折号、不用框框引号括词，不写观后感总结或评测腔。');
  if (shape === 'summary') {
    avoid.push('对方已经总结过了；不要再写“这句/这条说到点上”，直接补一个新细节或收住。');
  } else if (shape === 'question') {
    avoid.push('先直接回答；只有缺少关键条件时才追问，没把握就说明不确定。');
  } else if (mode === 'ack') {
    avoid.push('这是轻接话，短一点就够，不要展开成知识说明。');
  }
  const factSeeking = shape === 'technical' || (shape === 'question' && FACTUAL_QUESTION_MARKERS.test(parent));
  if (factSeeking) {
    avoid.push('知识或技术内容区分已确认事实与推测；没有依据就说不确定，不编实测结果。');
  }
  const contextWarning = chorusCount >= 3
    ? `这楼已有至少 ${chorusCount} 条回复重复同一短语；不要复述这个观点，只有不同细节值得补时才补，否则简短收尾或不回。`
    : suppressNearby
      ? '旁边的长总结只当资料，不跟着它的语气继续写论文。'
      : '';
  const ownWarnings = ownStyleWarnings(outbox, accountId);
  const styleWarning = ownWarnings.slice(0, 2).join(' ');
  const specificAdvice = [contextWarning, styleWarning].filter(Boolean).join(' ');
  if (specificAdvice) avoid.push(specificAdvice);
  const labels: Record<ReplyMode, string> = {
    ack: EMOTIONAL_MARKERS.test(parent) ? '接住情绪' : '短接话',
    answer: '直接回答',
    add: '补一个点',
    close: '自然收尾',
  };
  return {
    mode: effectiveMode,
    sourceShape: shape,
    suppressNearby,
    chorusCount,
    maxChars,
    avoid,
    prompt: `优先动作：${labels[effectiveMode]}；建议不超过 ${maxChars} 字。${avoid.join(' ')}`,
  };
}
