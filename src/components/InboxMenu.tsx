import { useState } from "react";
import Check from "lucide-react/icons/check";
import CircleAlert from "lucide-react/icons/circle-alert";
import Info from "lucide-react/icons/info";
import Sparkles from "lucide-react/icons/sparkles";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import X from "lucide-react/icons/x";
import type { InboxItem, InboxSeverity, InboxSummary } from "@/lib/inbox";
import { Tooltip } from "@/components/ui/Tooltip";

type FilterValue = "all" | InboxSeverity;

interface InboxMenuProps {
  items: InboxItem[];
  summary: InboxSummary;
  onDismiss: (id: string) => void;
  onMarkAllRead: () => void;
  onClearAll: () => void;
  onHighlightNodes?: (ids: string[]) => void;
  /** Closes the enclosing menu popover */
  onClose: () => void;
}

const SEVERITY_STYLES: Record<
  InboxSeverity,
  {
    unreadBg: string;
    iconTile: string;
    sourceText: string;
    dot: string;
    countPill: string;
  }
> = {
  error: {
    unreadBg: "bg-rose-50/40",
    iconTile: "bg-rose-50 text-rose-600 border-rose-200/80",
    sourceText: "text-rose-700",
    dot: "bg-rose-500",
    countPill: "bg-rose-100 text-rose-700",
  },
  warning: {
    unreadBg: "bg-amber-50/40",
    iconTile: "bg-amber-50 text-amber-600 border-amber-200/80",
    sourceText: "text-amber-700",
    dot: "bg-amber-500",
    countPill: "bg-amber-100 text-amber-800",
  },
  info: {
    unreadBg: "bg-blue-50/35",
    iconTile: "bg-blue-50 text-blue-600 border-blue-200/80",
    sourceText: "text-blue-700",
    dot: "bg-blue-500",
    countPill: "bg-blue-100 text-blue-700",
  },
};

const EMPTY_FILTER_LABELS: Record<InboxSeverity, string> = {
  error: "No errors",
  warning: "No warnings",
  info: "No notifications",
};

/**
 * The inbox popover's contents, shown inside TopBar's <Menu>. It only shows once opened,
 * so it loads separately from the main bundle (see TopBar).
 */
export function InboxMenu({
  items,
  summary,
  onDismiss,
  onMarkAllRead,
  onClearAll,
  onHighlightNodes,
  onClose,
}: InboxMenuProps) {
  const [filter, setFilter] = useState<FilterValue>("all");

  const visibleItems =
    filter === "all" ? items : items.filter((item) => item.severity === filter);

  return (
    <>
      {/* Header */}
      <div className="px-3.5 py-2.5 flex items-center justify-between gap-2 border-b border-stone-100">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-stone-500">
            Inbox
          </span>
          {summary.unread > 0 && (
            <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-stone-100 text-stone-700">
              {summary.unread} new
            </span>
          )}
        </div>
        <div className="flex items-center gap-2.5">
          {summary.unread > 0 && (
            <button
              type="button"
              onClick={onMarkAllRead}
              className="cursor-pointer text-[11px] font-medium text-blue-700 hover:text-blue-800"
            >
              Mark all read
            </button>
          )}
          {items.length > 0 && (
            <button
              type="button"
              onClick={onClearAll}
              className="cursor-pointer text-[11px] font-medium text-stone-500 hover:text-stone-800"
            >
              Clear all
            </button>
          )}
        </div>
      </div>

      {/* Severity filter strip */}
      {items.length > 0 && (
        <div className="px-3 py-1.5 flex items-center gap-1 border-b border-stone-100 bg-stone-50/60">
          {(
            [
              { key: "all", label: "All", count: summary.total },
              { key: "error", label: "Errors", count: summary.counts.error },
              { key: "warning", label: "Warnings", count: summary.counts.warning },
              { key: "info", label: "Info", count: summary.counts.info },
            ] as const
          ).map((tab) => {
            const active = filter === tab.key;
            const pillClass = active
              ? "bg-white/20 text-white"
              : tab.key !== "all" && tab.count > 0
                ? SEVERITY_STYLES[tab.key].countPill
                : "bg-stone-200/70 text-stone-500";
            return (
              <button
                key={tab.key}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(tab.key)}
                className={`cursor-pointer inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition ${
                  active
                    ? "bg-stone-900 text-white"
                    : "text-stone-600 hover:bg-stone-200/60 hover:text-stone-900"
                }`}
              >
                <span>{tab.label}</span>
                <span className={`text-[10px] px-1 rounded-full ${pillClass}`}>
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Items list */}
      <div className="max-h-[360px] overflow-y-auto divide-y divide-stone-100">
        {items.length === 0 ? (
          <div className="py-8 px-6 text-center">
            <div className="w-8 h-8 rounded-full bg-stone-100 text-stone-400 flex items-center justify-center mx-auto mb-2">
              <Check className="w-4 h-4" />
            </div>
            <p className="text-xs font-medium text-stone-600">All caught up</p>
            <p className="text-[11px] text-stone-400 mt-0.5">
              Errors, warnings, and facilitation signals appear here.
            </p>
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="py-6 px-4 text-center text-xs text-stone-400">
            {filter === "all" ? "No items" : EMPTY_FILTER_LABELS[filter]}
          </div>
        ) : (
          visibleItems.map((item) => {
            const style = SEVERITY_STYLES[item.severity];
            return (
              <div
                key={item.id}
                className={`group flex items-start gap-2.5 px-3.5 py-2.5 transition ${
                  item.unread ? style.unreadBg : "hover:bg-stone-50/70"
                }`}
              >
                <div
                  className={`w-6 h-6 rounded-lg border flex items-center justify-center shrink-0 mt-0.5 ${style.iconTile}`}
                >
                  {item.severity === "error" ? (
                    <CircleAlert className="w-3.5 h-3.5" />
                  ) : item.severity === "warning" ? (
                    <TriangleAlert className="w-3.5 h-3.5" />
                  ) : item.live ? (
                    <Sparkles className="w-3.5 h-3.5" />
                  ) : (
                    <Info className="w-3.5 h-3.5" />
                  )}
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2 mb-0.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`text-[10px] font-semibold uppercase tracking-wider truncate ${style.sourceText}`}
                      >
                        {item.source}
                      </span>
                      {item.unread && (
                        <span
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${style.dot}`}
                          aria-label="Unread"
                        />
                      )}
                    </div>
                    <span className="text-[10px] font-mono-code text-stone-400 shrink-0">
                      {item.timestamp !== undefined
                        ? new Date(item.timestamp).toLocaleTimeString([], {
                            hour: "2-digit",
                            minute: "2-digit",
                          })
                        : "Live"}
                    </span>
                  </div>

                  <p className="text-xs text-stone-700 leading-snug break-words">
                    {item.message}
                  </p>

                  {item.nodeIds && item.nodeIds.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        onHighlightNodes?.(item.nodeIds!);
                        onClose();
                      }}
                      className="cursor-pointer mt-1.5 inline-flex items-center gap-1 text-[11px] font-semibold text-blue-700 hover:text-blue-800 hover:underline"
                    >
                      Highlight on map →
                    </button>
                  )}
                </div>

                <Tooltip content="Dismiss" label>
                  <button
                    type="button"
                    onClick={() => onDismiss(item.id)}
                    className="cursor-pointer opacity-40 group-hover:opacity-100 focus-visible:opacity-100 p-1 rounded-md text-stone-400 hover:text-stone-700 hover:bg-stone-100 shrink-0 transition"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </Tooltip>
              </div>
            );
          })
        )}
      </div>
    </>
  );
}
