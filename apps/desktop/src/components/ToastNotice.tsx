import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useI18n } from '../i18n';
import './ToastNotice.css';

export type ToastTone = 'info' | 'success' | 'warning' | 'error';

export interface ToastOptions {
  tone?: ToastTone;
  durationMs?: number;
}

export interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

export interface ToastController {
  show: (message: string, options?: ToastOptions) => void;
  info: (message: string, durationMs?: number) => void;
  success: (message: string, durationMs?: number) => void;
  warning: (message: string, durationMs?: number) => void;
  error: (message: string, durationMs?: number) => void;
  dismiss: () => void;
}

const DEFAULT_DURATION_MS = 2600;

const NOOP_CONTROLLER: ToastController = {
  show: () => {},
  info: () => {},
  success: () => {},
  warning: () => {},
  error: () => {},
  dismiss: () => {},
};

const ToastContext = createContext<ToastController>(NOOP_CONTROLLER);

export function useToast(): ToastController {
  return useContext(ToastContext);
}

export interface ToastNoticeProps {
  toast: ToastItem | null;
  onDismiss: () => void;
}

export function ToastNotice({ toast, onDismiss }: ToastNoticeProps) {
  const { t } = useI18n();
  if (!toast) return null;

  const Icon =
    toast.tone === 'success'
      ? CheckCircle2
      : toast.tone === 'warning'
        ? AlertTriangle
        : toast.tone === 'error'
          ? AlertCircle
          : Info;

  return (
    <div
      key={toast.id}
      className={`toast-notice is-${toast.tone}`}
      role={toast.tone === 'error' ? 'alert' : 'status'}
      aria-live={toast.tone === 'error' ? 'assertive' : 'polite'}
      data-testid="toast-notice"
      data-tone={toast.tone}
    >
      <span className="toast-notice-icon" aria-hidden="true">
        <Icon size={15} />
      </span>
      <span className="toast-notice-message">{toast.message}</span>
      <button
        type="button"
        className="toast-notice-close"
        onClick={onDismiss}
        aria-label={t('common.close')}
        data-testid="toast-notice-close"
      >
        <X size={13} />
      </button>
    </div>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<ToastItem | null>(null);
  const nextIdRef = useRef(1);
  const timerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const dismiss = useCallback(() => {
    clearTimer();
    setToast(null);
  }, [clearTimer]);

  const show = useCallback(
    (message: string, options?: ToastOptions) => {
      const tone = options?.tone ?? 'info';
      const durationMs = options?.durationMs ?? DEFAULT_DURATION_MS;
      const id = nextIdRef.current++;
      clearTimer();
      setToast({ id, message, tone });
      if (durationMs > 0) {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setToast((prev) => (prev?.id === id ? null : prev));
        }, durationMs);
      }
    },
    [clearTimer],
  );

  useEffect(() => clearTimer, [clearTimer]);

  const controller = useMemo<ToastController>(
    () => ({
      show,
      info: (message, durationMs) => show(message, { tone: 'info', durationMs }),
      success: (message, durationMs) => show(message, { tone: 'success', durationMs }),
      warning: (message, durationMs) => show(message, { tone: 'warning', durationMs }),
      error: (message, durationMs) => show(message, { tone: 'error', durationMs }),
      dismiss,
    }),
    [dismiss, show],
  );

  return (
    <ToastContext.Provider value={controller}>
      {children}
      <ToastNotice toast={toast} onDismiss={dismiss} />
    </ToastContext.Provider>
  );
}
