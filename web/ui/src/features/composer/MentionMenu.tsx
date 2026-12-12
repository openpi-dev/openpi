import { ChevronRight, MessageSquare } from "lucide-react";
import { FileIcon } from "../../components/FileIcon.tsx";
import { useSuggestionMenu } from "./useSuggestionMenu.ts";
import { useTranslation } from "react-i18next";

export type MentionItem =
  | {
      kind: "file";
      key: string;
      name: string;
      path: string;
      isDirectory?: boolean;
    }
  | {
      kind: "session";
      key: string;
      id: string;
      path: string;
      name: string;
      subtitle?: string;
    };

export const mentionListId = "openpi-mention-list";

export function mentionOptionId(index: number) {
  return `openpi-mention-${index}`;
}

export function MentionMenu({
  open,
  activeIndex,
  items,
  loading,
  error = false,
  preferBelow,
  onSelect,
  onComplete,
}: {
  open: boolean;
  activeIndex: number;
  items: readonly MentionItem[];
  loading: boolean;
  error?: boolean;
  preferBelow: boolean;
  onSelect: (index: number) => void;
  onComplete: (item: MentionItem, action: "reference" | "browse") => void;
}) {
  const { i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? "en")
    .toLowerCase()
    .startsWith("zh");
  const menu = useSuggestionMenu<HTMLElement>(
    open,
    preferBelow,
    items[activeIndex],
  );

  if (!open) return null;

  return (
    <section
      ref={menu}
      className="slash-command-menu dsh-mention-menu"
      aria-label={isZh ? "引用文件或会话" : "Reference files or sessions"}
    >
      {loading && items.length === 0 ? (
        <div className="slash-command-state" role="status">
          {isZh ? "正在查找文件与会话…" : "Searching files and sessions…"}
        </div>
      ) : error && items.length === 0 ? (
        <div className="slash-command-state" role="alert">
          {isZh ? "加载文件候选失败" : "Failed to load file suggestions"}
        </div>
      ) : items.length === 0 ? (
        <div className="slash-command-state" role="status">
          {isZh ? "未找到匹配的文件或会话" : "No matching files or sessions"}
        </div>
      ) : (
        <div
          id={mentionListId}
          role="listbox"
          aria-label={isZh ? "引用列表" : "References"}
          aria-busy={loading || undefined}
        >
          {items.map((item, index) => {
            const staleFile = loading && item.kind === "file";
            const directory = item.kind === "file" && item.isDirectory;
            const detail = item.kind === "session" ? item.subtitle : item.path;
            const label =
              item.kind === "session"
                ? isZh
                  ? "会话"
                  : "Session"
                : item.isDirectory
                  ? isZh
                    ? "文件夹"
                    : "Folder"
                  : isZh
                    ? "文件"
                    : "File";
            return (
              <button
                key={item.key}
                id={mentionOptionId(index)}
                data-mention-index={index}
                className="slash-command-option"
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                aria-disabled={staleFile || undefined}
                aria-keyshortcuts={directory ? "Tab" : undefined}
                onMouseMove={() => {
                  if (index !== activeIndex) onSelect(index);
                }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  if (staleFile) return;
                  const browse =
                    directory &&
                    event.target instanceof Element &&
                    event.target.closest(".mention-drill");
                  onComplete(item, browse ? "browse" : "reference");
                }}
              >
                <span className="slash-command-icon" aria-hidden="true">
                  {item.kind === "session" ? (
                    <MessageSquare />
                  ) : (
                    <FileIcon
                      name={item.name}
                      kind={item.isDirectory ? "directory" : "file"}
                    />
                  )}
                </span>
                <span className="slash-command-copy">
                  <span className="slash-command-heading">
                    <strong>{item.name}</strong>
                  </span>
                  {detail && detail !== item.name && <span>{detail}</span>}
                </span>
                <span className="slash-command-support">
                  {label}
                  {directory && (
                    <span
                      className="mention-drill"
                      title={isZh ? "进入文件夹" : "Browse folder"}
                    >
                      <kbd>Tab</kbd>
                      <ChevronRight aria-hidden="true" />
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
