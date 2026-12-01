import Plus from "lucide-react/icons/plus";
import Trash2 from "lucide-react/icons/trash";
import type { SessionSummary } from "@/lib/api";
import { Skeleton } from "@/components/Skeleton";
import { Tooltip } from "@/components/ui/Tooltip";

interface SessionMenuProps {
  /** All sessions; undefined while the list loads (shows skeleton rows). */
  sessions?: SessionSummary[];
  activeSessionId?: string;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onDelete: (id: string) => void;
  /** Closes the enclosing menu */
  onClose: () => void;
}

/**
 * The session switcher's contents, shown inside TopBar's <Menu>. It only shows once opened,
 * so it loads separately from the main bundle (see TopBar).
 */
export function SessionMenu({
  sessions,
  activeSessionId,
  onSelect,
  onCreate,
  onDelete,
  onClose,
}: SessionMenuProps) {
  return (
    <>
      <div className="px-3 py-1.5 flex items-center justify-between border-b border-stone-100">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-stone-400">
          Sessions
        </span>
        <button
          type="button"
          onClick={() => {
            onClose();
            onCreate();
          }}
          className="cursor-pointer inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-800"
        >
          <Plus className="w-3.5 h-3.5" /> New
        </button>
      </div>
      <div className="max-h-72 overflow-y-auto py-1">
        {!sessions &&
          [0, 1, 2].map((i) => (
            <div key={i} className="px-3 py-2 space-y-1.5">
              <Skeleton className="block w-40 h-3.5" />
              <Skeleton className="block w-28 h-2.5" />
            </div>
          ))}
        {sessions?.map((s) => (
          <div
            key={s.id}
            className={`group flex items-center justify-between pr-3 text-sm hover:bg-stone-50 ${
              s.id === activeSessionId ? "bg-blue-50/70 text-blue-900" : "text-stone-700"
            }`}
          >
            <button
              type="button"
              aria-current={s.id === activeSessionId ? "true" : undefined}
              onClick={() => {
                onClose();
                onSelect(s.id);
              }}
              className="cursor-pointer min-w-0 flex-1 text-left pl-3 pr-2 py-2"
            >
              <div className="font-medium truncate">{s.title}</div>
              <div className="text-[11px] text-stone-400">
                {s.nodeCount} nodes · {s.turnCount} turns · {s.speakerCount} speakers
              </div>
            </button>
            {(() => {
              const isBlank = s.nodeCount === 0 && s.turnCount === 0;
              const isDefaultTitle =
                s.title === "New Dialogue Map" ||
                s.title === "Untitled Dialogue Map";
              // A blank session is still deletable. Only block deleting
              // the LAST session when it is blank and has a custom title
              // (deleting it would lose the title for nothing); a blank
              // last session with a default title just recreates an
              // identical blank session, so it stays deletable.
              const cannotDelete =
                (sessions?.length ?? 0) === 1 && isBlank && !isDefaultTitle;
              const deleteButton = (
                <button
                  type="button"
                  disabled={cannotDelete}
                  aria-label={
                    cannotDelete
                      ? "Can't delete the last session"
                      : `Delete session “${s.title}”`
                  }
                  onClick={() => onDelete(s.id)}
                  className={
                    cannotDelete
                      ? "cursor-not-allowed p-1 rounded opacity-40 text-stone-300"
                      : "cursor-pointer opacity-0 group-hover:opacity-100 focus-visible:opacity-100 p-1 text-stone-400 hover:text-rose-600 rounded"
                  }
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              );
              return (
                <Tooltip
                  content={
                    cannotDelete
                      ? "Can't delete the last session"
                      : `Delete session “${s.title}”`
                  }
                >
                  {cannotDelete ? (
                    // Disabled buttons suppress mouse events; wrap in a span so hover shows the tooltip
                    <span className="inline-flex">{deleteButton}</span>
                  ) : (
                    deleteButton
                  )}
                </Tooltip>
              );
            })()}
          </div>
        ))}
      </div>
    </>
  );
}
