import { describe, expect, it } from 'vitest';
import { ELLIPSIS, ellipsizePath, PathEllipsisCache, pathCandidates } from './pathEllipsis';
import type { MeasureText } from './pathEllipsis';

/** 等宽测量：每个字符 1 px。 */
const mono: MeasureText = (text) => [...text].length;

describe('pathEllipsis', () => {
  it('returns the full path when it fits', () => {
    const result = ellipsizePath('~/.codex/tmp', 40, mono);
    expect(result).toMatchObject({ text: '~/.codex/tmp', truncated: false });
  });

  it('collapses middle segments and keeps ~ prefix and last segment', () => {
    const path = '~/Library/Application Support/Claude/sessions/abc.jsonl';
    const result = ellipsizePath(path, 30, mono);
    expect(result.truncated).toBe(true);
    expect(result.text.startsWith('~/')).toBe(true);
    expect(result.text.endsWith('/abc.jsonl')).toBe(true);
    expect(result.text).toContain(ELLIPSIS);
    expect(mono(result.text)).toBeLessThanOrEqual(30);
  });

  it('handles Windows separators', () => {
    const path = 'C:\\Users\\alice\\AppData\\Local\\opencode\\log.txt';
    const result = ellipsizePath(path, 20, mono);
    expect(result.text).toBe(`C:\\${ELLIPSIS}\\log.txt`);
  });

  it('falls back to ellipsis + last segment when the head does not fit', () => {
    const result = ellipsizePath('/very/long/prefix/file.txt', 10, mono);
    expect(result.text).toBe(`${ELLIPSIS}/file.txt`);
  });

  it('keeps trailing separators attached to the last segment', () => {
    expect(pathCandidates('/a/b/c/')).toContain(`/${ELLIPSIS}/c/`);
  });

  it('returns the shortest candidate when nothing fits a very narrow budget', () => {
    const result = ellipsizePath('/very/long/prefix/file.txt', 3, mono);
    expect(result).toMatchObject({ text: `${ELLIPSIS}file.txt`, truncated: true });
  });

  it('prefers keeping directories near the last segment', () => {
    const result = ellipsizePath('~/a/b/c/d/e/file.txt', 18, mono);
    expect(result.text).toBe(`~/a/${ELLIPSIS}/d/e/file.txt`);
  });

  it('keeps Windows trailing separators and the drive head', () => {
    const candidates = pathCandidates('C:\\Users\\alice\\cache\\');
    expect(candidates).toContain(`C:\\${ELLIPSIS}\\cache\\`);
    expect(candidates.every((c) => c.endsWith('cache\\'))).toBe(true);
  });

  it('leaves single-segment paths untouched', () => {
    expect(pathCandidates('file.txt')).toEqual(['file.txt']);
    expect(ellipsizePath('file.txt', 2, mono)).toMatchObject({ text: 'file.txt', truncated: false });
  });

  it('caches results per width interval', () => {
    const cache = new PathEllipsisCache();
    let calls = 0;
    const counting: MeasureText = (text) => {
      calls += 1;
      return mono(text);
    };
    const path = '~/a/bb/ccc/dddd/file.txt';
    const first = cache.get('font', path, 18, counting);
    const callsAfterFirst = calls;
    const second = cache.get('font', path, first.validFrom + 0.5, counting);
    expect(second).toBe(first);
    expect(calls).toBe(callsAfterFirst);
  });
});
