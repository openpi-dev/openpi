export type WorkbarTool =
  | "launcher"
  | "side-conversation"
  | "review"
  | "terminal"
  | "browser"
  | "files"
  | "sources";

export interface WorkbarPlanPreview {
  id: string;
  title: string;
  markdown: string;
  entryId?: string;
  toolCallId?: string;
  truncated?: boolean;
  ready?: boolean;
  rawEvidence?: string;
}

export interface WorkbarArtifactPreview {
  id?: string;
  path: string;
  title?: string;
}

export interface WorkbarTurnReviewTarget {
  promptEntryId: string;
  filePath?: string;
  title?: string;
  turnLabel?: string;
  revision?: number;
}

export interface WorkbarExternalOpenRequest {
  revision: number;
  /** Ephemeral focus owner, never part of a saved tab or reading position. */
  opener?: HTMLElement;
  requestId?: string;
  sessionId?: string;
  sessionPath?: string;
  kind:
    | "file"
    | "plan"
    | "artifact"
    | "review"
    | "browser"
    | "terminal"
    | "tool";
  path?: string;
  id?: string;
  title?: string;
  markdown?: string;
  entryId?: string;
  toolCallId?: string;
  truncated?: boolean;
  ready?: boolean;
  rawEvidence?: string;
  url?: string;
  tool?: WorkbarTool;
  pane?: "active" | "split";
  promptEntryId?: string;
  turnLabel?: string;
  filePath?: string;
}
