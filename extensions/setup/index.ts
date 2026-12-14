import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { configureWebAccessPackage } from "./web-access-package.ts";
import {
  sameWebSearchConnection,
  webSearchConnection,
} from "../web-search/support.ts";
import { askWebQuestions } from "../ask-user/web-bridge.ts";
import {
  WEB_ACCESS_ACTIONS,
  WEB_ACCESS_PACKAGE,
} from "../shared/web-access.ts";
import { restorePlanModeState } from "../plan-mode/persisted-state.ts";
import { applySetupConfiguration } from "../shared/setup-apply.ts";
import {
  applyFooterConfig,
  webWidthPatch,
  DEFAULT_WEB_CHAT_FONT_SIZE,
  DEFAULT_WEB_SIDEBAR_WIDTH,
  DETAIL_DISPLAYS,
  FOOTER_ITEMS,
  FOOTER_LAYOUT_ITEMS,
  FOOTER_PRESETS,
  FOOTER_STYLES,
  type FooterLayoutItem,
  type FooterPreset,
  type FooterStyle,
  formatSetupConfig,
  formatSetupDiagnostics,
  inspectSetupConfig,
  loadSetupConfig,
  MAX_SESSION_CHILD_EXECUTION_LIMIT,
  MAX_WEB_AUXILIARY_WIDTH,
  MAX_WEB_CHAT_FONT_SIZE,
  MAX_WEB_CHAT_WIDTH,
  MAX_WEB_SIDEBAR_WIDTH,
  MAX_WORKFLOW_AGENT_CALLS,
  MAX_WORKFLOW_CONCURRENCY,
  MIN_WEB_AUXILIARY_WIDTH,
  MIN_WEB_CHAT_FONT_SIZE,
  MIN_WEB_CHAT_WIDTH,
  MIN_WEB_SIDEBAR_WIDTH,
  type MyPiSetupConfig,
  POST_EDIT_COMMAND_MAX_CHARS,
  REASONING_LEVELS,
  RESPONSE_REASONING_SUMMARIES,
  RESPONSE_VERBOSITIES,
  SETUP_CONFIG_CHANGED_CHANNEL,
  updateSetupConfig,
  WEB_APPEARANCE_FONTS,
  WEB_APPEARANCE_PALETTES,
  WEB_THEMES,
  type WebTheme,
} from "../shared/setup-config.ts";
import {
  OPENPI_SETUP_EPISODE_CHANNEL,
  type OpenPiSetupEpisodeState,
} from "../shared/setup-episode-state.ts";
import {
  SUBAGENT_ROLE_NAMES,
  type SubagentRoleModel,
  type SubagentRoleModels,
} from "../shared/subagent-roles.ts";
import { sanitizeTerminalText } from "../shared/terminal-text.ts";
import {
  isOwnedToolActive,
  isOwnedToolAvailable,
  patchOwnedTools,
} from "../shared/tool-surface.ts";

const subagentRoleModelValueSchema = Type.Union([
  Type.Object(
    {
      provider: Type.String({ description: "Available Pi provider id." }),
      model: Type.String({ description: "Available Pi model id." }),
    },
    { additionalProperties: false },
  ),
  Type.Null(),
]);

const MAX_SESSION_START_PATHS = 3;
const MAX_SESSION_START_PATH_CODE_POINTS = 80;

// ponytail: startup shows three short paths; /openpi-setup keeps the full report.
function formatSessionStartPath(path: string) {
  let formattedPath = "";
  let codePoints = 0;
  for (const character of path) {
    if (codePoints === MAX_SESSION_START_PATH_CODE_POINTS - 1)
      return `${formattedPath}…`;
    formattedPath += /[\u0000-\u001f\u007f-\u009f]/u.test(character)
      ? "�"
      : character;
    codePoints++;
  }
  return formattedPath;
}

export const SUBAGENT_ROLE_MODELS_SCHEMA = Type.Partial(
  Type.Record(
    Type.Union(SUBAGENT_ROLE_NAMES.map((role) => Type.Literal(role))),
    subagentRoleModelValueSchema,
  ),
  {
    additionalProperties: false,
    description:
      "Partial built-in-role model assignments shared by agent and workflow agent_type. Each value is an available {provider, model}; null clears that role to inherit the parent model, and omitted roles are preserved.",
  },
);

export function applySubagentRoleModelUpdates(
  current: SubagentRoleModels,
  updates:
    | Partial<
        Record<(typeof SUBAGENT_ROLE_NAMES)[number], SubagentRoleModel | null>
      >
    | undefined,
  findModel: (
    provider: string,
    model: string,
  ) => { readonly provider: string; readonly id: string } | undefined,
) {
  if (!updates) return current;

  const roleModels = { ...current };
  for (const role of SUBAGENT_ROLE_NAMES) {
    const update = updates[role];
    if (update === undefined) continue;
    if (update === null) {
      delete roleModels[role];
      continue;
    }
    const resolved = findModel(update.provider, update.model);
    if (!resolved) {
      throw new Error(
        `Unknown configured subagent role model for ${role}: ${update.provider}/${update.model}`,
      );
    }
    roleModels[role] = { provider: resolved.provider, model: resolved.id };
  }
  return roleModels;
}

const FOOTER_PRESET_GUIDANCE = `compact is a preset, not a style: it resolves to plain style and the default single row (model context flex git pr cwd). It is identical to the default footer, so applying compact to that configuration does not make it more compact. Preset names are not persisted; report actual style/layout changes, not a plain-to-compact transition. If the user explicitly requests footerStyle="compact" or ui_footer_style="compact", report the invalid style and list the allowed values (${FOOTER_STYLES.join(", ")}). Explain that the compact preset also resets the layout, but do not apply that preset or plain style unless the user chooses that alternative.`;

const EXPLICIT_VALUE_GUIDANCE =
  "If the user explicitly names a configuration field and supplies an invalid value, explain the error in the user's language and list the allowed values or range. Do not call the writer until the user supplies a valid choice. Do not silently substitute a default, another field, or a preset for that explicit assignment. A general request such as 'use the compact footer preset' may use the matching preset. On a tool validation error, report it and the legal choices instead of retrying with an unrequested substitute.";

const SETUP_REQUEST_VALIDATION = [
  "Validate the requested field and value before writing. For an invalid requested value, explain the problem and the legal values or range in the user's language. Do not clamp, substitute, or reinterpret it as a different field or preset. Preserve the setting unless the user explicitly chooses a legal alternative; keeping the current setting requires no write. A prior assistant explanation is not user consent, and an answer to an unrelated question is not approval for a configuration change.",
  'In particular, ui.footerStyle accepts only plain, powerline, powerline-mono. A request for ui.footerStyle="compact" is invalid; applying the compact preset is a different request that also resets the layout. workflows.concurrency accepts integers 1-64; 0 does not mean 1 or "disabled". workflows.maxAgentCalls accepts integers 1-1024. Ask only for the missing configuration decision when clarification is needed.',
].join("\n");

const LIGHTWEIGHT_MODEL_ID_RE =
  /(?:^|[-_./])(?:mini|flash|haiku|nano|lite|small|fast|spark|air)(?:[-_./0-9]|$)/iu;

export interface AvailableModelDescriptor {
  readonly provider: string;
  readonly id: string;
  readonly reasoning?: boolean;
  readonly contextWindow?: number;
  readonly cost?: {
    readonly input?: number;
    readonly output?: number;
  };
}

/**
 * Builds a provider-agnostic summary of the user's live available models and
 * highlights tailored Primary + Secondary Fusion role candidates (a fast/low-cost
 * `explorer` candidate and a cross-provider or distinct high-reasoning `reviewer`
 * / `advisor` candidate) without hardcoding any vendor or default model name.
 */
export function summarizeAvailableFusionPairings(options: {
  readonly availableModels: readonly AvailableModelDescriptor[];
  readonly currentModel?: { readonly provider: string; readonly id: string };
}): string {
  const deduped: AvailableModelDescriptor[] = [];
  const seen = new Set<string>();
  for (const m of options.availableModels) {
    if (!m?.provider || !m?.id) continue;
    const key = `${m.provider}/${m.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(m);
    }
  }
  if (deduped.length === 0) return "";

  const currentKey = options.currentModel
    ? `${options.currentModel.provider}/${options.currentModel.id}`
    : undefined;
  const currentEntry = currentKey
    ? deduped.find((m) => `${m.provider}/${m.id}` === currentKey)
    : undefined;
  const currentOutCost =
    typeof currentEntry?.cost?.output === "number" &&
    currentEntry.cost.output > 0
      ? currentEntry.cost.output
      : undefined;

  const fastCandidates = deduped.filter((m) => {
    const key = `${m.provider}/${m.id}`;
    if (key === currentKey) return false;
    if (LIGHTWEIGHT_MODEL_ID_RE.test(m.id)) return true;
    const outCost = m.cost?.output;
    return (
      currentOutCost !== undefined &&
      typeof outCost === "number" &&
      outCost > 0 &&
      outCost <= currentOutCost * 0.5
    );
  });

  const crossProviderCritics = deduped.filter((m) => {
    const key = `${m.provider}/${m.id}`;
    if (key === currentKey) return false;
    return (
      options.currentModel !== undefined &&
      m.provider !== options.currentModel.provider &&
      m.reasoning !== false
    );
  });
  const sameProviderCritics = deduped.filter((m) => {
    const key = `${m.provider}/${m.id}`;
    if (key === currentKey) return false;
    return (
      m.reasoning === true &&
      !LIGHTWEIGHT_MODEL_ID_RE.test(m.id) &&
      (!options.currentModel || m.provider === options.currentModel.provider)
    );
  });

  const modelLabels = deduped
    .slice(0, 16)
    .map((m) => `${m.provider}/${m.id}${m.reasoning ? " [reasoning]" : ""}`);
  const extra =
    deduped.length > modelLabels.length
      ? ` (+${deduped.length - modelLabels.length} more)`
      : "";

  const lines = [
    `Available authenticated models (${deduped.length}): ${modelLabels.join(", ")}${extra}`,
  ];
  const fastPick = fastCandidates[0];
  const criticPick = crossProviderCritics[0] ?? sameProviderCritics[0];
  if (fastPick || criticPick) {
    const parts: string[] = [];
    if (fastPick) {
      parts.push(`fast explorer -> ${fastPick.provider}/${fastPick.id}`);
    }
    if (criticPick) {
      const kind =
        crossProviderCritics.length > 0
          ? "cross-provider"
          : "distinct reasoning";
      parts.push(
        `${kind} blind reviewer/advisor -> ${criticPick.provider}/${criticPick.id}`,
      );
    }
    lines.push(
      `Detected Fusion pairing candidates from user's own models: ${parts.join("; ")} (offer as an optional 1-click Primary + Secondary Fusion setup alongside default inheritance).`,
    );
  }
  return lines.join("\n");
}

export function buildInteractiveSetupPrompt(options: {
  currentConfiguration: string;
  currentModel: string;
  currentThinking: string;
  savedConfigExists: boolean;
  availableFusionSummary?: string;
}) {
  const configurationState = options.savedConfigExists
    ? [
        "This package has already been configured. Explain the current settings in the user's language, then ask whether they want to keep them or change Code Mode, optional Web search, Response preferences, Next-action suggestions, Workflow limits, OpenPI Web appearance, UI/Footer, result detail display, Post-edit, Agent role models, or review everything.",
        "If the user keeps the current settings, do not call configure_my_pi_setup. If they choose a category, ask only the follow-up needed for that category.",
      ]
    : [
        "This is the first setup. Explain the available choices and their impact in the user's language, then collect the initial preferences.",
        "Prefer one ask_user call with up to three independent questions covering Workflow limits, Next-action suggestions, and UI/Footer/result display. Explain that Post-edit defaults off; keep it off unless the user opts in, then ask only for the command. Explain that built-in Agent roles used by agent and workflow agent_type inherit the parent model unless the user assigns an available model to a role.",
      ];

  return [
    "Guide me through configuring the installed OpenPI package interactively.",
    "",
    "Current configuration:",
    options.currentConfiguration,
    `Current Pi model: ${options.currentModel}`,
    `Current Pi thinking level: ${options.currentThinking}`,
    `Saved configuration exists: ${options.savedConfigExists ? "yes" : "no"}`,
    ...(options.availableFusionSummary ? [options.availableFusionSummary] : []),
    EXPLICIT_VALUE_GUIDANCE,
    FOOTER_PRESET_GUIDANCE,
    "",
    ...configurationState,
    "",
    "Before asking, briefly explain what can be configured and the practical impact:",
    `- Web search: off by default. web_search_enabled toggles the repository-owned native search extension. It uses the current Session model, protocol and Pi credentials; unsupported or unknown connections receive no native search tool, and there is no fallback to Exa or another provider. web_search_model_support declares support only for the exact current provider/model/protocol/base URL, only when the user explicitly confirms capability or a real native search has been verified; null removes that declaration. Never infer support from a model name or an API-compatible gateway. Legacy web_access_action remains only for managing previously installed ${WEB_ACCESS_PACKAGE.source}; never install or activate it as a fallback.`,
    "- Code Mode: code_mode_enabled defaults to false; true activates Pi's native codemode alongside ordinary tools in CLI and Web parent sessions. Native defaultTools selections and CLI/SDK tool restrictions take precedence; do not rewrite them to force activation. The model chooses when to compose calls. Children retain their inherited tool allowlists; this default does not widen them. No provider request or native settings write occurs on activation.",
    "- Response preferences: response_verbosity is default, low, medium, or high; response_reasoning_summary is default, auto, concise, detailed, or none. Both default to default, preserving Pi's native request. Overrides apply only to OpenAI Responses/Codex Responses. Summary changes require the current model's native reasoning and an existing reasoning request; none removes only its summary field, keeping effort. These are request preferences, not a guarantee about provider output.",
    "- Visible Web thinking levels: web_hidden_thinking_levels replaces the presentation-only hidden list. Empty (default) shows every native supported level; legal levels are off/minimal/low/medium/high/xhigh/max. A hidden current level stays visible. This does not change Pi model support, active thinking effort, defaults, or child authority.",
    "- Next-action suggestions: disabled, or model-generated after a fully settled main-agent run. A suggestion appears as dim inline text on the first row of an empty editor; reserved cells at the row end keep CJK IME preedit from overwriting it. Right accepts it without submitting, and any other editor input dismisses it. Enabling requires an available provider/model and reasoning level and adds one small model call per settled run.",
    "- Workflow tools and fan-out: workflow_enabled defaults to false (workflow/workflow_stop/workflow_status are off by default and exposed when enabled via /openpi-setup); concurrency controls simultaneous agents and resource pressure; max agent calls controls the total capacity of one workflow. Valid ranges are 1-64 and 1-1024.",
    `- UI: OpenPI Web mode is system (default), light, or dark. The complete ui_web_appearance object defaults to {palette:"default",accent:"",background:"",foreground:"",font:"codex"}; palette supports default/mist/rose/pine, font supports codex/sans/serif/mono (system is a legacy alias for codex), and each color must be empty for the theme default or #RRGGBB. Preserve unrequested fields when replacing this object. Legacy ui_web_theme values mist, rose, and pine remain valid and take precedence over the new palette; replacing a legacy preset requires selecting system/light/dark together with the appearance object. Chat content width defaults to auto (fixed ${MIN_WEB_CHAT_WIDTH}-${MAX_WEB_CHAT_WIDTH}px), chat font size defaults to ${DEFAULT_WEB_CHAT_FONT_SIZE}px (${MIN_WEB_CHAT_FONT_SIZE}-${MAX_WEB_CHAT_FONT_SIZE}px), and thinking blocks are collapsed by default. These values are projected from canonical configuration without browser-local overrides. The large header costs vertical space; the custom footer is a declarative dashboard. Presets: powerline (one-line ANSI256 blocks), powerline-mono (one-line high-contrast gray powerline), and compact (one-line plain text); the default is plain with model/context on the left and git/pr/cwd on the right. Style can also be set independently: plain, powerline, powerline-mono. Custom lines are a 2D layout of cwd/model/thinking/context/cache/cost/throughput/git/pr plus at most one flex per line for left/right alignment. Footer metrics use Codicon outline glyphs for model, context, and directory; a Nerd Font renders them as designed while the text stays readable without it. Changes apply immediately in the active TUI session; Web appearance changes apply on its next canonical snapshot.`,
    "- Operational activity for Subagents and Workflows is core status and always remains visible whenever the custom footer is enabled.",
    "- Post-edit command: one optional shell command (maximum 500 characters) run in the background after a turn with successful Write/Edit operations (e.g. `npm run format`). Off by default, interactive TUI sessions only, failures surface as a notification. This is a single command, not an event-hook system.",
    "- Result detail display: Subagent results, Bash operations, and Write/Edit operations can each default to full or compact; all three default to compact. Compact Subagent results show only bounded status rows and keep raw child reports behind app.tools.expand; compact Bash and Write/Edit operations use one-line semantic activity summaries. Read, grep, find, and ls use the same compact activity-row projection. Ctrl+O restores Pi's native full arguments, output, errors, diffs, and timing. Recommend compact for users who scan activity first and inspect evidence on demand.",
    "- Agent role models: built-in explorer, implementer, reviewer, and advisor roles are shared by subagent_spawn and workflow agent_type, and inherit the parent model by default. Assign only an available registry model to an individual role when needed; clearing that role returns it to inheritance. Custom agent-type files still override a built-in role's complete definition.",
    "",
    "Natural-language configuration examples the user might ask for:",
    '- "use dark theme in OpenPI Web" → ui_web_theme=dark',
    '- "allow the model to use the embedded browser" → browser_control=true (off by default; Browser Bridge debugger permission is reviewed in Chrome/Edge)',
    '- "allow Chrome and use it by default" → browser_control=true, browser_external=["chrome"], browser_default="chrome"; preserve other existing grants unless the user asks to revoke them. Installation and connection remain native browser steps in Settings → Browser.',
    '- "set OpenPI Web chat width to 960px" → ui_web_chat_width=960',
    `- Web sidebar width defaults to ${DEFAULT_WEB_SIDEBAR_WIDTH}px (${MIN_WEB_SIDEBAR_WIDTH}-${MAX_WEB_SIDEBAR_WIDTH}); tool pane width defaults to auto (fixed ${MIN_WEB_AUXILIARY_WIDTH}-${MAX_WEB_AUXILIARY_WIDTH}px). Use "auto" to reset either the chat or tool pane width. Existing saved widths are preserved. Dragging a pane saves the same canonical preferences; small viewports temporarily clamp the visible width.`,
    '- "use a 320px sidebar and 600px tool pane" → ui_web_sidebar_width=320, ui_web_auxiliary_width=600',
    '- "use 16px chat text and expand thinking by default" → ui_web_chat_font_size=16, ui_web_expand_thinking=true',
    '- "give detailed responses without a reasoning summary" → response_verbosity=high, response_reasoning_summary=none',
    '- "hide minimal from the Web reasoning picker" → web_hidden_thinking_levels=["minimal"]',
    '- "switch footer to powerline" → ui_footer_preset=powerline',
    '- "use mono powerline" → ui_footer_preset=powerline-mono',
    '- "compact footer" → ui_footer_preset=compact',
    '- "two custom lines: cwd flex model / context cost flex git" → ui_footer_lines=[["cwd","flex","model"],["context","cost","flex","git"]]',
    '- "run npm run format after Write/Edit turns" → post_edit_command="npm run format"',
    '- "turn off post-edit" → post_edit_command=""',
    '- "make explorer use my available fast model" → subagent_role_models={explorer:{provider:"…",model:"…"}}',
    '- "make explorer inherit again" → subagent_role_models={explorer:null}',
    "",
    "configure_my_pi_setup is available only for this setup run. If the run settles without a successful apply, the writer is hidden and a later change requires /openpi-setup <request>. Use ask_user for the decision instead of merely printing instructions. Put the recommended choice first. Do not change configuration until the choices are clear. Then call configure_my_pi_setup at most once with the final requested changes, preserving everything else. Do not edit configuration files directly.",
    SETUP_REQUEST_VALIDATION,
  ];
}

export function buildSetupSuccessText(
  currentConfiguration: string,
  changed: readonly string[],
  normalizationNote = "",
) {
  return [
    `Saved OpenPI setup. ${changed.length ? `Changed effective fields: ${changed.join(", ")}.` : "Effective configuration unchanged; saving may create or migrate the document without changing behavior."}`,
    `${currentConfiguration}${normalizationNote}`,
    "Describe changes only from this receipt's changed effective fields and final configuration. A successful save does not imply a visual or behavioral change. Do not infer a before/after transition from the requested preset name.",
    "This setup episode is complete; configure_my_pi_setup is now hidden for this completed episode. Do not call it again within this completed episode. Do not edit configuration files directly. A later /openpi-setup <request> starts a new episode and makes the writer available again.",
  ].join(" ");
}

export function buildSetupNoopClosureText() {
  return "No configuration update was confirmed in this setup episode, which is now closed. The configuration writer is now hidden for this closed episode. A later /openpi-setup <request> starts a new episode and makes the writer available again. Do not edit configuration files directly.";
}

export const CONFIGURE_MY_PI_SETUP_TOOL_NAME = "configure_my_pi_setup";
const SETUP_REQUEST_CUSTOM_TYPE = "openpi-setup-request";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type SetupEpisode = "idle" | "armed" | "active";

function showConfigureTool(pi: ExtensionAPI) {
  patchOwnedTools(pi, "setup", {
    enable: [CONFIGURE_MY_PI_SETUP_TOOL_NAME],
  });
  return isOwnedToolActive(pi, "setup", CONFIGURE_MY_PI_SETUP_TOOL_NAME);
}

function hideConfigureTool(pi: ExtensionAPI) {
  patchOwnedTools(pi, "setup", {
    disable: [CONFIGURE_MY_PI_SETUP_TOOL_NAME],
  });
}

export default function openPiSetup(pi: ExtensionAPI) {
  // Setup is already parent-only. Keep preferences at Pi's request seam,
  // without another provider or a wider child capability surface.
  pi.on("before_provider_request", (event, ctx) => {
    const model = ctx.model;
    const payload = event.payload;
    if (
      !model ||
      (model.api !== "openai-responses" &&
        model.api !== "openai-codex-responses") ||
      !isRecord(payload) ||
      payload.model !== model.id
    )
      return;
    const { verbosity, reasoningSummary } = loadSetupConfig().response;
    let result = payload;
    if (verbosity !== "default") {
      result = {
        ...result,
        text: {
          ...(isRecord(payload.text) ? payload.text : {}),
          verbosity,
        },
      };
    }
    if (
      reasoningSummary !== "default" &&
      model.reasoning &&
      isRecord(payload.reasoning)
    ) {
      const reasoning = { ...payload.reasoning };
      if (reasoningSummary === "none") delete reasoning.summary;
      else reasoning.summary = reasoningSummary;
      result = { ...result, reasoning };
    }
    return result === payload ? undefined : result;
  });
  // Pi invokes message renderers only from its interactive TUI. RPC/JSON
  // serialize raw messages, and HTML export renders stored content separately.
  pi.registerMessageRenderer(
    SETUP_REQUEST_CUSTOM_TYPE,
    (message, { expanded }, theme) => {
      // Pi owns expansion. Native rendering retains the full execution content
      // when expanded, and is the safe fallback for legacy/invalid metadata.
      if (expanded) return undefined;
      const details = message.details;
      if (
        typeof details !== "object" ||
        details === null ||
        Array.isArray(details) ||
        !("command" in details) ||
        !("request" in details) ||
        (details.command !== "openpi-setup" &&
          details.command !== "my-pi-setup") ||
        typeof details.request !== "string"
      )
        return undefined;
      return new Text(
        `${theme.fg("customMessageLabel", `[OpenPi] ${details.command}`)} ${theme.fg("dim", "▸ expand")}\n${sanitizeTerminalText(details.request)}`,
        0,
        0,
      );
    },
  );

  let episode: SetupEpisode = "idle";
  let claimedToolCallId: string | undefined;
  let blockedMatchingClaimCount = 0;
  let requestSequence = 0;
  const pendingRequests: Array<{
    requestId: string;
    prompt: string;
    request: string;
    command: "openpi-setup" | "my-pi-setup";
  }> = [];
  const publishEpisode = () =>
    pi.events.emit(OPENPI_SETUP_EPISODE_CHANNEL, {
      active: episode === "active",
    } satisfies OpenPiSetupEpisodeState);

  const hideActiveWriter = () => {
    claimedToolCallId = undefined;
    blockedMatchingClaimCount = 0;
    episode = pendingRequests.length > 0 ? "armed" : "idle";
    hideConfigureTool(pi);
    publishEpisode();
  };

  const resetEpisode = () => {
    claimedToolCallId = undefined;
    blockedMatchingClaimCount = 0;
    pendingRequests.length = 0;
    episode = "idle";
    hideConfigureTool(pi);
    publishEpisode();
  };

  const recordRejectedSetup = (
    reason:
      | "plan_mode_active"
      | "writer_activation_failed"
      | "config_read_failed",
    content: string,
  ) =>
    pi.sendMessage(
      {
        customType: "openpi-setup-closed",
        content,
        display: true,
        details: { reason },
      },
      { triggerTurn: false },
    );

  pi.on("session_tree", () => {
    if (episode !== "active") hideConfigureTool(pi);
  });

  pi.on("session_start", (_event, ctx) => {
    resetEpisode();
    if (!ctx.hasUI) return;
    const inspected = inspectSetupConfig();
    const diagnostics = inspected.diagnostics;
    if (diagnostics.length === 0) return;
    const actionableDiagnostics = diagnostics.filter(
      (diagnostic) =>
        !(
          diagnostic.severity === "warning" &&
          diagnostic.path === "configVersion" &&
          diagnostic.message.startsWith("Legacy unversioned")
        ),
    );
    if (
      inspected.writable &&
      diagnostics.length === 1 &&
      actionableDiagnostics.length === 0
    )
      return;
    const hasErrors = actionableDiagnostics.some(
      (diagnostic) => diagnostic.severity === "error",
    );
    const details = actionableDiagnostics
      .slice(0, MAX_SESSION_START_PATHS)
      .map((diagnostic) => {
        const message =
          diagnostic.path === "configVersion" && diagnostic.severity === "error"
            ? "Unsupported configuration version"
            : diagnostic.message;
        return `${diagnostic.severity} @ ${formatSessionStartPath(diagnostic.path || inspected.path)}: ${message}`;
      })
      .join("; ");
    const more =
      actionableDiagnostics.length > MAX_SESSION_START_PATHS ? "; …" : "";
    ctx.ui.notify(
      hasErrors
        ? `OpenPI could not load the saved configuration; safe defaults are in use and configuration writes are blocked (${details}${more}). The file is unchanged. Run /openpi-setup for diagnostics and recovery guidance.`
        : `OpenPI configuration loaded with warnings (${details}${more}). The file is unchanged. Run /openpi-setup for full diagnostics.`,
      hasErrors ? "error" : "warning",
    );
  });

  const dispatchNextRequest = (ctx: ExtensionContext) => {
    const request = pendingRequests.shift();
    if (!request) return;
    if (restorePlanModeState(ctx.sessionManager.getBranch()).planning) {
      resetEpisode();
      recordRejectedSetup(
        "plan_mode_active",
        "Setup was not started. Exit Plan mode before changing OpenPI settings, then retry /openpi-setup.",
      );
      return;
    }
    if (!showConfigureTool(pi)) {
      resetEpisode();
      if (ctx.hasUI) {
        ctx.ui.notify(
          "OpenPI lost ownership of its configuration writer before setup started.",
          "error",
        );
      }
      recordRejectedSetup(
        "writer_activation_failed",
        "OpenPI could not activate its owned configuration writer, so setup was not started. Check for duplicate or mismatched OpenPI extension sources, then retry with /openpi-setup <request>. Do not edit configuration files directly.",
      );
      return;
    }
    claimedToolCallId = undefined;
    blockedMatchingClaimCount = 0;
    episode = "active";
    publishEpisode();
    pi.sendMessage(
      {
        customType: SETUP_REQUEST_CUSTOM_TYPE,
        content: [
          "A new OpenPI setup episode has started for this /openpi-setup request. configure_my_pi_setup is active for this episode. Earlier success or closure messages apply only to their earlier episodes.",
          "",
          request.prompt,
        ].join("\n"),
        display: true,
        details: {
          requestId: request.requestId,
          request: request.request,
          command: request.command,
        },
      },
      { triggerTurn: true },
    );
  };

  pi.on("tool_call", (event) => {
    if (event.toolName !== CONFIGURE_MY_PI_SETUP_TOOL_NAME) return;
    if (
      episode !== "active" ||
      !isOwnedToolActive(pi, "setup", CONFIGURE_MY_PI_SETUP_TOOL_NAME)
    ) {
      return {
        block: true as const,
        reason:
          "The OpenPI configuration writer is not active for this setup episode. Run /openpi-setup <request> to start a new setup episode.",
      };
    }
    if (claimedToolCallId !== undefined) {
      if (claimedToolCallId === event.toolCallId) {
        blockedMatchingClaimCount += 1;
      }
      return {
        block: true as const,
        reason:
          "This setup episode already admitted one configure_my_pi_setup call. Wait for its result before retrying.",
      };
    }
    claimedToolCallId = event.toolCallId;
  });

  pi.on("tool_execution_end", (event) => {
    if (
      episode !== "active" ||
      event.toolName !== CONFIGURE_MY_PI_SETUP_TOOL_NAME ||
      event.toolCallId !== claimedToolCallId
    )
      return;
    if (!event.isError) {
      hideActiveWriter();
    } else if (blockedMatchingClaimCount > 0) {
      blockedMatchingClaimCount -= 1;
    } else {
      claimedToolCallId = undefined;
    }
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (episode === "active") {
      hideActiveWriter();
      pi.sendMessage({
        customType: "openpi-setup-closed",
        content: buildSetupNoopClosureText(),
        display: true,
        details: { reason: "settled_without_successful_apply" },
      });
    }
    if (pendingRequests.length > 0) dispatchNextRequest(ctx);
  });

  pi.registerTool({
    name: "configure_my_pi_setup",
    label: "Configure OpenPI",
    exposure: "model-only",
    description:
      "Apply a user-requested configuration change for this Pi setup. Configures current-model native web search, Responses output verbosity/reasoning summary, next-action suggestions, workflow fan-out, canonical OpenPI Web appearance (mode, palette, colors, font, chat width, font size, thinking expansion, visible thinking levels), UI/Footer (presets, style, multi-line layout), result detail display, optional Post-edit, and built-in Agent-role model assignments shared by subagent_spawn and workflow agent_type. Native web search reuses the current Session connection and credentials; unknown or unsupported connections receive no search tool and never fall back to a search provider. Legacy web_access_action alone manages the reviewed optional Pi package with native confirmation and explicit later reloading. Role models must be available in the Pi registry; null clears a role back to parent-model inheritance. Footer examples: powerline preset, powerline-mono, compact, or custom ui_footer_lines with flex. Preserve current values for settings the user did not ask to change. Changes apply immediately to the active TUI footer; Web observes appearance changes through canonical snapshots.",
    parameters: Type.Object({
      code_mode_enabled: Type.Optional(
        Type.Boolean({
          description:
            "Default activation of Pi's native codemode in CLI and Web parent sessions. Defaults to false. Native defaultTools and CLI/SDK restrictions take precedence. No native settings are rewritten; child allowlists remain authoritative. Omit to preserve.",
        }),
      ),
      web_search_enabled: Type.Optional(
        Type.Boolean({
          description:
            "Enable native web search using the current Session model, protocol and existing Pi credentials. Off by default; unsupported/unknown connections get no search tool. No alternate provider, model or protocol is used.",
        }),
      ),
      web_search_model_support: Type.Optional(
        Type.Union([Type.Boolean(), Type.Null()], {
          description:
            "Explicit support declaration for the exact current connection (provider/model/API/base URL). true only after the user explicitly confirms native search capability or an actual native search was verified; false denies support; null removes the declaration. Never infer from a model name or OpenAI compatibility. Omit to preserve.",
        }),
      ),
      response_verbosity: Type.Optional(
        Type.Enum(RESPONSE_VERBOSITIES, {
          type: "string",
          description:
            "Optional output verbosity for OpenAI Responses/Codex Responses: default preserves Pi's request; low, medium, or high overrides only text.verbosity. Unsupported APIs are unchanged. Omit to preserve the saved preference.",
        }),
      ),
      response_reasoning_summary: Type.Optional(
        Type.Enum(RESPONSE_REASONING_SUMMARIES, {
          type: "string",
          description:
            "Optional reasoning summary for an existing native reasoning request on OpenAI Responses/Codex Responses. default preserves Pi's request; auto, concise, and detailed override summary; none removes summary without changing effort. Unsupported requests are unchanged. Omit to preserve the saved preference.",
        }),
      ),
      web_hidden_thinking_levels: Type.Optional(
        Type.Array(Type.Enum(REASONING_LEVELS, { type: "string" }), {
          uniqueItems: true,
          maxItems: REASONING_LEVELS.length,
          description:
            "Web presentation-only hidden reasoning levels. Empty (default) hides none. Replaces the saved list; a hidden current value stays visible. Does not change Pi's supported levels, current effort, or defaults. Omit to preserve.",
        }),
      ),
      web_access_action: Type.Optional(
        Type.Enum(WEB_ACCESS_ACTIONS, {
          type: "string",
          description:
            "Reviewed optional pi-web-access package operation. install-exa selects keyless Exa with a minimal new profile; install-existing preserves existing plugin preferences; disable disables its native Pi resources. Native confirmation is required. Use this field alone. Never reload the Session automatically.",
        }),
      ),
      suggestions_enabled: Type.Optional(
        Type.Boolean({
          description:
            "Whether model-generated next-action ghost suggestions are enabled. Omit to preserve the current value.",
        }),
      ),
      suggestion_provider: Type.Optional(
        Type.String({ description: "Configured Pi provider id." }),
      ),
      suggestion_model: Type.Optional(
        Type.String({ description: "Configured Pi model id." }),
      ),
      suggestion_reasoning: Type.Optional(
        Type.Enum(REASONING_LEVELS, {
          type: "string",
          description: "Reasoning level for the suggestion model.",
        }),
      ),
      workflow_enabled: Type.Optional(
        Type.Boolean({
          description:
            "Expose the workflow, workflow_stop, and workflow_status tools in parent sessions (default false). Omit to preserve the current value.",
        }),
      ),
      workflow_concurrency: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_WORKFLOW_CONCURRENCY,
          description:
            "Maximum simultaneously running agents in each workflow (default 8, hard maximum 64). Omit to preserve the current value.",
        }),
      ),
      workflow_max_agent_calls: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_WORKFLOW_AGENT_CALLS,
          description:
            "Maximum total agent() calls in each workflow (default 128, hard maximum 1024). Omit to preserve the current value.",
        }),
      ),
      child_execution_limit: Type.Optional(
        Type.Union(
          [
            Type.Integer({
              minimum: 1,
              maximum: MAX_SESSION_CHILD_EXECUTION_LIMIT,
            }),
            Type.Null(),
          ],
          {
            description:
              "Optional maximum active child executions shared by Workflow, Direct Subagent, and BTW in this top-level Pi Session (1-64). This is off by default and does not change workflow's own concurrency. Set null to disable the shared admission limit. Omit to preserve the current value.",
          },
        ),
      ),
      ui_show_header: Type.Optional(
        Type.Boolean({
          description:
            "Whether to show the large decorative Pi header. Defaults to false; omit to preserve the current value.",
        }),
      ),
      ui_web_theme: Type.Optional(
        Type.Enum(WEB_THEMES, {
          type: "string",
          description:
            "Canonical OpenPI Web theme: system follows the browser/OS color scheme; light, dark, mist, rose, and pine force that appearance. Stored in package setup rather than browser storage. Omit to preserve the current value.",
        }),
      ),
      ui_web_appearance: Type.Optional(
        Type.Object(
          {
            palette: Type.Enum(WEB_APPEARANCE_PALETTES, { type: "string" }),
            accent: Type.String({ pattern: "^(?:|#[0-9A-Fa-f]{6})$" }),
            background: Type.String({ pattern: "^(?:|#[0-9A-Fa-f]{6})$" }),
            foreground: Type.String({ pattern: "^(?:|#[0-9A-Fa-f]{6})$" }),
            font: Type.Enum(WEB_APPEARANCE_FONTS, { type: "string" }),
          },
          {
            additionalProperties: false,
            description:
              "Complete OpenPI Web appearance object. Palette: default, mist, rose, pine. Font: codex, sans, serif, mono; system is a legacy alias for codex. Each color is empty for the theme default or #RRGGBB. Defaults to default palette, empty colors, Codex default font (codex). Replaces the whole object; preserve fields the user did not ask to change. Legacy mist/rose/pine ui_web_theme takes precedence; select system/light/dark when replacing a legacy preset. Omit to preserve the current object.",
          },
        ),
      ),
      browser_control: Type.Optional(
        Type.Boolean({
          description:
            "Allow model browser control. Off by default; requires Browser Bridge and a per-browser grant. Omit to preserve the current value.",
        }),
      ),
      browser_embedded: Type.Optional(
        Type.Boolean({
          description:
            "Allow the embedded browser when browser_control is on. Defaults to true.",
        }),
      ),
      browser_default: Type.Optional(
        Type.Union(
          [
            Type.Literal("embedded"),
            Type.Literal("chrome"),
            Type.Literal("edge"),
            Type.Literal("brave"),
            Type.Literal("chromium"),
            Type.Literal("safari"),
            Type.Literal("firefox"),
          ],
          {
            description:
              "Browser used when the user does not name one. Does not grant access. Defaults to embedded.",
          },
        ),
      ),
      browser_external: Type.Optional(
        Type.Array(
          Type.Union([
            Type.Literal("chrome"),
            Type.Literal("edge"),
            Type.Literal("brave"),
            Type.Literal("chromium"),
            Type.Literal("safari"),
            Type.Literal("firefox"),
          ]),
          {
            uniqueItems: true,
            description:
              "Explicitly allowed regular browsers. Empty by default. Replaces the existing grant list; requires installed, connected Browser Bridge.",
          },
        ),
      ),
      ui_web_chat_width: Type.Optional(
        Type.Union(
          [
            Type.Integer({
              minimum: MIN_WEB_CHAT_WIDTH,
              maximum: MAX_WEB_CHAT_WIDTH,
            }),
            Type.Literal("auto"),
          ],
          {
            description:
              "Fixed Web chat content width in pixels or auto for responsive sizing.",
          },
        ),
      ),
      ui_web_chat_font_size: Type.Optional(
        Type.Integer({
          minimum: MIN_WEB_CHAT_FONT_SIZE,
          maximum: MAX_WEB_CHAT_FONT_SIZE,
          description: `OpenPI Web chat font size in pixels (${MIN_WEB_CHAT_FONT_SIZE}-${MAX_WEB_CHAT_FONT_SIZE}, default ${DEFAULT_WEB_CHAT_FONT_SIZE}). Omit to preserve the current value.`,
        }),
      ),
      ui_web_sidebar_width: Type.Optional(
        Type.Integer({
          minimum: MIN_WEB_SIDEBAR_WIDTH,
          maximum: MAX_WEB_SIDEBAR_WIDTH,
          description: `OpenPI Web sidebar width in pixels (default ${DEFAULT_WEB_SIDEBAR_WIDTH}). Omit to preserve the current value.`,
        }),
      ),
      ui_web_auxiliary_width: Type.Optional(
        Type.Union(
          [
            Type.Integer({
              minimum: MIN_WEB_AUXILIARY_WIDTH,
              maximum: MAX_WEB_AUXILIARY_WIDTH,
            }),
            Type.Literal("auto"),
          ],
          {
            description:
              "Fixed Web tool pane width in pixels or auto for responsive sizing.",
          },
        ),
      ),
      ui_web_expand_thinking: Type.Optional(
        Type.Boolean({
          description:
            "Whether OpenPI Web thinking blocks are expanded by default. Existing blocks remain individually collapsible. Omit to preserve the current value.",
        }),
      ),
      ui_web_follow_up_behavior: Type.Optional(
        Type.Enum(["followUp", "steer"] as const, {
          type: "string",
          description:
            "Default delivery for messages sent while OpenPI Web is running: followUp queues the next turn (default), steer guides the active turn after its current tool step. This only sets the composer default; it never sends a message. Omit to preserve the current value.",
        }),
      ),
      ui_web_pinned_sort: Type.Optional(
        Type.Enum(["manual", "updated"] as const, {
          type: "string",
          description:
            "OpenPI Web pinned conversation order: manual (default) or recently updated. Omit to preserve the current value.",
        }),
      ),
      ui_web_sidebar_grouping: Type.Optional(
        Type.Enum(["project", "list"] as const, {
          type: "string",
          description:
            "OpenPI Web sidebar grouping: project (default) or one recent conversation list. Omit to preserve the current value.",
        }),
      ),
      ui_web_chats_sort: Type.Optional(
        Type.Enum(["manual", "updated"] as const, {
          type: "string",
          description:
            "OpenPI Web conversation order within projects and the recent list: recently updated (default) or manual. Omit to preserve the current value.",
        }),
      ),
      ui_web_projects_in_recents: Type.Optional(
        Type.Boolean({
          description:
            "Whether OpenPI Web recents includes conversations from unpinned projects (default true). Omit to preserve the current value.",
        }),
      ),
      ui_custom_footer: Type.Optional(
        Type.Boolean({
          description:
            "Whether to replace Pi's footer with the package dashboard footer. Defaults to true; omit to preserve the current value.",
        }),
      ),
      ui_footer_preset: Type.Optional(
        Type.Enum(FOOTER_PRESETS, {
          type: "string",
          description: `Convenient footer preset applied first: powerline (one-line ANSI256 blocks), powerline-mono (one-line gray powerline), compact (one-line plain text). ${FOOTER_PRESET_GUIDANCE} Style/lines overrides still win after the preset. Omit to preserve the current layout unless other footer fields are set.`,
        }),
      ),
      ui_footer_style: Type.Optional(
        Type.Enum(FOOTER_STYLES, {
          type: "string",
          description:
            "Footer visual style: plain (Pi theme separators), powerline (ANSI256 colored blocks with  seams), powerline-mono (high-contrast gray powerline). A Nerd Font renders Codicon metric glyphs and powerline seams as designed; text stays readable without it. Omit to preserve the current style (or the preset's style when a preset is applied).",
        }),
      ),
      ui_footer_lines: Type.Optional(
        Type.Array(
          Type.Array(Type.Enum(FOOTER_LAYOUT_ITEMS, { type: "string" }), {
            minItems: 1,
          }),
          {
            minItems: 1,
            description:
              "Declarative multi-line footer layout. Each row is an ordered list of metrics (cwd, model, thinking, context, cache, cost, throughput, git, pr) plus at most one flex for left/right alignment. Unknown/duplicate metrics are dropped; empty result falls back to the default. Cannot be combined with ui_footer_items.",
          },
        ),
      ),
      ui_footer_items: Type.Optional(
        Type.Array(Type.Enum(FOOTER_ITEMS, { type: "string" }), {
          minItems: 1,
          uniqueItems: true,
          description:
            "Legacy flat footer metric selection. Mapped onto the default one-line skeleton (metrics not listed are hidden). Prefer ui_footer_lines for custom multi-line layouts. Cannot be combined with ui_footer_lines. Operational activity remains visible whenever the custom footer is enabled. Omit to preserve the current selection.",
        }),
      ),
      subagent_result_display: Type.Optional(
        Type.Enum(DETAIL_DISPLAYS, {
          type: "string",
          description:
            "How completed Subagent results render by default in Pi and Web: full shows complete output; compact shows bounded status rows, with disclosure controls revealing the report. Omit to preserve the current value.",
        }),
      ),
      bash_tool_display: Type.Optional(
        Type.Enum(DETAIL_DISPLAYS, {
          type: "string",
          description:
            "How Bash commands and output render by default in Pi and Web: compact shows a semantic activity row with execution state; disclosure controls reveal command, output and evidence. Full expands the evidence and enclosing Web execution group by default. Omit to preserve the current value.",
        }),
      ),
      file_mutation_display: Type.Optional(
        Type.Enum(DETAIL_DISPLAYS, {
          type: "string",
          description:
            "How Write/Edit content and diffs render by default in Pi and Web: compact shows path, status and change counts; disclosure controls reveal native preview, output, error and diff. Full expands the evidence and enclosing Web execution group by default. Omit to preserve the current value.",
        }),
      ),
      subagent_role_models: Type.Optional(SUBAGENT_ROLE_MODELS_SCHEMA),
      post_edit_command: Type.Optional(
        Type.String({
          maxLength: POST_EDIT_COMMAND_MAX_CHARS,
          description:
            'A single shell command (maximum 500 characters) to run in the background after a turn with successful Write/Edit operations, e.g. "npm run format". Set a non-empty command only when the current user\'s /openpi-setup request explicitly asks to configure Post-edit; do not infer one while changing another setting. Runs once per changed turn, not per edit, and only in an interactive TUI session. Set to an empty string to turn it off. Omit to preserve the current value.',
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (params.web_access_action !== undefined) {
        if (
          Object.entries(params).some(
            ([key, value]) =>
              key !== "web_access_action" && value !== undefined,
          )
        )
          throw new Error(
            "Use web_access_action alone; optional package setup does not change OpenPI preferences.",
          );
        const text = await configureWebAccessPackage({
          action: params.web_access_action,
          cwd: ctx.cwd,
          agentDir: getAgentDir(),
          confirm: async (title, detail) => {
            if (ctx.hasUI) return ctx.ui.confirm(title, detail);
            // Web uses the same Session-owned, controller-bound review as ask_user.
            const pending = askWebQuestions(
              ctx.sessionManager,
              _toolCallId,
              [
                {
                  id: "web_access_review",
                  header: "联网搜索",
                  question: `${title}\n\n${detail}`,
                  options: [
                    {
                      label: "取消",
                      description: "保留当前设置，不安装或更改插件。",
                    },
                    {
                      label: "确认应用",
                      description: "按上面列出的插件来源和权限应用设置。",
                    },
                  ],
                },
              ],
              _signal,
            );
            if (!pending)
              throw new Error(
                "Optional web search setup requires Pi's native confirmation UI.",
              );
            const result = await pending;
            const answer =
              result.kind === "answered" ? result.answers[0] : undefined;
            return (
              result.kind === "answered" &&
              result.answers.length === 1 &&
              answer?.id === "web_access_review" &&
              answer.selected === "确认应用" &&
              !answer.note
            );
          },
          signal: _signal,
        });
        return {
          content: [{ type: "text", text }],
          details: {
            webAccess: params.web_access_action,
            requiresReload: true,
          },
        };
      }
      const modelFields = [
        params.suggestion_provider,
        params.suggestion_model,
        params.suggestion_reasoning,
      ];
      const supplied = modelFields.filter(
        (value) => value !== undefined,
      ).length;
      if (supplied !== 0 && supplied !== modelFields.length) {
        throw new Error(
          "suggestion_provider, suggestion_model, and suggestion_reasoning must be provided together, or all omitted.",
        );
      }

      const buildConfig = (current: MyPiSetupConfig) => {
        let modelSupport = current.webSearch.modelSupport;
        if (params.web_search_model_support !== undefined) {
          if (!ctx.model)
            throw new Error(
              "Select a current Session model before declaring native search support.",
            );
          const connection = webSearchConnection(ctx.model);
          modelSupport = modelSupport.filter(
            (entry) => !sameWebSearchConnection(entry, connection),
          );
          if (params.web_search_model_support !== null)
            modelSupport = [
              ...modelSupport,
              { ...connection, supported: params.web_search_model_support },
            ];
          if (modelSupport.length > 64)
            throw new Error(
              "Remove an old native search declaration before adding another (maximum 64).",
            );
        }
        let model = current.suggestions.model;
        if (params.suggestion_provider && params.suggestion_model) {
          const resolved = ctx.modelRegistry.find(
            params.suggestion_provider,
            params.suggestion_model,
          );
          if (!resolved) {
            throw new Error(
              `Unknown configured model: ${params.suggestion_provider}/${params.suggestion_model}`,
            );
          }
          model = {
            provider: resolved.provider,
            model: resolved.id,
            reasoning: params.suggestion_reasoning!,
          };
        }
        const suggestionsEnabled =
          params.suggestions_enabled ??
          (params.suggestion_provider ? true : current.suggestions.enabled);
        if (suggestionsEnabled && !model) {
          throw new Error(
            "Next-action suggestions require suggestion_provider, suggestion_model, and suggestion_reasoning.",
          );
        }

        const footer = applyFooterConfig(
          {
            footerStyle: current.ui.footerStyle,
            footerLines: current.ui.footerLines,
          },
          {
            ...(params.ui_footer_preset !== undefined
              ? { preset: params.ui_footer_preset as FooterPreset }
              : {}),
            ...(params.ui_footer_style !== undefined
              ? { style: params.ui_footer_style as FooterStyle }
              : {}),
            ...(params.ui_footer_lines !== undefined
              ? {
                  lines: params.ui_footer_lines as FooterLayoutItem[][],
                }
              : {}),
            ...(params.ui_footer_items !== undefined
              ? { items: params.ui_footer_items }
              : {}),
          },
        );

        const config: MyPiSetupConfig = {
          codeMode: {
            enabled: params.code_mode_enabled ?? current.codeMode.enabled,
          },
          response: {
            verbosity: params.response_verbosity ?? current.response.verbosity,
            reasoningSummary:
              params.response_reasoning_summary ??
              current.response.reasoningSummary,
          },
          webSearch: {
            enabled: params.web_search_enabled ?? current.webSearch.enabled,
            modelSupport,
          },
          suggestions: {
            enabled: suggestionsEnabled,
            ...(model ? { model } : {}),
          },
          workflows: {
            enabled: params.workflow_enabled ?? current.workflows.enabled,
            concurrency:
              params.workflow_concurrency ?? current.workflows.concurrency,
            maxAgentCalls:
              params.workflow_max_agent_calls ??
              current.workflows.maxAgentCalls,
          },
          childExecutions:
            params.child_execution_limit === undefined
              ? current.childExecutions
              : params.child_execution_limit === null
                ? {}
                : { maxActive: params.child_execution_limit },
          browser: {
            control: params.browser_control ?? current.browser.control,
            embedded: params.browser_embedded ?? current.browser.embedded,
            defaultBrowser:
              params.browser_default ?? current.browser.defaultBrowser,
            externalBrowsers:
              params.browser_external ?? current.browser.externalBrowsers,
          },
          ui: {
            webTheme:
              (params.ui_web_theme as WebTheme | undefined) ??
              current.ui.webTheme,
            webAppearance: params.ui_web_appearance ?? current.ui.webAppearance,
            webChatWidth: current.ui.webChatWidth,
            webChatWidthAuto: current.ui.webChatWidthAuto,
            webAuxiliaryWidth: current.ui.webAuxiliaryWidth,
            webAuxiliaryWidthAuto: current.ui.webAuxiliaryWidthAuto,
            ...webWidthPatch(
              params.ui_web_chat_width,
              params.ui_web_auxiliary_width,
            ),
            webSidebarWidth:
              params.ui_web_sidebar_width ?? current.ui.webSidebarWidth,
            webChatFontSize:
              params.ui_web_chat_font_size ?? current.ui.webChatFontSize,
            webExpandThinking:
              params.ui_web_expand_thinking ?? current.ui.webExpandThinking,
            webFollowUpBehavior:
              params.ui_web_follow_up_behavior ??
              current.ui.webFollowUpBehavior,
            webHiddenThinkingLevels:
              params.web_hidden_thinking_levels ??
              current.ui.webHiddenThinkingLevels,
            webPinnedSort:
              params.ui_web_pinned_sort ?? current.ui.webPinnedSort,
            webSidebarGrouping:
              params.ui_web_sidebar_grouping ?? current.ui.webSidebarGrouping,
            webChatsSort: params.ui_web_chats_sort ?? current.ui.webChatsSort,
            webProjectsInRecents:
              params.ui_web_projects_in_recents ??
              current.ui.webProjectsInRecents,
            showHeader: params.ui_show_header ?? current.ui.showHeader,
            customFooter: params.ui_custom_footer ?? current.ui.customFooter,
            ...footer,
            subagentResultDisplay:
              params.subagent_result_display ??
              current.ui.subagentResultDisplay,
            bashToolDisplay:
              params.bash_tool_display ?? current.ui.bashToolDisplay,
            fileMutationDisplay:
              params.file_mutation_display ?? current.ui.fileMutationDisplay,
          },
          postEdit: {
            command:
              params.post_edit_command !== undefined
                ? params.post_edit_command.trim()
                : current.postEdit.command,
          },
          subagents: {
            roleModels: applySubagentRoleModelUpdates(
              current.subagents.roleModels,
              params.subagent_role_models,
              (provider, modelId) => {
                const found = ctx.modelRegistry.find(provider, modelId);
                if (!found) return undefined;
                const available = ctx.modelRegistry.getAvailable?.();
                if (
                  Array.isArray(available) &&
                  !available.some(
                    (candidate) =>
                      candidate.provider === found.provider &&
                      candidate.id === found.id,
                  )
                ) {
                  throw new Error(
                    `Unavailable configured subagent role model: ${found.provider}/${found.id} (provider credentials are not configured).`,
                  );
                }
                return found;
              },
            ),
          },
        };
        return config;
      };

      // Patch the document as it is on disk now, not as it was when this call
      // started, and report any stored value that was normalized or migrated.
      _signal?.throwIfAborted();
      const { config, changed, replaced, diagnostics } =
        await updateSetupConfig(
          buildConfig,
          () => applySetupConfiguration(pi),
          _signal,
        );
      pi.events.emit(SETUP_CONFIG_CHANGED_CHANNEL, config);
      const text = formatSetupConfig(config);
      const note =
        diagnostics
          .map((item) => ` ${JSON.stringify(item.path)}: ${item.message}.`)
          .join("") +
        (replaced.length > 0
          ? ` Normalized or migrated stored values: ${replaced.join(", ")}.`
          : "");
      const receipt = buildSetupSuccessText(text, changed, note);
      if (ctx.hasUI)
        ctx.ui.notify(
          `${changed.length ? `Changed effective fields: ${changed.join(", ")}.` : "Effective configuration unchanged."} Saved OpenPI setup.\n${text}${note}`,
          "info",
        );
      return {
        content: [{ type: "text", text: receipt }],
        details: { ...config, setupReceipt: { changed } },
      };
    },
  });

  const setupHandler = async (
    args: string,
    ctx: ExtensionCommandContext,
    command: "openpi-setup" | "my-pi-setup",
  ) => {
    if (restorePlanModeState(ctx.sessionManager.getBranch()).planning) {
      const message =
        "Exit Plan mode before changing OpenPI settings, then retry /openpi-setup. No setup turn was started.";
      recordRejectedSetup("plan_mode_active", message);
      throw new Error(message);
    }
    const request = args.trim();
    const inspected = inspectSetupConfig();
    const diagnostics = formatSetupDiagnostics(inspected);
    if (ctx.hasUI)
      ctx.ui.notify(diagnostics, inspected.writable ? "info" : "error");
    if (!inspected.writable) {
      recordRejectedSetup(
        "config_read_failed",
        "OpenPI could not load a valid configuration, so setup was not started. Configuration writes are blocked and the file is unchanged. Repair the configuration, then retry /openpi-setup for diagnostics and recovery guidance.",
      );
      throw new Error(diagnostics);
    }
    const currentConfiguration = `${formatSetupConfig(inspected.config)}\n\n${diagnostics}`;
    const savedConfigExists = inspected.source === "disk";
    const currentModel = ctx.model
      ? `${ctx.model.provider}/${ctx.model.id}`
      : "unavailable";
    const currentThinking = pi.getThinkingLevel();
    const availableFusionSummary = summarizeAvailableFusionPairings({
      availableModels: (ctx.modelRegistry?.getAvailable?.() ??
        []) as readonly AvailableModelDescriptor[],
      currentModel: ctx.model
        ? { provider: ctx.model.provider, id: ctx.model.id }
        : undefined,
    });

    const prompt = request
      ? [
          "Configure the installed OpenPI package according to this request:",
          request,
          "",
          `Pi Skill and package requests use Pi's existing resource configuration and ordinary tools. Inspect native ownership and project trust, review a fixed package identity and installation permissions with the user through ask_user, preserve existing preferences and resource filters, and never reload this Session automatically. The one reviewed optional integration is ${WEB_ACCESS_PACKAGE.source}: use configure_my_pi_setup with web_access_action alone (install-exa when the user chooses Exa for a new profile; install-existing when the user chooses their existing preferences; disable for native user resource disabling). It enforces native confirmation and fixed package identity. Other resource-only requests must not call the OpenPI writer or change unrelated OpenPI settings. Report native persistence separately from active Session loading.`,
          "Current configuration:",
          currentConfiguration,
          ...(availableFusionSummary ? ["", availableFusionSummary] : []),
          EXPLICIT_VALUE_GUIDANCE,
          FOOTER_PRESET_GUIDANCE,
          "",
          "Footer tips: presets are powerline, powerline-mono, compact; style is plain/powerline/powerline-mono; custom layouts use ui_footer_lines (2D enum arrays with optional flex). Do not use ui_footer_items together with ui_footer_lines. Built-in Agent role models (explorer, implementer, reviewer, advisor) are shared by agent and workflow agent_type; they inherit the parent unless assigned an available registry model, and clearing an assignment restores inheritance. Custom agent-type files still override built-in role definitions. A Nerd Font renders Footer Codicons and powerline seams as designed; text stays readable without it. Changes apply immediately in the active TUI session.",
          "",
          "configure_my_pi_setup is available only for this setup run. If the run settles without a successful apply, the writer is hidden and a later change requires /openpi-setup <request>. Use configure_my_pi_setup to apply only the requested OpenPI-owned changes and preserve everything else. Interpret model names from the available Pi registry. Do not edit configuration files directly.",
          SETUP_REQUEST_VALIDATION,
        ]
      : buildInteractiveSetupPrompt({
          currentConfiguration,
          currentModel,
          currentThinking,
          savedConfigExists,
          ...(availableFusionSummary ? { availableFusionSummary } : {}),
        });

    if (!isOwnedToolAvailable(pi, "setup", CONFIGURE_MY_PI_SETUP_TOOL_NAME)) {
      resetEpisode();
      const message =
        "OpenPI could not find its owned configuration writer. Setup was not started; check for duplicate or mismatched OpenPI extension sources.";
      if (ctx.hasUI) ctx.ui.notify(message, "error");
      recordRejectedSetup("writer_activation_failed", message);
      throw new Error(message);
    }
    const requestId = `setup-${++requestSequence}`;
    pendingRequests.push({
      requestId,
      prompt: prompt.join("\n"),
      request: args,
      command,
    });
    if (episode === "idle") episode = "armed";
    if (ctx.isIdle() && episode === "armed") dispatchNextRequest(ctx);
  };

  pi.registerCommand("openpi-setup", {
    description: "View or change OpenPI configuration in natural language",
    handler: (args, ctx) => setupHandler(args, ctx, "openpi-setup"),
  });
  pi.registerCommand("my-pi-setup", {
    description: "Legacy alias — use /openpi-setup",
    handler: (args, ctx) => setupHandler(args, ctx, "my-pi-setup"),
  });
}
