import { describe, expect, it } from 'vitest';
import { AUTO, DEFAULT_PROFILES, DialectTagParser, dialectSystemPrompt, findProfile } from '../src/dialect';
import { parseAsrOutput } from '../src/lib/text';

function parse(chunks: string[]) {
  const p = new DialectTagParser();
  const out = chunks.map((c) => p.push(c)).join('') + p.flush();
  return { tag: p.tag, out };
}

describe('DialectTagParser', () => {
  it('extracts a tag split across chunks', () => {
    expect(parse(['[', '粤', '语] 我食', '咗饭啦'])).toEqual({ tag: '粤语', out: '我食咗饭啦' });
  });
  it('accepts full-width brackets and leading whitespace', () => {
    expect(parse(['\n【四川话】要得'])).toEqual({ tag: '四川话', out: '要得' });
  });
  it('passes through text without a tag immediately', () => {
    const p = new DialectTagParser();
    expect(p.push('你好')).toBe('你好');
    expect(p.tag).toBeUndefined();
  });
  it('gives up on an unclosed bracket', () => {
    expect(parse(['[this is not a tag at all, just text'])).toEqual({ tag: undefined, out: '[this is not a tag at all, just text' });
  });
  it('flushes a short unclosed bracket at end', () => {
    expect(parse(['[hm'])).toEqual({ tag: undefined, out: '[hm' });
  });
});

describe('findProfile', () => {
  it('matches label, id, and ASR aliases case-insensitively', () => {
    expect(findProfile(DEFAULT_PROFILES, '粤语')?.id).toBe('cantonese');
    expect(findProfile(DEFAULT_PROFILES, 'cantonese')?.id).toBe('cantonese');
    expect(findProfile(DEFAULT_PROFILES, 'YUE')?.id).toBe('cantonese');
    expect(findProfile(DEFAULT_PROFILES, 'Chinese')?.id).toBe('mandarin');
    expect(findProfile(DEFAULT_PROFILES, 'Sichuan_dialect')?.id).toBe('sichuanese');
    expect(findProfile(DEFAULT_PROFILES, 'Hokkien')?.id).toBe('minnan');
    expect(findProfile(DEFAULT_PROFILES, 'Min_Nan')?.id).toBe('minnan');
    expect(findProfile(DEFAULT_PROFILES, '闽南语')?.id).toBe('minnan');
    expect(findProfile(DEFAULT_PROFILES, 'Japanese')?.id).toBe('japanese');
    expect(findProfile(DEFAULT_PROFILES, 'ja')?.id).toBe('japanese');
    expect(findProfile(DEFAULT_PROFILES, '日本語')?.id).toBe('japanese');
    expect(findProfile(DEFAULT_PROFILES, 'Klingon')).toBeUndefined();
  });
});

describe('dialectSystemPrompt', () => {
  it('auto mode lists all tags', () => {
    const p = dialectSystemPrompt(AUTO, DEFAULT_PROFILES);
    for (const d of DEFAULT_PROFILES) expect(p).toContain(`[${d.label}]`);
  });
  it('fixed mode names the dialect, no tag protocol', () => {
    const p = dialectSystemPrompt('sichuanese', DEFAULT_PROFILES);
    expect(p).toContain('四川话');
    expect(p).not.toContain('Begin EVERY reply');
  });
  it('adds the Hokkien-vs-Cantonese guide in auto mode, using the current labels', () => {
    const p = dialectSystemPrompt(AUTO, DEFAULT_PROFILES);
    expect(p).toContain('Telling 闽南语 from 粤语');
    expect(p).toContain('车站佇佗？ → [闽南语]');
    const renamed = DEFAULT_PROFILES.map((d) => (d.id === 'minnan' ? { ...d, label: '台语' } : d));
    expect(dialectSystemPrompt(AUTO, renamed)).toContain('车站佇佗？ → [台语]');
  });
  it('omits the guide without both profiles, and in fixed mode', () => {
    expect(dialectSystemPrompt(AUTO, DEFAULT_PROFILES.filter((d) => d.id !== 'cantonese'))).not.toContain('Telling');
    expect(dialectSystemPrompt('minnan', DEFAULT_PROFILES)).not.toContain('Telling');
  });
});

describe('parseAsrOutput', () => {
  it('extracts language from Qwen3-ASR raw output', () => {
    expect(parseAsrOutput('language Cantonese<asr_text>你食咗饭未呀？')).toEqual({ text: '你食咗饭未呀？', language: 'Cantonese' });
    expect(parseAsrOutput('language None<asr_text>')).toEqual({ text: '', language: undefined });
    expect(parseAsrOutput('hello')).toEqual({ text: 'hello', language: undefined });
  });
});
