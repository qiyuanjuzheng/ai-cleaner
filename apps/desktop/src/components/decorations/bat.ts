/**
 * 小蝙蝠剪影：主题过渡与 Kiroween 装饰共用的内联 SVG（需求 13.7）。不使用位图、不联网。
 * viewBox 为 `0 0 40 20`。
 *
 * 拆分身体与左右双翼（各自以肩关节为局部原点，通过 `<g transform="translate(…)">` 定位），
 * 让双翼可以仅用 `transform: rotate(…)` 流畅扇动，无任何布局重排或 Safari transform-box 兼容问题。
 */

export const BAT_VIEWBOX = { width: 40, height: 20 } as const;

/** 整体剪影路径（保留用于静态引用与兼容）。 */
export const BAT_PATH =
  'M20 6C18 3 16 3 15 5C12 2 6 2 0 6C5 7 7 10 8 14C10 11 13 11 15 13C17 11 18 11 20 15' +
  'C22 11 23 11 25 13C27 11 30 11 32 14C33 10 35 7 40 6C34 2 28 2 25 5C24 3 22 3 20 6Z';

/** 身体与双耳（居中于 x = 20）。 */
export const BAT_BODY_PATH =
  'M20 5.5C18.8 3 17.2 3 16.5 5.4C15.8 7.5 16.2 10.6 17.4 12.6C18.4 13.4 19.3 14.3 20 15.6' +
  'C20.7 14.3 21.6 13.4 22.6 12.6C23.8 10.6 24.2 7.5 23.5 5.4C22.8 3 21.2 3 20 5.5Z';

/** 左翼（以左肩 (17, 9) 为原点，局部坐标系，轻微覆入躯干避免扇动时漏缝）。 */
export const BAT_LEFT_WING_PATH =
  'M0.2 -2.4C-4 -6.6 -10.5 -6.8 -16.6 -2.8C-12 -1.6 -9.8 1.2 -8.8 5.2' +
  'C-6.6 2.2 -3.8 2.2 -1.8 4.2C-0.8 3.2 0 2.6 0.8 2.6Z';

/** 右翼（以右肩 (23, 9) 为原点，为左翼关于躯干中轴的镜像）。 */
export const BAT_RIGHT_WING_PATH =
  'M-0.2 -2.4C4 -6.6 10.5 -6.8 16.6 -2.8C12 -1.6 9.8 1.2 8.8 5.2' +
  'C6.6 2.2 3.8 2.2 1.8 4.2C0.8 3.2 0 2.6 -0.8 2.6Z';

/** 生成可扇动双翼的蝙蝠 SVG 标记字符串，颜色取 `currentColor`。 */
export function batSvgMarkup(className?: string): string {
  const cls = className ? ` class="${className}"` : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${BAT_VIEWBOX.width} ${BAT_VIEWBOX.height}"` +
    `${cls} aria-hidden="true" focusable="false">` +
    `<g transform="translate(17 9)"><path class="kw-bat-wing kw-bat-wing-l" d="${BAT_LEFT_WING_PATH}" fill="currentColor"/></g>` +
    `<g transform="translate(23 9)"><path class="kw-bat-wing kw-bat-wing-r" d="${BAT_RIGHT_WING_PATH}" fill="currentColor"/></g>` +
    `<path class="kw-bat-body" d="${BAT_BODY_PATH}" fill="currentColor"/>` +
    `</svg>`
  );
}
