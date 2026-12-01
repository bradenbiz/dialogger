const errorId = (inputId: string) => `${inputId}-error`;

/**
 * Props for a field's input: its id (for the label's `htmlFor`) and, while it has errors,
 * `aria-invalid` plus `aria-describedby` pointing at its <FieldError>.
 */
export function fieldInputProps(inputId: string, errors: unknown[]) {
  const invalid = errors.some(Boolean);
  return {
    id: inputId,
    "aria-invalid": invalid || undefined,
    "aria-describedby": invalid ? errorId(inputId) : undefined,
  };
}

/**
 * Shows the first validation message for a TanStack Form field. `inputId` is the id of the
 * field's input; spread `fieldInputProps(inputId, errors)` onto that input to link them.
 */
export function FieldError({ inputId, errors }: { inputId: string; errors: unknown[] }) {
  const first = errors.find(Boolean);
  if (!first) return null;
  const message =
    typeof first === "string"
      ? first
      : typeof first === "object" && first !== null && "message" in first
        ? String((first as { message: unknown }).message)
        : String(first);
  return (
    // Validation runs on submit, so this announces once per failed submit
    <p id={errorId(inputId)} role="alert" className="mt-1 text-[11px] font-medium text-rose-600">
      {message}
    </p>
  );
}
