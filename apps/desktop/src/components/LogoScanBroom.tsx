import { useEffect, useId, useRef } from 'react';
import type { RefObject } from 'react';
import {
  buildCurvedHeadPath,
  buildCurvedNotchPath,
  clamp,
  computeBlockImpulse,
  createLogoBroomState,
  easeOutCubic,
  f2,
  lerp,
  smoothstep,
  STATIC_HEAD_PATH,
  STATIC_NOTCH_1_PATH,
  STATIC_NOTCH_2_PATH,
  stepLogoBroomState,
} from '../lib/logoBroomPhysics';
import type { LogoBroomPhysicsState } from '../lib/logoBroomPhysics';
import { onReducedMotionChange, prefersReducedMotion } from '../lib/motion';

/** 48 格精密表盘刻度（静态预计算，零每帧开销）。 */
const DIAL_TICKS = Array.from({ length: 48 }, (_, idx) => {
  const angle = (idx / 48) * Math.PI * 2 - Math.PI / 2;
  const major = idx % 4 === 0;
  const r1 = major ? 113 : 116;
  const r2 = 119;
  const cx = 128;
  const cy = 128;
  return {
    idx,
    major,
    x1: (cx + Math.cos(angle) * r1).toFixed(2),
    y1: (cy + Math.sin(angle) * r1).toFixed(2),
    x2: (cx + Math.cos(angle) * r2).toFixed(2),
    y2: (cy + Math.sin(angle) * r2).toFixed(2),
  };
});

const BLOCK_SPECS = [
  { idx: 1, cx: 162, cy: 176, shX: 162, shY: 198, shOp: 0.48, zMul: 4.8, trigger: 0.46, kx: 10.5, ky: -14.0, kr: 18 },
  { idx: 2, cx: 185, cy: 151, shX: 185, shY: 191, shOp: 0.34, zMul: 3.4, trigger: 0.49, kx: 12.0, ky: -16.0, kr: -22 },
  { idx: 3, cx: 187, cy: 183, shX: 187, shY: 202, shOp: 0.44, zMul: 5.8, trigger: 0.52, kx: 13.0, ky: -11.0, kr: 26 },
] as const;

const MOTE_SPECS = [
  { idx: 1, start: 0.44, dur: 0.22, dx: 17, dy: -18 },
  { idx: 2, start: 0.48, dur: 0.22, dx: 22, dy: -13 },
  { idx: 3, start: 0.22, dur: 0.18, dx: -10, dy: -12 },
] as const;

export interface LogoScanBroomProps {
  /** false = 等待扫描（待机微浮 + 悬停 3D 视差预点探）；true = 扫描中（3D 轻点探扫 + 翻挑）。 */
  scanning: boolean;
  /** 外部交互区域（如开始扫描按钮或舞台）是否处于悬停态。 */
  hovering?: boolean;
  /** 归一化光标坐标 [-1, 1]，用于待机态多层 3D 视差倾转。 */
  pointerRef?: RefObject<{ x: number; y: number }>;
  /** 舞台像素尺寸，默认 188。 */
  size?: number;
}

/**
 * 基于 AI Cleaner 官方矢量 Logo 的「轻点探扫（3D 动效）」动画舞台。
 *
 * 特点：
 * - 颜色 100% 读取 `tokens.css` 的 `--logo-*` 语义令牌，无硬编码色值；
 * - 保持单实例 SVG 不销毁，通过 `scanBlend` 实现「等待扫描 ⇄ 扫描中」无缝物理过渡；
 * - `prefers-reduced-motion: reduce` 时立即归位为官方静态 Logo；窗口隐藏时自动暂停 rAF 积分。
 */
interface BroomSvgNodes {
  zBack: Element | null;
  zFront: Element | null;
  dial: Element | null;
  floorGlow: Element | null;
  backRing: Element | null;
  frontRing: Element | null;
  launchRipple: Element | null;
  tapRing1: Element | null;
  tapRing2: Element | null;
  broom: Element | null;
  collar: Element | null;
  head: Element | null;
  notch1: Element | null;
  notch2: Element | null;
  shadow: Element | null;
  trail: Element | null;
  sparkle: Element | null;
  motes: Array<Element | null>;
  blocks: Array<Element | null>;
  blockShadows: Array<Element | null>;
}

function collectSvgNodes(svg: SVGSVGElement): BroomSvgNodes {
  return {
    zBack: svg.querySelector('[data-z-back]'),
    zFront: svg.querySelector('[data-z-front]'),
    dial: svg.querySelector('[data-dial-group]'),
    floorGlow: svg.querySelector('[data-floor-glow]'),
    backRing: svg.querySelector('[data-tap-back-ring]'),
    frontRing: svg.querySelector('[data-tap-front-ring]'),
    launchRipple: svg.querySelector('[data-launch-ripple]'),
    tapRing1: svg.querySelector('[data-tap-ring="1"]'),
    tapRing2: svg.querySelector('[data-tap-ring="2"]'),
    broom: svg.querySelector('[data-broom]'),
    collar: svg.querySelector('[data-collar]'),
    head: svg.querySelector('[data-head]'),
    notch1: svg.querySelector('[data-notch="1"]'),
    notch2: svg.querySelector('[data-notch="2"]'),
    shadow: svg.querySelector('[data-shadow]'),
    trail: svg.querySelector('[data-trail]'),
    sparkle: svg.querySelector('[data-sparkle]'),
    motes: MOTE_SPECS.map((m) => svg.querySelector(`[data-mote="${m.idx}"]`)),
    blocks: BLOCK_SPECS.map((b) => svg.querySelector(`[data-block="${b.idx}"]`)),
    blockShadows: BLOCK_SPECS.map((b) => svg.querySelector(`[data-block-shadow="${b.idx}"]`)),
  };
}

function paintStaticNodes(nodes: BroomSvgNodes, shell: HTMLDivElement | null, isScanning: boolean): void {
  if (shell) shell.style.transform = '';
  nodes.zBack?.setAttribute('transform', '');
  nodes.zFront?.setAttribute('transform', '');
  nodes.dial?.setAttribute('transform', '');
  nodes.dial?.setAttribute('opacity', isScanning ? '0.82' : '0.48');
  nodes.floorGlow?.setAttribute('opacity', isScanning ? '0.85' : '0.55');
  nodes.backRing?.setAttribute('opacity', isScanning ? '0.86' : '0.52');
  nodes.frontRing?.setAttribute('opacity', isScanning ? '0.78' : '0.40');
  nodes.frontRing?.setAttribute('stroke-width', isScanning ? '2.0' : '1.45');
  nodes.launchRipple?.setAttribute('opacity', '0');
  nodes.tapRing1?.setAttribute('opacity', '0');
  nodes.tapRing2?.setAttribute('opacity', '0');
  nodes.trail?.setAttribute('opacity', '0');
  for (const mote of nodes.motes) mote?.setAttribute('opacity', '0');
  nodes.broom?.setAttribute('transform', '');
  nodes.collar?.setAttribute('transform', '');
  nodes.head?.setAttribute('d', STATIC_HEAD_PATH);
  nodes.notch1?.setAttribute('d', STATIC_NOTCH_1_PATH);
  nodes.notch2?.setAttribute('d', STATIC_NOTCH_2_PATH);
  nodes.shadow?.setAttribute('transform', '');
  nodes.shadow?.setAttribute('opacity', '0.62');
  nodes.sparkle?.setAttribute('transform', '');
  nodes.sparkle?.setAttribute('opacity', '0.92');
  BLOCK_SPECS.forEach((b, idx) => {
    nodes.blocks[idx]?.setAttribute('transform', '');
    nodes.blockShadows[idx]?.setAttribute('transform', '');
    nodes.blockShadows[idx]?.setAttribute('opacity', String(b.shOp));
  });
}

function paintFrameNodes(nodes: BroomSvgNodes, shell: HTMLDivElement | null, st: LogoBroomPhysicsState): void {
  const sb = smoothstep(st.scanBlend);
  const u = st.phase;
  const tSec = st.idleClock;

  const headD = buildCurvedHeadPath(st.bend, st.splay, st.tapPress);
  const notch1D = buildCurvedNotchPath(117, 165, 113, 195, st.bend, st.splay, st.tapPress);
  const notch2D = buildCurvedNotchPath(139, 165, 143, 195, st.bend, st.splay, st.tapPress);
  const collarRot = clamp(-st.bend * 0.085, -1.8, 1.8);

  const readyPx = st.tiltY / 16 + Math.cos(tSec * 0.9) * 0.22;
  const readyPy = -st.tiltX / 14 + Math.sin(tSec * 1.1) * 0.16;
  const scanPx = -st.theta * 0.055;
  const scanPy = st.ty * 0.065;
  const px = lerp(readyPx, scanPx, sb);
  const py = lerp(readyPy, scanPy, sb);

  const flickForward = u >= 0.36 && u <= 0.58 ? Math.sin(((u - 0.36) / 0.22) * Math.PI) : 0;
  const returnBack = u > 0.58 && u <= 0.86 ? Math.sin(((u - 0.58) / 0.28) * Math.PI) : 0;
  const zScale = 1 + (st.tapPress * 0.045 + flickForward * 0.075 - returnBack * 0.045) * sb;

  if (shell) {
    const readyRx = 6 + Math.sin(tSec * 1.2) * 2.4 + st.tiltX + st.hoverMix * 4.5;
    const readyRy = Math.cos(tSec * 0.9) * 4.2 + st.tiltY;
    const scanRx = 8 + st.tapPress * 8.5 - st.ty * 0.85;
    const scanRy = -st.theta * 1.15;
    shell.style.transform = `rotateX(${f2(lerp(readyRx, scanRx, sb))}deg) rotateY(${f2(lerp(readyRy, scanRy, sb))}deg)`;
  }

  nodes.zBack?.setAttribute('transform', `translate(${f2(-px * 5.2)} ${f2(-py * 3.5)})`);
  nodes.zFront?.setAttribute('transform', `translate(${f2(px * 6.4)} ${f2(py * 4.0)})`);

  if (nodes.dial) {
    nodes.dial.setAttribute('transform', `rotate(${f2(st.dialAngle)} 128 128)`);
    nodes.dial.setAttribute('opacity', f2(lerp(0.46 + st.hoverMix * 0.28, 0.86, sb)));
  }

  nodes.floorGlow?.setAttribute('opacity', f2(lerp(0.55 + st.hoverMix * 0.18, 0.94, sb)));
  if (nodes.frontRing) {
    nodes.frontRing.setAttribute('opacity', f2(lerp(0.38 + st.hoverMix * 0.3, 0.84, sb)));
    nodes.frontRing.setAttribute('stroke-width', f2(lerp(1.45, 2.15, sb)));
  }
  nodes.backRing?.setAttribute('opacity', f2(lerp(0.52, 0.92, sb)));

  if (nodes.launchRipple) {
    if (st.launchAge < 1) {
      const k = easeOutCubic(st.launchAge);
      nodes.launchRipple.setAttribute(
        'transform',
        `translate(128 178) rotate(-8) scale(${f2(0.74 + k * 0.56)}) translate(-128 -178)`,
      );
      nodes.launchRipple.setAttribute('opacity', f2((1 - k) * 0.58));
    } else {
      nodes.launchRipple.setAttribute('opacity', '0');
    }
  }

  if (sb > 0.15) {
    for (const item of [
      { el: nodes.tapRing1, start: 0.06 },
      { el: nodes.tapRing2, start: 0.2 },
    ]) {
      if (!item.el) continue;
      let e = u - item.start;
      if (e < 0) e += 1;
      if (e > 0.24) {
        item.el.setAttribute('opacity', '0');
        continue;
      }
      const k = easeOutCubic(e / 0.24);
      item.el.setAttribute(
        'transform',
        `translate(118 196) scale(${f2(0.75 + k * 2.15)}) translate(-118 -196)`,
      );
      item.el.setAttribute('opacity', f2((1 - k) * 0.78 * sb));
    }
  } else {
    if (nodes.tapRing1) {
      nodes.tapRing1.setAttribute(
        'transform',
        `translate(118 196) scale(${f2(0.8 + st.hoverMix * 1.45)}) translate(-118 -196)`,
      );
      nodes.tapRing1.setAttribute('opacity', f2(st.hoverMix * 0.56 * (1 - sb)));
    }
    nodes.tapRing2?.setAttribute('opacity', '0');
  }

  const bOffX = px * 1.8 * (1 - sb);
  const bOffY = py * 1.4 * (1 - sb);
  nodes.broom?.setAttribute(
    'transform',
    `translate(${f2(st.tx + bOffX)} ${f2(st.ty + bOffY)}) translate(128 128) scale(${f2(zScale)}) translate(-128 -128) rotate(${f2(st.theta)} 170 70)`,
  );
  nodes.collar?.setAttribute('transform', `rotate(${f2(collarRot)} 128 118)`);
  nodes.head?.setAttribute('d', headD);
  nodes.notch1?.setAttribute('d', notch1D);
  nodes.notch2?.setAttribute('d', notch2D);

  if (nodes.shadow) {
    const liftRatio = clamp(-st.ty / 8, -0.45, 1);
    const shadowX = st.tx * 0.8 - st.theta * 0.4;
    const shadowScale = 0.97 - liftRatio * 0.14 + Math.abs(st.bend) * 0.003 + st.tapPress * 0.08;
    const shadowOpacity = clamp(lerp(0.62, 0.74, sb) - liftRatio * 0.22 + st.tapPress * 0.12, 0.26, 0.86);
    nodes.shadow.setAttribute(
      'transform',
      `translate(${f2(shadowX)} 0) translate(124 206) scale(${f2(shadowScale)} 1) translate(-124 -206)`,
    );
    nodes.shadow.setAttribute('opacity', f2(shadowOpacity));
  }

  if (nodes.trail) {
    if (sb > 0.05 && u > 0.42 && u < 0.6) {
      const k = (u - 0.42) / 0.18;
      nodes.trail.setAttribute('transform', `translate(${f2(-10 + 24 * easeOutCubic(k))} 0)`);
      nodes.trail.setAttribute('opacity', f2(Math.sin(k * Math.PI) * 0.66 * sb));
    } else {
      nodes.trail.setAttribute('opacity', '0');
    }
  }

  MOTE_SPECS.forEach((m, idx) => {
    const el = nodes.motes[idx];
    if (!el) return;
    if (sb < 0.08) {
      el.setAttribute('opacity', '0');
      return;
    }
    let e = u - m.start;
    if (e < 0) e += 1;
    if (e > m.dur) {
      el.setAttribute('opacity', '0');
      return;
    }
    const k = e / m.dur;
    const ease = easeOutCubic(k);
    el.setAttribute('transform', `translate(${f2(m.dx * ease)} ${f2(m.dy * ease)})`);
    el.setAttribute('opacity', f2(Math.sin(k * Math.PI) * 0.88 * sb));
  });

  if (nodes.sparkle) {
    const breathe = Math.sin(tSec * ((Math.PI * 2) / 4.4));
    const rScale = 0.96 + breathe * 0.03 + st.hoverMix * 0.14;
    const rRot = st.hoverMix * 22;
    let sScale = 0.96;
    let sRot = 0;
    let sOp = 0.86;
    let ge = u - 0.52;
    if (ge < 0) ge += 1;
    if (ge < 0.26) {
      const k = ge / 0.26;
      const pulse = Math.sin(Math.pow(k, 0.72) * Math.PI);
      sScale = 0.96 + 0.23 * pulse;
      sRot = 45 * easeOutCubic(k);
      sOp = 0.86 + 0.14 * pulse;
    }
    nodes.sparkle.setAttribute(
      'transform',
      `translate(${f2(80 + px * 5.0)} ${f2(82 + py * 3.4)}) rotate(${f2(lerp(rRot, sRot, sb))}) scale(${f2(lerp(rScale, sScale, sb))}) translate(-80 -82)`,
    );
    nodes.sparkle.setAttribute('opacity', f2(lerp(clamp(0.84 + st.hoverMix * 0.16, 0.8, 1), sOp, sb)));
  }

  const tVib = u < 0.28 ? Math.sin(u * Math.PI * 14) * 1.4 : 0;
  const readyOffsets = [
    { x: 1.8 * st.hoverMix, y: -2.2 * st.hoverMix, rot: 5 * st.hoverMix, scale: 1 },
    { x: 2.4 * st.hoverMix, y: -3.0 * st.hoverMix, rot: -6 * st.hoverMix, scale: 1 },
    { x: 2.2 * st.hoverMix, y: -1.6 * st.hoverMix, rot: 7 * st.hoverMix, scale: 1 },
  ];
  const vibWeight = [1, 0.7, 0.5];

  BLOCK_SPECS.forEach((b, idx) => {
    const el = nodes.blocks[idx];
    if (!el) return;
    const imp = computeBlockImpulse(u, b.trigger, b.kx, b.ky, b.kr, 0.32);
    const scanY = imp.y - Math.abs(tVib) * vibWeight[idx];
    const rOff = readyOffsets[idx];
    const dx = lerp(rOff.x, imp.x, sb);
    const dy = lerp(rOff.y, scanY, sb);
    const rot = lerp(rOff.rot, imp.rot, sb);
    const sc = lerp(rOff.scale, imp.scale, sb);

    const lift = clamp(-dy / 16, 0, 1.2) * sb;
    const zX = px * lerp(b.zMul, 3.6, sb);
    const zY = py * lerp(b.zMul * 0.7, 2.5, sb);
    const perspSc = sc * (1 + lift * 0.18);
    const flipX = 1 - Math.sin(lift * Math.PI) * 0.34;
    const skewY = lerp(px * 7, (b.idx === 2 ? -1 : 1) * lift * 12, sb);

    el.setAttribute(
      'transform',
      `translate(${f2(dx + zX)} ${f2(dy + zY)}) translate(${b.cx} ${b.cy}) rotate(${f2(rot)}) skewY(${f2(skewY)}) scale(${f2(perspSc * flipX)} ${f2(perspSc)}) translate(${-b.cx} ${-b.cy})`,
    );

    const sh = nodes.blockShadows[idx];
    if (sh) {
      const sScale = 1 - lift * 0.36;
      sh.setAttribute(
        'transform',
        `translate(${f2(dx * 0.85 + zX * 0.45)} 0) translate(${b.shX} ${b.shY}) scale(${f2(sScale)} ${f2(sScale)}) translate(${-b.shX} ${-b.shY})`,
      );
      sh.setAttribute('opacity', f2(clamp(b.shOp * (1 - lift * 0.55 - st.hoverMix * 0.14 * (1 - sb)), 0.1, 0.6)));
    }
  });
}

export function LogoScanBroom({
  scanning,
  hovering = false,
  pointerRef,
  size = 188,
}: LogoScanBroomProps) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const shellRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const nodesRef = useRef<BroomSvgNodes | null>(null);

  const stateRef = useRef<LogoBroomPhysicsState>(createLogoBroomState(scanning));
  const inputRef = useRef({ scanning, hovering });
  inputRef.current.scanning = scanning;
  inputRef.current.hovering = hovering;

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const nodes = collectSvgNodes(svg);
    nodesRef.current = nodes;

    let rafId: number | null = null;
    let lastTs = 0;
    let reduced = prefersReducedMotion();

    const stopLoop = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      lastTs = 0;
    };

    const tick = (ts: number) => {
      if (reduced || document.hidden) {
        stopLoop();
        return;
      }
      rafId = requestAnimationFrame(tick);
      if (!lastTs) {
        lastTs = ts;
        paintFrameNodes(nodes, shellRef.current, stateRef.current);
        return;
      }
      const rawDt = (ts - lastTs) / 1000;
      lastTs = ts;
      const ptr = pointerRef?.current ?? { x: 0, y: 0 };
      stepLogoBroomState(stateRef.current, rawDt, {
        scanning: inputRef.current.scanning,
        hovering: inputRef.current.hovering,
        ptrX: ptr.x,
        ptrY: ptr.y,
      });
      paintFrameNodes(nodes, shellRef.current, stateRef.current);
    };

    const startOrStatic = () => {
      if (reduced) {
        stopLoop();
        stateRef.current = createLogoBroomState(inputRef.current.scanning);
        paintStaticNodes(nodes, shellRef.current, inputRef.current.scanning);
        return;
      }
      if (document.hidden) {
        stopLoop();
        return;
      }
      if (rafId === null) {
        rafId = requestAnimationFrame(tick);
      }
    };

    const offReduced = onReducedMotionChange((isReduced) => {
      reduced = isReduced;
      startOrStatic();
    });
    const onVisibility = () => startOrStatic();
    document.addEventListener('visibilitychange', onVisibility);
    startOrStatic();

    return () => {
      stopLoop();
      offReduced();
      document.removeEventListener('visibilitychange', onVisibility);
      nodesRef.current = null;
    };
  }, [pointerRef]);

  // Reduced_Motion 静态模式下同步扫描态开关的样式反馈
  useEffect(() => {
    if (!nodesRef.current || !prefersReducedMotion()) return;
    paintStaticNodes(nodesRef.current, shellRef.current, scanning);
  }, [scanning]);

  const gSparkle = `lb-sp-${uid}`;
  const gHandle = `lb-hd-${uid}`;
  const gCollar = `lb-cl-${uid}`;
  const gHead = `lb-br-${uid}`;
  const gArc = `lb-ar-${uid}`;
  const gFloor = `lb-fl-${uid}`;
  const mHead = `lb-mk-${uid}`;

  return (
    <div
      className="logo-broom-stage"
      style={{ width: size, height: size }}
      aria-hidden="true"
      data-testid="logo-broom-stage"
      data-scanning={scanning ? 'true' : 'false'}
    >
      <div ref={shellRef} className="logo-broom-3d-shell">
        <svg ref={svgRef} className="logo-broom-svg" viewBox="0 0 256 256" focusable="false">
          <defs>
            <linearGradient id={gSparkle} x1="60" y1="62" x2="100" y2="102" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="var(--logo-sparkle-1)" />
              <stop offset="100%" stopColor="var(--logo-sparkle-2)" />
            </linearGradient>
            <linearGradient id={gHandle} x1="128" y1="42" x2="128" y2="128" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="var(--logo-handle-1)" />
              <stop offset="100%" stopColor="var(--logo-handle-2)" />
            </linearGradient>
            <linearGradient id={gCollar} x1="95" y1="118" x2="161" y2="118" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="var(--logo-collar-1)" />
              <stop offset="100%" stopColor="var(--logo-collar-2)" />
            </linearGradient>
            <linearGradient id={gHead} x1="96" y1="118" x2="164" y2="192" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="var(--logo-head-1)" />
              <stop offset="100%" stopColor="var(--logo-head-2)" />
            </linearGradient>
            <linearGradient id={gArc} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="var(--logo-arc-1)" />
              <stop offset="55%" stopColor="var(--logo-arc-2)" />
              <stop offset="100%" stopColor="var(--logo-arc-3)" />
            </linearGradient>
            <radialGradient id={gFloor} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="var(--logo-floor-glow-1)" />
              <stop offset="55%" stopColor="var(--logo-floor-glow-2)" />
              <stop offset="100%" stopColor="transparent" />
            </radialGradient>
            <mask id={mHead} maskUnits="userSpaceOnUse" x="-50" y="-50" width="356" height="356">
              <rect x="-50" y="-50" width="356" height="356" fill="#ffffff" />
              <path
                data-notch="1"
                d={STATIC_NOTCH_1_PATH}
                fill="none"
                stroke="#000000"
                strokeWidth="7.5"
                strokeLinecap="round"
              />
              <path
                data-notch="2"
                d={STATIC_NOTCH_2_PATH}
                fill="none"
                stroke="#000000"
                strokeWidth="7.5"
                strokeLinecap="round"
              />
            </mask>
          </defs>

          {/* 后景 Z 平面：精密刻度盘 + 透视地面柔光 + 后半探测环 + 声呐微纹 */}
          <g data-z-back="">
            <g data-dial-group="" opacity={scanning ? '0.82' : '0.48'}>
              {DIAL_TICKS.map((tick) => (
                <line
                  key={tick.idx}
                  x1={tick.x1}
                  y1={tick.y1}
                  x2={tick.x2}
                  y2={tick.y2}
                  stroke={tick.major ? 'var(--logo-dial-tick-major)' : 'var(--logo-dial-tick)'}
                  strokeWidth={tick.major ? 1.45 : 0.95}
                  strokeLinecap="round"
                />
              ))}
            </g>
            <ellipse
              data-floor-glow=""
              cx="128"
              cy="192"
              rx="76"
              ry="21"
              fill={`url(#${gFloor})`}
              opacity={scanning ? '0.85' : '0.55'}
            />
            <g transform="rotate(-8 128 178)">
              <path
                data-tap-back-ring=""
                d="M 38 178 A 90 27 0 0 1 218 178"
                fill="none"
                stroke="var(--logo-ring-track)"
                strokeWidth="1.25"
                strokeDasharray="3 4"
                opacity={scanning ? '0.86' : '0.52'}
              />
            </g>
            <ellipse
              data-tap-ring="1"
              cx="118"
              cy="196"
              rx="22"
              ry="7.2"
              fill="none"
              stroke="var(--logo-sonar-1)"
              strokeWidth="2.1"
              opacity="0"
            />
            <ellipse
              data-tap-ring="2"
              cx="118"
              cy="196"
              rx="22"
              ry="7.2"
              fill="none"
              stroke="var(--logo-sonar-2)"
              strokeWidth="1.9"
              opacity="0"
            />
          </g>

          {/* 启动瞬间的透视脉冲波 */}
          <ellipse
            data-launch-ripple=""
            cx="128"
            cy="178"
            rx="88"
            ry="26"
            transform="rotate(-8 128 178)"
            fill="none"
            stroke={`url(#${gArc})`}
            strokeWidth="2.4"
            opacity="0"
          />

          {/* 扫帚地面柔影 */}
          <ellipse data-shadow="" cx="124" cy="206" rx="44" ry="6.2" fill="var(--logo-ground-shadow)" opacity="0.62" />

          {/* 扫风轨迹与细微尘粒 */}
          <g data-trail="" opacity="0" fill="none" stroke={`url(#${gArc})`} strokeLinecap="round">
            <path d="M 84 185 Q 114 197 146 189" strokeWidth="2.1" opacity="0.72" />
            <path d="M 96 194 Q 118 202 138 197" strokeWidth="1.35" opacity="0.45" />
          </g>
          <circle data-mote="1" cx="122" cy="184" r="2.5" fill="var(--logo-mote-1)" opacity="0" />
          <circle data-mote="2" cx="138" cy="188" r="2.0" fill="var(--logo-mote-2)" opacity="0" />
          <circle data-mote="3" cx="148" cy="176" r="1.8" fill="var(--logo-mote-3)" opacity="0" />

          {/* 左上角四角星芒 */}
          <g data-sparkle="" className="logo-broom-blend">
            <path
              d="M 80 57.5 Q 87.2 74.8 104.5 82 Q 87.2 89.2 80 106.5 Q 72.8 89.2 55.5 82 Q 72.8 74.8 80 57.5 Z"
              fill={`url(#${gSparkle})`}
            />
          </g>

          {/* 物理扫帚主体 */}
          <g data-broom="">
            <g transform="rotate(38 134 128)">
              <rect
                className="logo-broom-blend"
                x="114"
                y="42"
                width="28"
                height="86"
                rx="14"
                fill={`url(#${gHandle})`}
              />
              <g data-collar="" className="logo-broom-blend">
                <rect x="95" y="106" width="66" height="24" rx="12" fill={`url(#${gCollar})`} />
              </g>
              <path
                data-head=""
                className="logo-broom-blend"
                d={STATIC_HEAD_PATH}
                fill={`url(#${gHead})`}
                mask={`url(#${mHead})`}
              />
            </g>
          </g>

          {/* 前景 Z 平面：前半探测高光环 */}
          <g data-z-front="" pointerEvents="none">
            <g transform="rotate(-8 128 178)">
              <path
                data-tap-front-ring=""
                d="M 38 178 A 90 27 0 0 0 218 178"
                fill="none"
                stroke={`url(#${gArc})`}
                strokeWidth={scanning ? '2.0' : '1.45'}
                strokeLinecap="round"
                opacity={scanning ? '0.78' : '0.40'}
              />
            </g>
          </g>

          {/* 三颗 AI 缓存方块及其 3D 分离地面投影 */}
          <ellipse
            data-block-shadow="1"
            cx="162"
            cy="198"
            rx="12"
            ry="3.8"
            fill="var(--logo-ground-shadow)"
            opacity="0.48"
          />
          <ellipse
            data-block-shadow="2"
            cx="185"
            cy="191"
            rx="9.5"
            ry="3.0"
            fill="var(--logo-ground-shadow)"
            opacity="0.34"
          />
          <ellipse
            data-block-shadow="3"
            cx="187"
            cy="202"
            rx="7.5"
            ry="2.4"
            fill="var(--logo-ground-shadow)"
            opacity="0.44"
          />
          <g data-block="1">
            <rect
              className="logo-broom-blend"
              x="150"
              y="164"
              width="24"
              height="24"
              rx="7"
              transform="rotate(14 162 176)"
              fill="var(--logo-block-violet)"
            />
          </g>
          <g data-block="2">
            <rect
              className="logo-broom-blend"
              x="176"
              y="142"
              width="18"
              height="18"
              rx="5.5"
              transform="rotate(-12 185 151)"
              fill="var(--logo-block-coral)"
            />
          </g>
          <g data-block="3">
            <rect
              className="logo-broom-blend"
              x="180"
              y="176"
              width="14"
              height="14"
              rx="4.5"
              transform="rotate(24 187 183)"
              fill="var(--logo-block-sky)"
            />
          </g>
        </svg>
      </div>
    </div>
  );
}
