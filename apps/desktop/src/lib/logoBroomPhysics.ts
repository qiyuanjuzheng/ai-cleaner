/**
 * 官方 Logo「轻点探扫（3D 动效）」纯物理与几何计算模块。
 *
 * 1:1 对齐 `scripts/generate-icon.swift` 的 256×256 设计空间：
 * - 刷毛遵循欧拉-伯努利悬臂梁挠度曲线，根部在束环处切线锁死、刷尖随速度与纵压自然弯曲微张；
 * - 二阶阻尼弹簧固定子步长积分（1/120 s），保证 60 Hz / 120 Hz 屏幕手感一致；
 * - 连续的 `scanBlend ∈ [0, 1]` 驱动「等待扫描 ⇄ 扫描中」零跳帧过渡。
 */

export const TAP_FLICK_CYCLE_S = 2.45;
export const BROOM_SCAN_ENTER_S = 0.5;
export const BROOM_SCAN_EXIT_S = 0.46;
export const BROOM_LAUNCH_RIPPLE_S = 0.52;

const SPRING_OMEGA_BEND = 32;
const SPRING_ZETA_BEND = 0.45;
const SPRING_OMEGA_SPLAY = 28;
const SPRING_ZETA_SPLAY = 0.5;
const BEND_GAIN = 0.165;
const MAX_BEND = 22;

export interface TapFlickKinematics {
  theta: number;
  tx: number;
  ty: number;
  contact: number;
  tapPress: number;
}

export interface BlockImpulse {
  x: number;
  y: number;
  rot: number;
  scale: number;
}

export interface LogoBroomPhysicsState {
  targetScan: 0 | 1;
  scanBlend: number;
  launchAge: number;
  idleClock: number;
  phase: number;
  theta: number;
  thetaVel: number;
  tx: number;
  ty: number;
  bend: number;
  bendVel: number;
  splay: number;
  splayVel: number;
  tapPress: number;
  hoverMix: number;
  tiltX: number;
  tiltY: number;
  dialAngle: number;
}

export interface LogoBroomStepInput {
  scanning: boolean;
  hovering: boolean;
  ptrX: number;
  ptrY: number;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(t: number): number {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

export function easeOutCubic(t: number): number {
  const c = clamp(t, 0, 1);
  return 1 - Math.pow(1 - c, 3);
}

export function f2(n: number): string {
  return n.toFixed(2);
}

/**
 * 方案 03「轻点探扫」周期运动学采样（u ∈ [0, 1)）：
 * - 0.00–0.14：第一下干脆轻触定位
 * - 0.14–0.28：第二下轻触定位
 * - 0.28–0.38：短促后倾蓄力
 * - 0.38–0.56：贴地斜扫发力，挑起三颗方块
 * - 0.56–0.84：悬空轻盈回位
 * - 0.84–1.00：静息稳态节拍
 */
export function sampleTapFlickKinematics(u: number): TapFlickKinematics {
  if (u < 0.14) {
    const k = Math.sin((u / 0.14) * Math.PI);
    const press = Math.pow(k, 1.8);
    return { theta: 3.5 * press, tx: -1.5 * press, ty: 5.5 * press, contact: 0.85, tapPress: 0.92 * press };
  }
  if (u < 0.28) {
    const raw = (u - 0.14) / 0.14;
    const k = Math.sin(raw * Math.PI);
    const press = Math.pow(k, 1.8);
    return { theta: 5.2 * press, tx: -2.2 * press, ty: 6.2 * press, contact: 0.9, tapPress: press };
  }
  if (u < 0.38) {
    const k = smoothstep((u - 0.28) / 0.1);
    return { theta: 11.0 * k, tx: -5.0 * k, ty: -2.6 * k, contact: 0.35, tapPress: 0 };
  }
  if (u < 0.56) {
    const raw = (u - 0.38) / 0.18;
    const k = Math.pow(smoothstep(raw), 1.32);
    return {
      theta: 11.0 + (-15.5 - 11.0) * k,
      tx: -5.0 + 16.0 * k,
      ty: -2.6 * (1 - k) + 3.4 * Math.sin(raw * Math.PI) - 2.4 * Math.pow(raw, 3),
      contact: raw < 0.85 ? 1.0 : 0.12,
      tapPress: 0,
    };
  }
  if (u < 0.84) {
    const raw = (u - 0.56) / 0.28;
    const k = smoothstep(raw);
    return {
      theta: -15.5 * (1 - k),
      tx: 11.0 * (1 - k),
      ty: -2.4 * (1 - k) - 4.8 * Math.sin(raw * Math.PI),
      contact: 0.16,
      tapPress: 0,
    };
  }
  return { theta: 0, tx: 0, ty: 0, contact: 0.12, tapPress: 0 };
}

/** 欧拉-伯努利悬臂梁变形 + 几何弧长守恒 + 轻触纵压微张。 */
export function warpBristlePoint(
  x: number,
  y: number,
  bend: number,
  splay: number,
  tapPress: number = 0,
): [number, number] {
  const y0 = 120;
  const length = 70;
  const u = clamp((y - y0) / length, 0, 1);
  const w = u * u * (1.32 - 0.32 * u);
  const edgeNorm = (x - 128) / 48;
  const fiberLag = 1 + edgeNorm * (bend < 0 ? -0.07 : 0.07);
  const totalSplay = splay + tapPress * 0.11;
  const dx = bend * w * fiberLag + (x - 128) * totalSplay * u * u;
  const dy = (-Math.min(7.5, (bend * bend) / (2.3 * length)) - tapPress * 6.5) * w;
  return [x + dx, y + dy];
}

/** 动态弯曲刷头外轮廓路径（与官方 Logo 静止几何 1:1 吻合）。 */
export function buildCurvedHeadPath(bend: number, splay: number, tapPress: number = 0): string {
  const p = (x: number, y: number) => warpBristlePoint(x, y, bend, splay, tapPress);
  const rStart = p(160, 128);
  const rC1 = p(165.3, 143.5);
  const rC2 = p(170.7, 159.0);
  const rEnd = p(176, 174);
  const rBotC1 = p(179, 183);
  const rBotC2 = p(172, 190);
  const rBot = p(162, 190);
  const botMid = p(128, 190 + Math.abs(bend) * 0.055 + tapPress * 1.4);
  const lBot = p(94, 190);
  const lBotC1 = p(84, 190);
  const lBotC2 = p(77, 183);
  const lEnd = p(80, 174);
  const lC1 = p(85.3, 159.0);
  const lC2 = p(90.7, 143.5);
  const lStart = p(96, 128);

  return [
    `M ${f2(lStart[0])} ${f2(lStart[1])}`,
    `C 96 121 102 118 110 118`,
    `L 146 118`,
    `C 154 118 160 121 ${f2(rStart[0])} ${f2(rStart[1])}`,
    `C ${f2(rC1[0])} ${f2(rC1[1])} ${f2(rC2[0])} ${f2(rC2[1])} ${f2(rEnd[0])} ${f2(rEnd[1])}`,
    `C ${f2(rBotC1[0])} ${f2(rBotC1[1])} ${f2(rBotC2[0])} ${f2(rBotC2[1])} ${f2(rBot[0])} ${f2(rBot[1])}`,
    `Q ${f2(botMid[0])} ${f2(botMid[1])} ${f2(lBot[0])} ${f2(lBot[1])}`,
    `C ${f2(lBotC1[0])} ${f2(lBotC1[1])} ${f2(lBotC2[0])} ${f2(lBotC2[1])} ${f2(lEnd[0])} ${f2(lEnd[1])}`,
    `C ${f2(lC1[0])} ${f2(lC1[1])} ${f2(lC2[0])} ${f2(lC2[1])} ${f2(lStart[0])} ${f2(lStart[1])}`,
    `Z`,
  ].join(' ');
}

/** 同步弯曲的刷毛透明缺口路径。 */
export function buildCurvedNotchPath(
  xTop: number,
  yTop: number,
  xBot: number,
  yBot: number,
  bend: number,
  splay: number,
  tapPress: number = 0,
): string {
  const a = warpBristlePoint(xTop, yTop, bend, splay, tapPress);
  const mid = warpBristlePoint((xTop + xBot) * 0.5, (yTop + yBot) * 0.5, bend, splay, tapPress);
  const b = warpBristlePoint(xBot, yBot, bend, splay, tapPress);
  return `M ${f2(a[0])} ${f2(a[1])} Q ${f2(mid[0])} ${f2(mid[1])} ${f2(b[0])} ${f2(b[1])}`;
}

export const STATIC_HEAD_PATH = buildCurvedHeadPath(0, 0, 0);
export const STATIC_NOTCH_1_PATH = buildCurvedNotchPath(117, 165, 113, 195, 0, 0, 0);
export const STATIC_NOTCH_2_PATH = buildCurvedNotchPath(139, 165, 143, 195, 0, 0, 0);

/** 单颗缓存方块的抛物线起跳 + 干脆微弹落位。 */
export function computeBlockImpulse(
  u: number,
  triggerU: number,
  kickX: number,
  kickY: number,
  kickRot: number,
  dur: number = 0.32,
): BlockImpulse {
  let elapsed = u - triggerU;
  if (elapsed < 0) elapsed += 1;
  if (elapsed <= 0 || elapsed >= dur) {
    return { x: 0, y: 0, rot: 0, scale: 1 };
  }
  const t = elapsed / dur;
  if (t < 0.78) {
    const k = t / 0.78;
    const arc = 4 * k * (1 - k);
    const horiz = Math.sin(k * Math.PI * 0.88);
    return { x: kickX * horiz, y: kickY * arc, rot: kickRot * arc, scale: 1 + 0.08 * arc };
  }
  const b = (t - 0.78) / 0.22;
  const bounce = Math.sin(b * Math.PI);
  return {
    x: kickX * 0.12 * (1 - b),
    y: kickY * 0.1 * bounce,
    rot: kickRot * 0.08 * bounce,
    scale: 1 - 0.03 * bounce,
  };
}

export function createLogoBroomState(initialScanning: boolean): LogoBroomPhysicsState {
  return {
    targetScan: initialScanning ? 1 : 0,
    scanBlend: initialScanning ? 1 : 0,
    launchAge: 1,
    idleClock: 0,
    phase: 0,
    theta: 0,
    thetaVel: 0,
    tx: 0,
    ty: 0,
    bend: 0,
    bendVel: 0,
    splay: 0,
    splayVel: 0,
    tapPress: 0,
    hoverMix: 0,
    tiltX: 0,
    tiltY: 0,
    dialAngle: 0,
  };
}

/** 固定 1/120 s 子步长推进物理状态。 */
export function stepLogoBroomState(
  state: LogoBroomPhysicsState,
  rawDtSec: number,
  input: LogoBroomStepInput,
): void {
  const dt = clamp(rawDtSec, 0, 0.05);
  if (dt <= 0) return;

  const nextTarget: 0 | 1 = input.scanning ? 1 : 0;
  if (nextTarget !== state.targetScan) {
    state.targetScan = nextTarget;
    if (nextTarget === 1) {
      state.launchAge = 0;
      // 刚悬停预点探后点击开始：直接从首下轻点顺势衔接进入扫描
      state.phase = state.theta > 2.5 ? 0.04 : 0;
    }
  }

  state.idleClock += dt;
  const steps = Math.max(1, Math.ceil(dt / (1 / 120)));
  const h = dt / steps;

  for (let s = 0; s < steps; s += 1) {
    if (state.targetScan > state.scanBlend) {
      state.scanBlend = Math.min(1, state.scanBlend + h / BROOM_SCAN_ENTER_S);
    } else if (state.targetScan < state.scanBlend) {
      state.scanBlend = Math.max(0, state.scanBlend - h / BROOM_SCAN_EXIT_S);
    }

    if (state.launchAge < 1) {
      state.launchAge = Math.min(1, state.launchAge + h / BROOM_LAUNCH_RIPPLE_S);
    }

    const sb = smoothstep(state.scanBlend);
    const activeHover = state.targetScan === 0 && input.hovering ? 1 : 0;
    state.hoverMix += (activeHover - state.hoverMix) * Math.min(1, h * 11);

    const targetTiltX = activeHover ? -input.ptrY * 14 : 0;
    const targetTiltY = activeHover ? input.ptrX * 16 : 0;
    state.tiltX += (targetTiltX - state.tiltX) * Math.min(1, h * 10);
    state.tiltY += (targetTiltY - state.tiltY) * Math.min(1, h * 10);

    if (state.scanBlend > 0.001) {
      const phaseSpeed = lerp(0.35, 1.0, sb);
      state.phase = (state.phase + (h * phaseSpeed) / TAP_FLICK_CYCLE_S) % 1;
    }

    const breathe = Math.sin(state.idleClock * ((Math.PI * 2) / 4.4));
    const readyTargetTheta = activeHover ? 3.8 : 0;
    const readyTargetTx = -2.8 * state.hoverMix;
    const readyTargetTy = breathe * 2.1 + 2.8 * state.hoverMix;
    const readyTap = state.hoverMix * 0.55;

    const kScan = sampleTapFlickKinematics(state.phase);
    const goalTheta = lerp(readyTargetTheta, kScan.theta, sb);
    const goalTx = lerp(readyTargetTx, kScan.tx, sb);
    const goalTy = lerp(readyTargetTy, kScan.ty, sb);
    const contact = lerp(0.55, kScan.contact, sb);

    const prevTheta = state.theta;
    const trackOmega = lerp(18, 42, sb);
    const trackZeta = lerp(0.68, 0.88, sb);
    const accT =
      trackOmega * trackOmega * (goalTheta - state.theta) -
      2 * trackZeta * trackOmega * state.thetaVel;
    state.thetaVel += accT * h;
    state.theta += state.thetaVel * h;

    const followK = Math.min(1, h * lerp(12, 26, sb));
    state.tx += (goalTx - state.tx) * followK;
    state.ty += (goalTy - state.ty) * followK;
    state.tapPress += (lerp(readyTap, kScan.tapPress, sb) - state.tapPress) * Math.min(1, h * 24);

    const realAngVel = (state.theta - prevTheta) / h;
    const targetBend = clamp(realAngVel * lerp(0.095, BEND_GAIN, sb) * contact, -MAX_BEND, MAX_BEND * 0.86);
    const targetSplay = clamp(Math.abs(targetBend) * 0.0046 * contact * sb, 0, 0.1);

    const accB =
      SPRING_OMEGA_BEND * SPRING_OMEGA_BEND * (targetBend - state.bend) -
      2 * SPRING_ZETA_BEND * SPRING_OMEGA_BEND * state.bendVel;
    state.bendVel += accB * h;
    state.bend += state.bendVel * h;

    const accS =
      SPRING_OMEGA_SPLAY * SPRING_OMEGA_SPLAY * (targetSplay - state.splay) -
      2 * SPRING_ZETA_SPLAY * SPRING_OMEGA_SPLAY * state.splayVel;
    state.splayVel += accS * h;
    state.splay += state.splayVel * h;

    state.dialAngle = (state.dialAngle + (360 / 28) * lerp(0.04, 1.0, sb) * h) % 360;
  }
}
