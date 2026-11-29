/**
 * 小蝙蝠剪影：主题过渡与 Kiroween 装饰共用的内联 SVG（需求 13.7）。不使用位图、不联网。
 * viewBox 为 `0 0 40 20`。
 */

export const BAT_VIEWBOX = { width: 40, height: 20 } as const;

export const BAT_PATH =
  'M20 6C18 3 16 3 15 5C12 2 6 2 0 6C5 7 7 10 8 14C10 11 13 11 15 13C17 11 18 11 20 15' +
  'C22 11 23 11 25 13C27 11 30 11 32 14C33 10 35 7 40 6C34 2 28 2 25 5C24 3 22 3 20 6Z';

/** 生成蝙蝠 SVG 标记字符串，颜色取 `currentColor`。 */
export function batSvgMarkup(className?: string): string {
  const cls = className ? ` class="${className}"` : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${BAT_VIEWBOX.width} ${BAT_VIEWBOX.height}"` +
    `${cls} aria-hidden="true" focusable="false"><path d="${BAT_PATH}" fill="currentColor"/></svg>`
  );
}
