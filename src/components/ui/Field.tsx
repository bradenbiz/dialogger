import type { ComponentProps, ReactNode } from "react";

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
