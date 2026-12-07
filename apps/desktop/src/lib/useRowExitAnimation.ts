import { useCallback, useEffect, useRef, useState } from 'react';
import { motionDuration } from './motion';

export interface RowExitController {
  /** 正在播放退出动画、等待真正执行操作的行 id。 */
  leavingIds: ReadonlySet<string>;
  /**
   * 标记某行开始退场：先播放 `motion-row-out`，经过退出时长后再执行 `onExited`。
   * 同一行重复触发会被忽略；`onExited` 失败时自动撤回标记，让该行重新出现。
   */
  beginExit: (id: string, onExited: () => void | Promise<void>) => void;
  /** 丢弃已不在数据里的行标记（操作成功后记录被移除时调用）。 */
  pruneLeaving: (presentIds: Iterable<string>) => void;
  /** 清空退出标记并取消所有挂起的定时器（批量操作前调用）。 */
  resetExits: () => void;
}

/**
 * 列表行「先退场动画、后执行操作」的共享逻辑。
 * ExcludedItemsView（恢复）与 CleanupHistoryView（删除记录）此前各写了一份完全相同的实现。
 */
export function useRowExitAnimation(): RowExitController {
  const [leavingIds, setLeavingIds] = useState<Set<string>>(() => new Set());
  const exitTimersRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);

  const clearPendingTimers = useCallback(() => {
    for (const timer of exitTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    exitTimersRef.current.clear();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPendingTimers();
    };
  }, [clearPendingTimers]);

  const beginExit = useCallback(
    (id: string, onExited: () => void | Promise<void>) => {
      if (exitTimersRef.current.has(id)) return;
      setLeavingIds((prev) => {
        if (prev.has(id)) return prev;
        const next = new Set(prev);
        next.add(id);
        return next;
      });
      const timer = window.setTimeout(() => {
        exitTimersRef.current.delete(id);
        void Promise.resolve(onExited()).catch(() => {
          if (!mountedRef.current) return;
          setLeavingIds((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        });
      }, motionDuration('exit'));
      exitTimersRef.current.set(id, timer);
    },
    [],
  );

  const pruneLeaving = useCallback((presentIds: Iterable<string>) => {
    const present = new Set(presentIds);
    setLeavingIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set([...prev].filter((id) => present.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, []);

  const resetExits = useCallback(() => {
    clearPendingTimers();
    setLeavingIds(new Set());
  }, [clearPendingTimers]);

  return { leavingIds, beginExit, pruneLeaving, resetExits };
}
