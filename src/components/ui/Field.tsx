import { useState, type ComponentProps, type ReactNode } from "react";
import Eye from "lucide-react/icons/eye";
import EyeOff from "lucide-react/icons/eye-off";

/** The label styles used across the app, kept exactly as they were. */
const LABEL_CLASSES = {
  /** Settings forms */
  form: "block text-[10px] font-semibold uppercase tracking-wider text-stone-500 mb-1",
  /** Small secondary fields (YouTube clip options, model pickers) */
  compact: "block text-[10px] font-semibold uppercase text-stone-400 mb-1",
  /** Section headings inside a form */
  section: "block text-[11px] font-semibold uppercase tracking-wider text-stone-500 mb-1.5",
  /** Node inspector fields */
  inspector: "block text-[11px] font-semibold uppercase tracking-wider text-stone-400 mb-1",
} as const;

export function FieldLabel({
  variant = "form",
  className = "",
  ...props
}: ComponentProps<"label"> & { variant?: keyof typeof LABEL_CLASSES }) {
  return <label {...props} className={`${LABEL_CLASSES[variant]} ${className}`} />;
}

/** Monospace text input used for model names, URLs, keys, and seconds. */
export function TextInput({ className = "", ...props }: ComponentProps<"input">) {
  return (
    <input
      {...props}
      className={`w-full bg-white border border-stone-200 rounded-lg px-2.5 py-1.5 font-mono-code ${className}`}
    />
  );
}

/** Masked secret/API-key input with a show/hide visibility toggle button. */
export function PasswordInput({
  className = "",
  showLabel = "Show key",
  hideLabel = "Hide key",
  ...props
}: Omit<ComponentProps<"input">, "type"> & {
  showLabel?: string;
  hideLabel?: string;
}) {
  const [visible, setVisible] = useState(false);

  return (
    <div className="relative">
      <input
        {...props}
        type={visible ? "text" : "password"}
        autoComplete={props.autoComplete ?? "off"}
        spellCheck={false}
        className={`w-full bg-white border border-stone-200 rounded-lg pl-2.5 pr-9 py-1.5 font-mono-code ${className}`}
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? hideLabel : showLabel}
        aria-pressed={visible}
        className="cursor-pointer absolute inset-y-0 right-0 flex items-center px-2.5 text-stone-400 hover:text-stone-700 transition"
      >
        {visible ? (
          <EyeOff className="w-4 h-4" aria-hidden="true" />
        ) : (
          <Eye className="w-4 h-4" aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

/** Compact select used for speech model pickers. */
export function Select({ className = "", ...props }: ComponentProps<"select">) {
  return (
    <select
      {...props}
      className={`w-full bg-white border border-stone-200 rounded-lg px-2 py-1.5 text-xs font-medium text-stone-800 ${className}`}
    />
  );
}

export function ErrorBanner({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800">
      {children}
    </div>
  );
}
