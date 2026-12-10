import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Check, Copy, Info, TriangleAlert, X } from "lucide-react";

export const cx = (...parts: (string | false | null | undefined)[]) =>
  parts.filter(Boolean).join(" ");

export const FOCUS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring";

type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
  loading?: boolean;
};

export function Button({
  variant = "primary",
  size = "md",
  loading,
  children,
  className,
  ...rest
}: ButtonProps) {
  const variants = {
    primary: "bg-accent text-on-accent hover:bg-accent-hover border border-transparent",
    secondary: "bg-surface text-text border border-border-strong hover:bg-surface-2",
    ghost:
      "bg-transparent text-text-muted hover:bg-surface-2 hover:text-text border border-transparent",
    danger: "bg-danger text-on-danger hover:opacity-90 border border-transparent",
  };
  const sizes = {
    sm: "h-8 px-3 text-sm gap-1.5",
    md: "h-10 px-4 text-base gap-2",
    lg: "h-12 px-5 text-md gap-2",
  };
  return (
    <button
      {...rest}
      disabled={rest.disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        "relative inline-flex select-none items-center justify-center rounded-lg font-semibold",
        "transition-[background-color,color,box-shadow,border-color] duration-150 ease-product",
        "active:scale-[0.985]",
        FOCUS,
        "disabled:pointer-events-none disabled:opacity-45",
        variants[variant],
        sizes[size],
        className
      )}
    >
      {/* Overlay keeps the label width steady while a request is running, so
          the button never reflows under the cursor. */}
      {loading && (
        <span
          aria-hidden="true"
          className="absolute inset-0 grid place-items-center"
        >
          <span className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
        </span>
      )}
      <span className={cx("inline-flex items-center gap-2", loading && "opacity-0")}>{children}</span>
    </button>
  );
}

export function IconButton({
  label,
  children,
  size = "md",
  className,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string; size?: "sm" | "md" | "lg" }) {
  const sizes = { sm: "size-8", md: "size-9", lg: "size-10" };
  return (
    <button
      {...rest}
      aria-label={label}
      title={label}
      className={cx(
        "inline-flex items-center justify-center rounded-md text-text-muted",
        "transition-[color,background-color,transform] duration-150 ease-product active:scale-[0.94]",
        "hover:bg-surface-2 hover:text-text",
        FOCUS,
        "disabled:pointer-events-none disabled:opacity-45",
        sizes[size],
        className
      )}
    >
      {children}
    </button>
  );
}

type InputProps = React.InputHTMLAttributes<HTMLInputElement> & {
  invalid?: boolean;
  leading?: React.ReactNode;
  wrapClassName?: string;
};

export function Input({ invalid, leading, className, wrapClassName, ...rest }: InputProps) {
  return (
    <div className={cx("relative", wrapClassName ?? "w-full")}>
      {leading && (
        <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-text-faint">
          {leading}
        </span>
      )}
      <input
        {...rest}
        aria-invalid={invalid || undefined}
        className={cx(
          "h-10 w-full rounded-md border bg-surface text-base text-text placeholder:text-text-faint",
          "transition-colors duration-100 ease-product",
          "focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25",
          "disabled:bg-surface-2 disabled:text-text-faint",
          invalid ? "border-danger" : "border-border-input",
          leading ? "pl-9 pr-3" : "px-3",
          className
        )}
      />
    </div>
  );
}

export function PasswordField(props: InputProps) {
  const [show, setShow] = useState(false);
  return (
    <div className="relative">
      <Input {...props} type={show ? "text" : "password"} className={cx("pr-10", props.className)} />
      <button
        type="button"
        onClick={() => setShow((s) => !s)}
        aria-label={show ? "Hide password" : "Show password"}
        className={cx(
          "absolute right-1 top-1 grid size-8 place-items-center rounded-md text-text-faint hover:text-text",
          FOCUS
        )}
      >
        {show ? <EyeOffIcon /> : <EyeIcon />}
      </button>
    </div>
  );
}

function EyeIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function EyeOffIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M9 9a3 3 0 0 0 4.2 4.2" />
      <path d="M2 12s3.5-7 10-7c2 0 3.8.7 5.3 1.8M22 12s-3.5 7-10 7c-2 0-3.8-.7-5.3-1.8" />
      <path d="m3 3 18 18" />
    </svg>
  );
}

export function Toggle({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange?: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange?.(!checked)}
      className={cx(
        "relative inline-flex h-6 w-10 shrink-0 items-center rounded-full transition-colors duration-100 ease-product",
        checked ? "bg-accent" : "bg-border-strong",
        "disabled:pointer-events-none disabled:opacity-45",
        FOCUS
      )}
    >
      <span
        className={cx(
          "absolute size-5 rounded-full bg-white shadow-card transition-transform duration-100 ease-product",
          checked ? "translate-x-[18px]" : "translate-x-0.5"
        )}
      />
    </button>
  );
}

const badgeTones = {
  neutral: "bg-surface-3 text-text-muted",
  success: "bg-success-soft text-success",
  warning: "bg-warning-soft text-warning",
  danger: "bg-danger-soft text-danger",
  info: "bg-info-soft text-info",
  accent: "bg-accent-soft text-accent",
};

export function Badge({
  tone = "neutral",
  children,
}: {
  tone?: keyof typeof badgeTones;
  children: React.ReactNode;
}) {
  return (
    <span
      className={cx(
        "inline-flex h-6 items-center gap-1 rounded-pill px-2 text-xs font-semibold",
        badgeTones[tone]
      )}
    >
      {children}
    </span>
  );
}

export function StatusBadge({
  tone = "neutral",
  children,
}: {
  tone?: keyof typeof badgeTones;
  children: React.ReactNode;
}) {
  return (
    <Badge tone={tone}>
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {children}
    </Badge>
  );
}

export function Card({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <div className={cx("rounded-xl border border-border bg-surface shadow-card", className)}>
      {children}
    </div>
  );
}

export function Field({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: string;
  hint?: string;
  htmlFor?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="w-full">
      <label htmlFor={htmlFor} className="mb-1.5 block text-sm font-semibold text-text">
        {label}
      </label>
      {children}
      {hint && <p className="mt-1 text-xs text-text-muted">{hint}</p>}
    </div>
  );
}

export function CopyField({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex h-10 items-center gap-2 rounded-md border border-border-input bg-surface pl-3 pr-1">
      <code className="min-w-0 flex-1 truncate font-mono text-sm text-text">{value}</code>
      <IconButton
        label={copied ? "Copied" : label}
        size="sm"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
          } catch {
            /* clipboard can be unavailable on http origins */
          }
        }}
      >
        {copied ? <Check className="size-4 text-success" /> : <Copy className="size-4" />}
      </IconButton>
    </div>
  );
}

export function Alert({
  tone = "danger",
  children,
}: {
  tone?: "danger" | "info" | "warning";
  children: React.ReactNode;
}) {
  const map = {
    danger: "border-danger/40 bg-danger-soft text-danger",
    warning: "border-warning/40 bg-warning-soft text-warning",
    info: "border-info/40 bg-info-soft text-info",
  };
  const Icon = tone === "info" ? Info : TriangleAlert;
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={cx("flex items-start gap-2 rounded-lg border px-3 py-2 text-sm", map[tone])}
    >
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  body,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  body: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-dashed border-border-strong bg-surface p-8 text-center">
      <span className="mx-auto grid size-10 place-items-center rounded-full bg-surface-2 text-text-muted">
        {icon}
      </span>
      <p className="mt-3 text-sm font-semibold">{title}</p>
      <p className="mx-auto mt-1 max-w-md text-sm text-text-muted">{body}</p>
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("animate-pulse rounded-md bg-surface-3", className)} />;
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description: string;
  actions?: React.ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-text">{title}</h1>
        <p className="mt-0.5 text-sm text-text-muted">{description}</p>
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  width = "max-w-md",
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  width?: string;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const titleId = useId();

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    const focusables = () =>
      panel
        ? Array.from(
            panel.querySelectorAll<HTMLElement>(
              "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])"
            )
          ).filter((el) => !el.hasAttribute("disabled"))
        : [];

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === "Tab") {
        const list = focusables();
        if (list.length === 0) return;
        const first = list[0];
        const last = list[list.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", onKey);
    const auto = panel?.querySelector<HTMLElement>("[autofocus]");
    (auto || focusables()[0])?.focus();

    return () => {
      document.removeEventListener("keydown", onKey);
      prev?.focus();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="motion-backdrop absolute inset-0 bg-overlay/40" onClick={onClose} aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={cx(
          "motion-panel relative w-full rounded-2xl border border-border bg-surface p-5 shadow-modal",
          width
        )}
      >
        <div className="flex items-start justify-between gap-4">
          <h2 id={titleId} className="text-md font-semibold text-text">
            {title}
          </h2>
          <IconButton label="Close" size="sm" onClick={onClose}>
            <X className="size-4" />
          </IconButton>
        </div>
        <div className="mt-4">{children}</div>
        {footer && <div className="mt-5 flex justify-end gap-2">{footer}</div>}
      </div>
    </div>
  );
}

export function ConfirmModal({
  open,
  onClose,
  onConfirm,
  title,
  body,
  confirmLabel,
  busy,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  body: string;
  confirmLabel: string;
  busy?: boolean;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      width="max-w-sm"
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" size="sm" onClick={onConfirm} loading={busy}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p className="text-sm text-text-muted">{body}</p>
    </Modal>
  );
}

type ToastTone = "success" | "error" | "info";
type ToastItem = { id: number; message: string; tone: ToastTone };

const ToastCtx = createContext<{ push: (message: string, tone?: ToastTone) => void }>({
  push: () => {},
});

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const push = useCallback((message: string, tone: ToastTone = "success") => {
    const id = Date.now() + Math.random();
    setItems((list) => [...list, { id, message, tone }]);
    setTimeout(() => setItems((list) => list.filter((t) => t.id !== id)), 4000);
  }, []);
  return (
    <ToastCtx.Provider value={{ push }}>
      {children}
      <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-full max-w-sm flex-col gap-2">
        {items.map((t) => (
          <div
            key={t.id}
            role="status"
            className="motion-toast pointer-events-auto flex items-center gap-2.5 rounded-lg border border-border bg-surface px-4 py-3 text-sm shadow-pop"
          >
            <span
              className={cx(
                "grid size-6 shrink-0 place-items-center rounded-full",
                t.tone === "error"
                  ? "bg-danger-soft text-danger"
                  : t.tone === "info"
                    ? "bg-info-soft text-info"
                    : "bg-success-soft text-success"
              )}
            >
              {t.tone === "error" ? (
                <TriangleAlert className="size-3.5" />
              ) : (
                <Check className="size-3.5" />
              )}
            </span>
            <span className="text-text">{t.message}</span>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export const useToast = () => useContext(ToastCtx);
