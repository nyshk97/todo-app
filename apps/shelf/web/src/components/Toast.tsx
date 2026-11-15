import { useState, useEffect, useCallback, createContext, useContext, type ReactNode } from "react";

interface ToastAction {
  label: string;
  onClick: () => void;
}

interface ToastItem {
  id: number;
  message: string;
  /** error は失敗の知らせ（赤字）、notice は操作の結果の知らせ（普通の色） */
  tone: "error" | "notice";
  action?: ToastAction;
  durationMs: number;
}

interface ToastContextValue {
  /** 失敗を知らせる（赤字）。onRetry を渡すと「再試行」を出す */
  showToast: (message: string, onRetry?: () => void) => void;
  /** 操作の結果を知らせる（普通の色）。action を渡すと「元に戻す」などのボタンを出す */
  showNotice: (message: string, action?: ToastAction) => void;
}

const ERROR_MS = 5000;
// 「元に戻す」を押せる時間。押し間違いに気づいてから手が届くまでの余裕を見て、エラーより長くする
const NOTICE_MS = 6000;

const ToastContext = createContext<ToastContextValue>({
  showToast: () => {},
  showNotice: () => {},
});

export function useToast() {
  return useContext(ToastContext);
}

let nextId = 0;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const showToast = useCallback((message: string, onRetry?: () => void) => {
    const id = nextId++;
    const action = onRetry ? { label: "再試行", onClick: onRetry } : undefined;
    setToasts((prev) => [...prev, { id, message, tone: "error", action, durationMs: ERROR_MS }]);
  }, []);

  const showNotice = useCallback((message: string, action?: ToastAction) => {
    const id = nextId++;
    setToasts((prev) => [...prev, { id, message, tone: "notice", action, durationMs: NOTICE_MS }]);
  }, []);

  const dismiss = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  return (
    <ToastContext.Provider value={{ showToast, showNotice }}>
      {children}
      <div style={{
        position: "fixed",
        bottom: 20,
        left: "50%",
        transform: "translateX(-50%)",
        display: "flex",
        flexDirection: "column",
        gap: 8,
        zIndex: 9999,
      }}>
        {toasts.map((t) => (
          <ToastItem key={t.id} toast={t} onDismiss={dismiss} />
        ))}
      </div>
    </ToastContext.Provider>
  );
}

function ToastItem({ toast, onDismiss }: { toast: ToastItem; onDismiss: (id: number) => void }) {
  useEffect(() => {
    const timer = setTimeout(() => onDismiss(toast.id), toast.durationMs);
    return () => clearTimeout(timer);
  }, [toast.id, toast.durationMs, onDismiss]);

  return (
    <div style={{
      position: "relative",
      overflow: "hidden",
      background: "var(--bg-elevated)",
      border: "1px solid var(--border-standard)",
      borderRadius: "var(--radius-md)",
      padding: "8px 12px",
      display: "flex",
      alignItems: "center",
      gap: 10,
      boxShadow: "0 4px 12px rgba(0,0,0,0.4)",
      minWidth: 240,
    }}>
      <span style={{
        fontSize: 13,
        color: toast.tone === "error" ? "var(--color-red)" : "var(--text-primary)",
        flex: 1,
      }}>
        {toast.message}
      </span>
      {toast.action && (
        <button
          onClick={() => {
            onDismiss(toast.id);
            toast.action?.onClick();
          }}
          style={{
            padding: "3px 10px",
            borderRadius: "var(--radius-sm)",
            border: "1px solid var(--border-standard)",
            background: "rgba(255,255,255,0.04)",
            color: "var(--accent-bright)",
            fontSize: 12,
            fontWeight: 510,
            whiteSpace: "nowrap",
            cursor: "pointer",
          }}
        >
          {toast.action.label}
        </button>
      )}
      <button
        onClick={() => onDismiss(toast.id)}
        style={{
          background: "transparent",
          border: "none",
          color: "var(--text-quaternary)",
          fontSize: 14,
          cursor: "pointer",
          padding: "0 2px",
        }}
      >
        ✕
      </button>
      {/* 消えるまでの残り時間（「元に戻す」が押せる間） */}
      {toast.tone === "notice" && (
        <span
          aria-hidden
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            height: 2,
            background: "rgba(255,255,255,0.3)",
            transformOrigin: "left",
            animation: `toast-countdown ${toast.durationMs}ms linear forwards`,
          }}
        />
      )}
    </div>
  );
}
