import { describe, expect, it } from 'vitest';
import { batSvgMarkup } from './bat';
import {
  GHOST_BODY_PATH,
  GHOST_EYES,
  GHOST_MASK_DATA_URI,
  GHOST_MASK_IMAGE,
  GHOST_PATH,
  GHOST_SOLID_PATH,
  KIRO_MARK_BODY_PATH,
  KIRO_MARK_DOME,
  KIRO_MARK_EYES,
  KIRO_MARK_MASK_DATA_URI,
  KIRO_MARK_MASK_IMAGE,
  KIRO_MARK_VIEWBOX,
  ghostSvgMarkup,
  kiroMarkSvgMarkup,
} from './ghost';

describe('ghost path module', () => {
  it('defines the body once and adds two eye cut-outs for the regular ghost', () => {
    expect(GHOST_EYES).toHaveLength(2);
    expect(GHOST_PATH.startsWith(GHOST_BODY_PATH)).toBe(true);
    // 身体 1 个闭合子路径 + 两只眼睛各 1 个。
    expect(GHOST_PATH.match(/Z/g)).toHaveLength(3);
    // 下摆三个波浪：六段二次曲线。
    expect(GHOST_BODY_PATH.match(/Q/g)).toHaveLength(6);
    expect(GHOST_SOLID_PATH).toBe(GHOST_BODY_PATH);
  });

  it('renders inline SVG markup with evenodd eyes and a solid variant', () => {
    const markup = ghostSvgMarkup({ className: 'g' });
    expect(markup).toContain('fill-rule="evenodd"');
    expect(markup).toContain(`d="${GHOST_PATH}"`);
    expect(markup).toContain('fill="currentColor"');
    expect(ghostSvgMarkup({ solid: true })).toContain(`d="${GHOST_SOLID_PATH}"`);
  });

  it('exposes the solid ghost as a self-contained SVG data URI mask', () => {
    expect(GHOST_MASK_DATA_URI.startsWith('data:image/svg+xml,')).toBe(true);
    const svg = decodeURIComponent(GHOST_MASK_DATA_URI.slice('data:image/svg+xml,'.length));
    expect(svg).toContain(`d="${GHOST_SOLID_PATH}"`);
    expect(svg).toContain('fill="black"');
    // 只有 xmlns 命名空间，不引用任何外部资源或位图。
    expect(svg.replace('xmlns="http://www.w3.org/2000/svg"', '')).not.toMatch(/https?:|<image|href=/);
    expect(GHOST_MASK_IMAGE).toBe(`url("${GHOST_MASK_DATA_URI}")`);
  });

  it('renders the bat silhouette in currentColor', () => {
    expect(batSvgMarkup()).toContain('fill="currentColor"');
  });
});

describe('Kiro mark (theme transition sprite and mask)', () => {
  it('draws the official body in the current colour with black eyes, and the mask is body-only', () => {
    const sprite = kiroMarkSvgMarkup();
    expect(sprite).toContain(`d="${KIRO_MARK_BODY_PATH}" fill="currentColor"`);
    for (const eye of KIRO_MARK_EYES) expect(sprite).toContain(`d="${eye}" fill="#000"`);
    const mask = decodeURIComponent(KIRO_MARK_MASK_DATA_URI.slice('data:image/svg+xml,'.length));
    expect(mask).toContain(KIRO_MARK_BODY_PATH);
    expect(mask).not.toContain(KIRO_MARK_EYES[0]);
    expect(KIRO_MARK_MASK_IMAGE).toBe(`url("${KIRO_MARK_MASK_DATA_URI}")`);
  });
  it('keeps the inscribed circle inside the viewBox', () => {
    const { x, y, width, height } = KIRO_MARK_VIEWBOX;
    expect(KIRO_MARK_DOME.cx - KIRO_MARK_DOME.r).toBeGreaterThanOrEqual(x);
    expect(KIRO_MARK_DOME.cx + KIRO_MARK_DOME.r).toBeLessThanOrEqual(x + width);
    expect(KIRO_MARK_DOME.cy - KIRO_MARK_DOME.r).toBeGreaterThanOrEqual(y);
    expect(KIRO_MARK_DOME.cy + KIRO_MARK_DOME.r).toBeLessThanOrEqual(y + height);
  });
});
