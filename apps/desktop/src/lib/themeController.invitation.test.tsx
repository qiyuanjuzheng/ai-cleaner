import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SettingsPatch } from '../rpc/types';
import { ThemeProvider, useThemeController, type ThemeControllerValue } from './themeController';
import type { ThemeState } from './themeState';

const DEFAULT_STATE: ThemeState = { themeId: 'default', appearanceMode: 'system', systemDark: false };
const KIROWEEN_STATE: ThemeState = { themeId: 'kiroween', appearanceMode: 'dark', systemDark: false };
const IN_SEASON = new Date(2026, 10, 1, 12, 0);
const OUT_OF_SEASON = new Date(2026, 6, 1, 12, 0);

function setup({
  initialState = DEFAULT_STATE,
  promptYear = Promise.resolve(null),
  date = IN_SEASON,
  failWrite = false,
}: {
  initialState?: ThemeState;
  promptYear?: Promise<number | null | undefined>;
  date?: Date;
  failWrite?: boolean;
} = {}) {
  const writes: SettingsPatch[] = [];
  const setSettings = vi.fn(async (patch: SettingsPatch) => {
    writes.push(patch);
    if (failWrite && 'seasonalPromptYear' in patch) throw new Error('settings.json not writable');
    return { appearanceMode: 'system' as const, themeId: 'default' as const, seasonalPromptYear: null, language: 'system' as const };
  });
  const controller: { current: ThemeControllerValue | null } = { current: null };
  function Probe() {
    controller.current = useThemeController();
    return null;
  }
  render(
    <ThemeProvider
      core={{ setSettings }}
      initialState={initialState}
      seasonalPromptYear={promptYear}
      now={() => date}
    >
      <Probe />
    </ThemeProvider>,
  );
  const ctl = () => controller.current as ThemeControllerValue;
  return { ctl, writes };
}

const flush = () => act(async () => {});

describe('ThemeController 季节邀请状态机（需求 7.1、7.3、7.4、7.7、7.9、7.10、7.13）', () => {
  afterEach(() => vi.restoreAllMocks());

  it('季节内启动且本年未显示：显示并立即记录本年已显示', async () => {
    const { ctl, writes } = setup();
    expect(ctl().invitation).toBe('none');
    await flush();
    expect(ctl().invitation).toBe('shown');
    expect(writes).toEqual([{ seasonalPromptYear: 2026 }]);
  });

  it('季节外启动、本年已显示、Kiroween 已激活或设置未知：从不产生邀请', async () => {
    for (const options of [
      { date: OUT_OF_SEASON },
      { promptYear: Promise.resolve(2026) },
      { initialState: KIROWEEN_STATE },
      { promptYear: Promise.resolve(undefined) },
    ]) {
      const { ctl, writes } = setup(options);
      await flush();
      expect(ctl().invitation).toBe('none');
      expect(writes).toEqual([]);
    }
  });

  it('扫描或清理进行中保持 pending，结束后显示', async () => {
    let resolveYear: (year: number | null) => void = () => {};
    const promptYear = new Promise<number | null>((resolve) => {
      resolveYear = resolve;
    });
    const { ctl, writes } = setup({ promptYear });
    act(() => ctl().setInvitationBusy(true));
    resolveYear(null);
    await flush();
    expect(ctl().invitation).toBe('pending');
    expect(writes).toEqual([]);
    act(() => ctl().setInvitationBusy(false));
    await flush();
    expect(ctl().invitation).toBe('shown');
    expect(writes).toEqual([{ seasonalPromptYear: 2026 }]);
  });

  it('推迟期间季节结束仍显示：只按启动日期判断', async () => {
    let today = IN_SEASON;
    const writes: SettingsPatch[] = [];
    const controller: { current: ThemeControllerValue | null } = { current: null };
    function Probe() {
      controller.current = useThemeController();
      return null;
    }
    render(
      <ThemeProvider
        core={{ setSettings: async (patch) => (writes.push(patch), { appearanceMode: 'system', themeId: 'default', seasonalPromptYear: null, language: 'system' }) }}
        initialState={DEFAULT_STATE}
        seasonalPromptYear={Promise.resolve(null)}
        now={() => today}
      >
        <Probe />
      </ThemeProvider>,
    );
    act(() => controller.current?.setInvitationBusy(true));
    await flush();
    expect(controller.current?.invitation).toBe('pending');
    today = new Date(2026, 11, 20);
    act(() => controller.current?.setInvitationBusy(false));
    await flush();
    expect(controller.current?.invitation).toBe('shown');
    expect(writes).toEqual([{ seasonalPromptYear: 2026 }]);
  });

  it('pending 期间进入 Kiroween：丢弃邀请且不记录', async () => {
    const { ctl, writes } = setup();
    act(() => ctl().setInvitationBusy(true));
    await flush();
    expect(ctl().invitation).toBe('pending');
    act(() => ctl().selectTheme('kiroween', { source: 'panel' }));
    await flush();
    act(() => ctl().setInvitationBusy(false));
    await flush();
    expect(ctl().invitation).toBe('none');
    expect(writes.some((patch) => 'seasonalPromptYear' in patch)).toBe(false);
  });

  it('记录写入失败：本次运行内置 suppressedThisRun', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ctl } = setup({ failWrite: true });
    await flush();
    expect(ctl().invitation).toBe('shown');
    expect(ctl().invitationSuppressedThisRun).toBe(true);
    act(() => ctl().dismissInvitation());
    expect(ctl().invitation).toBe('suppressed');
  });

  it('关闭保持当前主题；试用切换到 Kiroween', async () => {
    const dismissed = setup();
    await flush();
    act(() => dismissed.ctl().dismissInvitation());
    expect(dismissed.ctl().invitation).toBe('suppressed');
    expect(dismissed.ctl().state.themeId).toBe('default');

    const accepted = setup();
    await flush();
    act(() => accepted.ctl().acceptInvitation());
    await flush();
    expect(accepted.ctl().invitation).toBe('suppressed');
    expect(accepted.ctl().choice).toBe('kiroween');
    expect(accepted.writes).toContainEqual({ themeId: 'kiroween', appearanceMode: 'system' });
  });
});
