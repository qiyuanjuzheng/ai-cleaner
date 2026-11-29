/**
 * Kiro 幽灵造型：全应用唯一的一份矢量定义（需求 13.7）。
 *
 * 造型为圆顶、带三个波浪的下摆和两只椭圆眼睛。侧边栏幽灵、主题过渡精灵、遮罩、
 * 清理成功动画与 Preview_Card 都复用这里的路径。纯内联 SVG，不使用位图，不发起网络请求。
 *
 * 坐标系为 `0 0 100 120` 的 viewBox：圆顶是圆心 (50, 50)、半径 50 的半圆，
 * 身体下延到 y = 110，下摆的三个波浪在 98–122 之间起伏。
 */

export const GHOST_VIEWBOX = { width: 100, height: 120 } as const;

/** 圆顶几何（viewBox 坐标），过渡据此计算遮罩需要放大多少才能覆盖视口。 */
export const GHOST_DOME = { cx: 50, cy: 50, r: 50 } as const;

/** 两只椭圆眼睛（viewBox 坐标）。 */
export const GHOST_EYES = [
  { cx: 35, cy: 50, rx: 7, ry: 10 },
  { cx: 65, cy: 50, rx: 7, ry: 10 },
] as const;

/** 身体轮廓：圆顶 + 两侧 + 三个波浪下摆，单一闭合子路径。 */
export const GHOST_BODY_PATH =
  'M0 50A50 50 0 0 1 100 50V110' +
  'Q91.67 122 83.33 110Q75 98 66.67 110' +
  'Q58.33 122 50 110Q41.67 98 33.33 110' +
  'Q25 122 16.67 110Q8.33 98 0 110Z';

function ellipsePath({ cx, cy, rx, ry }: { cx: number; cy: number; rx: number; ry: number }): string {
  return `M${cx - rx} ${cy}a${rx} ${ry} 0 1 0 ${rx * 2} 0a${rx} ${ry} 0 1 0 ${-rx * 2} 0Z`;
}

/** 带眼睛的幽灵：身体与两个眼睛子路径组成单一路径，配合 `fill-rule="evenodd"` 挖出眼睛。 */
export const GHOST_PATH = GHOST_BODY_PATH + GHOST_EYES.map(ellipsePath).join('');

/** 不挖眼睛的实心版本，用作遮罩。 */
export const GHOST_SOLID_PATH = GHOST_BODY_PATH;

export interface GhostSvgOptions {
  /** 为 true 时输出不挖眼睛的实心版本。 */
  solid?: boolean;
  /** 填充色，默认 `currentColor`，由 CSS 令牌决定颜色。 */
  fill?: string;
  className?: string;
}

/** 生成幽灵的 SVG 标记字符串（仅包含本模块定义的静态内容）。 */
export function ghostSvgMarkup({ solid = false, fill = 'currentColor', className }: GhostSvgOptions = {}): string {
  const cls = className ? ` class="${className}"` : '';
  const d = solid ? GHOST_SOLID_PATH : GHOST_PATH;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${GHOST_VIEWBOX.width} ${GHOST_VIEWBOX.height}"` +
    `${cls} aria-hidden="true" focusable="false">` +
    `<path d="${d}" fill="${fill}" fill-rule="evenodd"/></svg>`
  );
}

/** 实心幽灵的 SVG data URI（黑色即遮罩中的不透明区域）。 */
export const GHOST_MASK_DATA_URI = `data:image/svg+xml,${encodeURIComponent(ghostSvgMarkup({ solid: true, fill: 'black' }))}`;

/** 可直接用于 `mask-image` / `-webkit-mask-image` 的值。 */
export const GHOST_MASK_IMAGE = `url("${GHOST_MASK_DATA_URI}")`;
