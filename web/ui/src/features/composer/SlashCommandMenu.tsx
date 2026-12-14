import { FileText, Puzzle, Sparkles } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { useSuggestionMenu } from "./useSuggestionMenu.ts";
import { useTranslation } from "react-i18next";
import type { WebCommandSummary } from "../../../../protocol/types.ts";
import type { CommandDiscoveryState } from "../../store/web-store.ts";

interface SlashCommandMenuProps {
  open?: boolean;
  activeIndex: number;
  commandDiscovery: CommandDiscoveryState;
  commands: WebCommandSummary[];
  draft: boolean;
  preferBelow: boolean;
  onComplete: (command: WebCommandSummary) => void;
  onSelect: (index: number) => void;
}

export const slashCommandListId = "openpi-slash-command-list";

export function slashCommandOptionId(index: number) {
  return `openpi-slash-command-${index}`;
}

function matchesSubsequence(text: string, query: string) {
  const haystack = text.toLocaleLowerCase();
  let qi = 0;
  for (let i = 0; i < haystack.length && qi < query.length; i++) {
    if (haystack[i] === query[qi]) qi++;
  }
  return qi === query.length;
}

export function filterWebCommands(
  commands: readonly WebCommandSummary[],
  query: string,
) {
  const normalized = query.trim().toLocaleLowerCase();
  const directNameMatches = normalized
    ? commands.filter((command) =>
        command.name.toLocaleLowerCase().includes(normalized),
      )
    : [];
  const fuzzySkillMatches = normalized
    ? commands.filter(
        (command) =>
          (command.source === "skill" || command.name.startsWith("skill:")) &&
          !command.name.toLocaleLowerCase().includes(normalized) &&
          matchesSubsequence(command.name, normalized),
      )
    : [];
  const nameMatches = [...directNameMatches, ...fuzzySkillMatches];
  const matches = !normalized
    ? [...commands]
    : nameMatches.length > 0
      ? nameMatches
      : commands.filter((command) =>
          [command.description, command.source].some((value) =>
            value?.toLocaleLowerCase().includes(normalized),
          ),
        );

  return [
    ...matches.filter((command) => command.availability === "available"),
    ...matches.filter((command) => command.availability === "unsupported"),
  ];
}

function SourceIcon({ source }: Pick<WebCommandSummary, "source">) {
  if (source === "extension") return <Puzzle />;
  if (source === "prompt") return <FileText />;
  return <Sparkles />;
}

export function SlashCommandMenu(current: SlashCommandMenuProps) {
  const { t } = useTranslation();
  const open = current.open !== false;
  const previous = useRef(current);
  useLayoutEffect(() => {
    if (open) previous.current = current;
  }, [open, current]);
  const props = open ? current : previous.current;
  const visibility = { hidden: !open, inert: !open };

  const menu = useSuggestionMenu<HTMLDivElement>(
    open,
    props.preferBelow,
    props.commands[props.activeIndex],
  );

  if (props.draft) {
    return (
      <div
        {...visibility}
        ref={menu}
        className="slash-command-menu slash-command-state"
        role="status"
      >
        {t("commandSessionRequired")}
      </div>
    );
  }
  if (
    props.commandDiscovery.status === "idle" ||
    props.commandDiscovery.status === "loading"
  ) {
    return (
      <div
        {...visibility}
        ref={menu}
        className="slash-command-menu slash-command-state"
        role="status"
      >
        {t("commandsLoading")}
      </div>
    );
  }
  if (props.commandDiscovery.status === "error") {
    return (
      <div
        {...visibility}
        ref={menu}
        className="slash-command-menu slash-command-state"
        role="alert"
      >
        <strong>{t("commandsUnavailable")}</strong>
        <span>{props.commandDiscovery.error}</span>
      </div>
    );
  }
  if (
    props.commandDiscovery.status === "ready" &&
    props.commands.length === 0
  ) {
    return (
      <div
        {...visibility}
        ref={menu}
        className="slash-command-menu slash-command-state"
        role="status"
      >
        {t("commandsNoMatch")}
      </div>
    );
  }

  return (
    <div {...visibility} ref={menu} className="slash-command-menu">
      <div id={slashCommandListId} role="listbox" aria-label={t("commands")}>
        {props.commands.map((command, index) => {
          const unsupported = command.availability === "unsupported";
          return (
            <button
              key={`${command.source}:${command.name}`}
              id={slashCommandOptionId(index)}
              data-command-index={index}
              className="slash-command-option"
              type="button"
              role="option"
              aria-selected={index === props.activeIndex}
              aria-disabled={unsupported}
              disabled={unsupported}
              onMouseMove={() => {
                if (index !== props.activeIndex) props.onSelect(index);
              }}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => props.onComplete(command)}
            >
              <span className="slash-command-icon">
                <SourceIcon source={command.source} />
              </span>
              <span className="slash-command-copy">
                <span className="slash-command-heading">
                  <strong>/{command.name}</strong>
                  <span>{t(`commandSource_${command.source}`)}</span>
                </span>
                {command.description && <span>{command.description}</span>}
                {unsupported && (
                  <span>
                    {t(
                      `commandUnavailable_${command.unavailableReason ?? "not_integrated"}`,
                    )}
                  </span>
                )}
                {command.support && (
                  <span>{t(`commandSupport_${command.support}`)}</span>
                )}
              </span>
              <span className="slash-command-support">
                {unsupported
                  ? t("commandUnsupported")
                  : command.action
                    ? t("commandOpensPanel")
                    : command.argumentHint
                      ? t("commandAcceptsArguments")
                      : null}
              </span>
            </button>
          );
        })}
      </div>
      {props.commandDiscovery.commandsOmitted > 0 && (
        <div className="slash-command-bounded" role="status">
          {t("commandsBounded", {
            count: props.commandDiscovery.commandsOmitted,
          })}
        </div>
      )}
    </div>
  );
}
