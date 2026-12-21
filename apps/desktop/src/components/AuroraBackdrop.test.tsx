import path from 'node:path';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { readCssWithImports } from '../test/readCss';
import { AuroraBackdrop } from './AuroraBackdrop';

const appCss = readCssWithImports(path.resolve(__dirname, '../styles/app.css'));

/** 取出 `@keyframes <name> { ... }` 的主体（两层花括号）。 */
function keyframesBody(name: string): string {
  const start = appCss.indexOf(`@keyframes ${name} {`);
  expect(start, `missing @keyframes ${name}`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = appCss.indexOf('{', start); i < appCss.length; i += 1) {
    if (appCss[i] === '{') depth += 1;
    if (appCss[i] === '}') depth -= 1;
    if (depth === 0) return appCss.slice(start, i + 1);
  }
  throw new Error(`unterminated @keyframes ${name}`);
}

describe('AuroraBackdrop', () => {
  it('renders three decorative blobs tinted by the active accent', () => {
    render(<AuroraBackdrop accent="var(--client-accent-cursor)" />);
    const root = screen.getByTestId('aurora-backdrop');
    expect(root).toHaveAttribute('aria-hidden', 'true');
    expect(root.style.getPropertyValue('--aurora-accent')).toBe('var(--client-accent-cursor)');
    expect(root.querySelectorAll('.aurora-blob')).toHaveLength(3);
  });

  it('updates the tint when the accent changes', () => {
    const { rerender } = render(<AuroraBackdrop accent="var(--fill-recommended)" />);
    rerender(<AuroraBackdrop accent="var(--fill-excluded)" />);
    expect(screen.getByTestId('aurora-backdrop').style.getPropertyValue('--aurora-accent')).toBe(
      'var(--fill-excluded)'
    );
  });

  it('drifts using only transform and opacity', () => {
    for (const name of ['aurora-drift-a', 'aurora-drift-b', 'aurora-drift-c']) {
      const props = [...keyframesBody(name).matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
      expect(props.length).toBeGreaterThan(0);
      expect(new Set(props)).toEqual(new Set(['transform', 'opacity']));
    }
  });

  it('colors blobs from the aurora tokens and stops drifting under reduced motion', () => {
    expect(appCss).toMatch(/\.aurora-blob-a\s*\{[^}]*var\(--aurora-a\)[^}]*var\(--aurora-accent/);
    expect(appCss).toMatch(/\.aurora-blob-b\s*\{[^}]*var\(--aurora-b\)/);
    expect(appCss).toMatch(/\.aurora-blob-c\s*\{[^}]*var\(--aurora-c\)/);
    const motionCss = readCssWithImports(path.resolve(__dirname, '../styles/motion.css'));
    const reduced = motionCss.slice(motionCss.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toMatch(/\.aurora-blob,[\s\S]*?animation:\s*none/);
  });
});
