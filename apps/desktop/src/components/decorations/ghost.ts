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

/**
 * Kiro 官方图标的幽灵标志（Kiroween 扫描 hero 与轨道小幽灵专用）。
 * 来源：lobe-icons（https://github.com/lobehub/lobe-icons，MIT License）的 `kiro-color.svg`，
 * 取其中白色幽灵身体与两只黑色眼睛两条路径，原始 24×24 坐标未改动；
 * viewBox 为身体路径的紧包围盒（x 5.46–18.53，y 4.05–19.95）。
 */
export const KIRO_MARK_VIEWBOX = { x: 5.4, y: 4, width: 13.2, height: 16 } as const;
/** 官方幽灵身体（不含眼睛孔洞，眼睛是独立路径）：圆头、左侧拖向左下的尾巴、波浪下摆。 */
export const KIRO_MARK_BODY_PATH =
  'M7.97 16.376c-1.644 3.642 1.86 4.556 4.443 2.424.76 2.39 3.608.607 4.631-1.247 2.251-4.084 1.342-8.249 1.108-9.108' +
  '-1.6-5.859-9.6-5.869-10.976.03-.323 1.033-.328 2.206-.507 3.423-.09.617-.16 1.009-.393 1.655-.139.373-.323.7-.62 1.257' +
  '-.458.865-.264 2.53 2.101 1.665l.224-.1h-.01l-.001.001z';
/** 官方两只竖椭圆眼睛（头部右半）。 */
export const KIRO_MARK_EYES = [
  'M12.722 10.985c-.656 0-.755-.785-.755-1.252 0-.423.074-.756.218-.97a.61.61 0 01.537-.283c.229 0 .428.095.567.289.159.218.243.55.243.964 0 .785-.303 1.252-.805 1.252h-.005z',
  'M15.425 10.985c-.656 0-.755-.785-.755-1.252 0-.423.074-.756.219-.97a.61.61 0 01.536-.283c.229 0 .428.095.567.289.159.218.243.55.243.964 0 .785-.303 1.252-.805 1.252h-.005z',
] as const;
/** 供 `<svg viewBox>` 使用的字符串。 */
export const KIRO_MARK_VIEWBOX_ATTR = `${KIRO_MARK_VIEWBOX.x} ${KIRO_MARK_VIEWBOX.y} ${KIRO_MARK_VIEWBOX.width} ${KIRO_MARK_VIEWBOX.height}`;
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

/**
 * 官方 Kiro 幽灵的最大内切圆（viewBox 坐标，由身体路径光栅化求得）：圆心在身体中部，半径 5.9。
 * 主题过渡据此把圆心对准视口中心，并计算遮罩放大到多大才能覆盖视口；圆外的头部与尾巴只会多盖。
 */
export const KIRO_MARK_DOME = { cx: 12.5, cy: 12.7, r: 5.9 } as const;
/** 眼睛颜色：装饰性纯黑，与官方图标一致。 */
const KIRO_MARK_EYE_FILL = '#000';
/**
 * 官方 Kiro 幽灵的 SVG 标记：白色（`currentColor`）身体加两只黑色眼睛；`solid` 时只输出身体，
 * 用作遮罩（黑色即不透明区域）。主题过渡的飞行精灵与遮罩都用它，保证两者轮廓一致。
 */
export function kiroMarkSvgMarkup({ solid = false, fill = 'currentColor' }: { solid?: boolean; fill?: string } = {}): string {
  const eyes = solid ? '' : KIRO_MARK_EYES.map((d) => `<path d="${d}" fill="${KIRO_MARK_EYE_FILL}"/>`).join('');
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${KIRO_MARK_VIEWBOX_ATTR}" aria-hidden="true" focusable="false">` +
    `<path d="${KIRO_MARK_BODY_PATH}" fill="${fill}"/>${eyes}</svg>`
  );
}
/** 实心 Kiro 幽灵的遮罩 data URI。 */
export const KIRO_MARK_MASK_DATA_URI = `data:image/svg+xml,${encodeURIComponent(kiroMarkSvgMarkup({ solid: true, fill: 'black' }))}`;
/** 可直接用于 `mask-image` / `-webkit-mask-image` 的值。 */
export const KIRO_MARK_MASK_IMAGE = `url("${KIRO_MARK_MASK_DATA_URI}")`;
