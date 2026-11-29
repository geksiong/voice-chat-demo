import { describe, expect, it } from 'vitest';
import { SentenceSegmenter, ThinkFilter, cleanAsrText, splitSentences, toSpeakable } from '../src/lib/text';
import { joinText } from '../src/controller';

function streamThrough<T>(chunks: string[], push: (c: string) => T[], flush: () => T[]): T[] {
  return [...chunks.flatMap(push), ...flush()];
}

describe('ThinkFilter', () => {
  it('removes think blocks split across chunks', () => {
    const f = new ThinkFilter();
    const chunks = ['<thi', 'nk>reasoning ', 'here</th', 'ink>\n\nHello', ' <', 'b>world'];
    const out = chunks.map((c) => f.push(c)).join('') + f.flush();
    expect(out).toBe('Hello <b>world');
  });
  it('passes plain text through', () => {
    const f = new ThinkFilter();
    expect(f.push('你好') + f.push('，世界') + f.flush()).toBe('你好，世界');
  });
  it('drops unterminated think on flush', () => {
    const f = new ThinkFilter();
    expect(f.push('A<think>never ends') + f.flush()).toBe('A');
  });
});

describe('SentenceSegmenter', () => {
  it('splits Chinese text streamed in small chunks', () => {
    const s = new SentenceSegmenter();
    const text = '你好！今天天气很好。我们去公园散步吧？好的';
    const chunks = text.match(/.{1,2}/gu)!;
    expect(streamThrough(chunks, (c) => s.push(c), () => s.flush())).toEqual(['你好！今天天气很好。', '我们去公园散步吧？', '好的']);
  });
  it('merges very short sentences with the next one', () => {
    expect(splitSentences('好。我知道了。')).toEqual(['好。我知道了。']);
  });
  it('splits English on periods followed by space, not decimals', () => {
    const s = new SentenceSegmenter();
    const out = streamThrough(['Pi is 3.', '14 roughly. Next', ' sentence here! End'], (c) => s.push(c), () => s.flush());
    expect(out).toEqual(['Pi is 3.14 roughly.', 'Next sentence here!', 'End']);
  });
  it('keeps closing quotes with the sentence', () => {
    expect(splitSentences('他说：“你好。”然后走了。')).toEqual(['他说：“你好。”', '然后走了。']);
  });
  it('splits long clauses at commas, earlier for the first segment', () => {
    const first = '这是一个比较长的开头句子，我们希望它尽快被送去合成语音，';
    const segs = splitSentences(first + '后面还有更多的内容。');
    expect(segs.length).toBeGreaterThan(1);
    expect(segs[0].endsWith('，')).toBe(true);
  });
});

describe('toSpeakable', () => {
  it('strips markdown and emoji', () => {
    expect(toSpeakable('**Hello** _there_ 😀 see [docs](http://x)')).toBe('Hello there see docs');
    expect(toSpeakable('- item one')).toBe('item one');
  });
  it('returns empty for non-speakable', () => {
    expect(toSpeakable('😀 ---')).toBe('');
  });
});

describe('cleanAsrText', () => {
  it('strips Qwen3-ASR language prefix', () => {
    expect(cleanAsrText('language Chinese<asr_text>你好')).toBe('你好');
    expect(cleanAsrText('language Cantonese<asr_text>你食咗饭未呀')).toBe('你食咗饭未呀');
    expect(cleanAsrText('language None')).toBe('');
    expect(cleanAsrText('  plain text ')).toBe('plain text');
  });
});

describe('joinText', () => {
  it('joins CJK without spaces and latin with spaces', () => {
    expect(joinText('我想', '去北京')).toBe('我想去北京');
    expect(joinText('I want', 'to go')).toBe('I want to go');
    expect(joinText('', 'x')).toBe('x');
  });
});
