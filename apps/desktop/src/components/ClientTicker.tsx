import { useEffect, useRef, useState } from 'react';
import type { TransitionEvent } from 'react';
import { useI18n } from '../i18n';
import { formatBytes } from '../lib/format';
import { motionDuration, prefersReducedMotion } from '../lib/motion';
import { ClientLogo } from './ClientLogo';
import { PRESENCE_FALLBACK_SLACK_MS } from './Presence';

export interface TickerClient {
  id: string;
  name: string;
  cleanableBytes: number;
  /** 后端分配的真实完成序号；缺省（旧版 sidecar）时按数组顺序。 */
  measuredSeq?: number;
}

/** 与 app.css 的 .ticker-card 宽度 / .ticker-track 间距一致。 */
export const TICKER_CARD_WIDTH = 128;
export const TICKER_GAP = 10;
export const TICKER_STEP = TICKER_CARD_WIDTH + TICKER_GAP;
/** 同屏可见卡片数；挂载数上限为 VISIBLE + 退场中的卡片。 */
export const TICKER_VISIBLE = 5;
/** 相邻两次推入的最小间隔：不小于 --dur-fade，使上一张卡片淡入基本完成后再推下一张。 */
export const TICKER_MIN_GAP_MS = 700;
// shortcut: 视口宽度固定为 5 张卡片宽，窗口比它窄时居中会有偏移；需要自适应时改为测量视口宽度。
const VIEWPORT_WIDTH = TICKER_VISIBLE * TICKER_STEP - TICKER_GAP;

interface Item {
  id: string;
  /** 单调递增的槽位号：卡片绝对定位在 seq * STEP，因此卸载左侧退场卡片不会改变其余卡片的位置。 */
  seq: number;
  leaving: boolean;
}
function admit(prev: Item[], id: string): Item[] {
  const seq = prev.length ? prev[prev.length - 1].seq + 1 : 0;
  const next = [...prev, { id, seq, leaving: false }];
  let live = next.filter((i) => !i.leaving).length;
  return next.map((i) => {
    if (!i.leaving && live > TICKER_VISIBLE) {
      live--;
      return { ...i, leaving: true };
    }
    return i;
  });
}
/**
 * 真实扫描到的客户端传送带：客户端在 scan.progress 里首次变为 measured 且体积大于 0 的那一刻从右侧淡入推入一张卡片，
 * 之前不显示，每个客户端每次扫描最多出现一次，不循环；卡片上的体积随进度原地更新（不重播动画）。
 * 其余卡片以 track 的 transform 过渡整体左移一格，滑出左缘的卡片在遮罩下慢速淡出（--dur-fade），
 * 自身 opacity 过渡结束或兜底超时后卸载。
 * 相邻两次推入至少相隔 TICKER_MIN_GAP_MS：同一次进度里同时出现多个新客户端时，首张立即推入，其余依次排队；
 * 之后到达的客户端若距上次推入已过该间隔则立即推入。滑动与滑入用 --dur-glide。
 * 窗口隐藏或减少动效时不排队、不设定时器，到达即推入。只动画 transform / opacity。
 */
export function ClientTicker({
  clients,
  effectiveTheme,
}: {
  clients: TickerClient[];
  effectiveTheme: 'light' | 'dark';
}) {
  const { t, localizeClientName } = useI18n();
  const [items, setItems] = useState<Item[]>([]);
  const itemsRef = useRef<Item[]>([]);
  const known = useRef(new Set<string>());
  const pending = useRef<string[]>([]);
  const lastPush = useRef(-Infinity);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sweep = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);

  const commit = (next: Item[]) => {
    itemsRef.current = next;
    setItems(next);
  };
  const removeLeaving = () => {
    clearTimeout(sweep.current);
    if (itemsRef.current.some((i) => i.leaving)) commit(itemsRef.current.filter((i) => !i.leaving));
  };
  const isHidden = () => typeof document !== 'undefined' && document.hidden;
  const push = (id: string) => {
    commit(admit(itemsRef.current, id));
    lastPush.current = Date.now();
    clearTimeout(sweep.current);
    sweep.current = setTimeout(removeLeaving, motionDuration('fade') + PRESENCE_FALLBACK_SLACK_MS);
  };
  const drain = () => {
    if (!mounted.current) return;
    clearTimeout(timer.current);
    timer.current = undefined;
    const instant = isHidden() || prefersReducedMotion();
    while (pending.current.length > 0) {
      const wait = lastPush.current + TICKER_MIN_GAP_MS - Date.now();
      if (!instant && wait > 0) {
        timer.current = setTimeout(drain, wait);
        return;
      }
      push(pending.current.shift()!);
    }
  };
  useEffect(() => {
    // 0 字节的客户端不释放任何空间，不出卡；之后若有了体积再作为新到达推入。
    const arrivals = clients
      .map((c, index) => ({ c, index }))
      .filter(({ c }) => c.cleanableBytes > 0 && !known.current.has(c.id))
      // 同一次进度里同时完成的客户端按真实完成序号入队，缺省则保持数组顺序。
      .sort((a, b) => (a.c.measuredSeq ?? a.index) - (b.c.measuredSeq ?? b.index) || a.index - b.index);
    for (const { c } of arrivals) {
      known.current.add(c.id);
      pending.current.push(c.id);
    }
    drain();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clients]);
  useEffect(() => {
    mounted.current = true;
    const onVisibility = () => {
      if (document.hidden) drain();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', onVisibility);
      clearTimeout(timer.current);
      timer.current = undefined;
      clearTimeout(sweep.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const byId = new Map(clients.map((c) => [c.id, c]));
  const live = items.filter((i) => !i.leaving);
  const firstSeq = live[0]?.seq ?? 0;
  // 不足一屏时居中；满屏后随最左侧在场卡片对齐，使退场卡片滑出左缘。
  const shift = (VIEWPORT_WIDTH - live.length * TICKER_STEP + TICKER_GAP) / 2 - firstSeq * TICKER_STEP;

  const handleTransitionEnd = (event: TransitionEvent<HTMLElement>) => {
    if (event.target === event.currentTarget && event.propertyName === 'opacity') removeLeaving();
  };

  return (
    <div className="ticker-row" aria-label={t('hero.ticker.aria')} data-testid="client-ticker">
      <div
        className="ticker-track"
        aria-live="off"
        style={{ transform: `translateX(${shift}px)` }}
      >
        {items.map((item) => {
          const client = byId.get(item.id);
          if (!client) return null;
          return (
            <div
              key={item.id}
              className="ticker-card"
              data-leaving={item.leaving || undefined}
              aria-hidden={item.leaving || undefined}
              onTransitionEnd={item.leaving ? handleTransitionEnd : undefined}
              style={{ left: item.seq * TICKER_STEP }}
            >
              <ClientLogo clientId={client.id} effectiveTheme={effectiveTheme} size={32} />
              <span
                style={{
                  fontSize: 11.5,
                  fontWeight: 600,
                  maxWidth: '100%',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {localizeClientName(client.id, client.name)}
              </span>
              <span className="mono-num" style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-recommended)' }}>
                {formatBytes(client.cleanableBytes)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
