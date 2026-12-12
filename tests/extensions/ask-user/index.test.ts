import assert from "node:assert/strict";
import test from "node:test";
import { registerWebQuestionBridge } from "../../../extensions/ask-user/web-bridge.ts";
import { stripVTControlCharacters } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import askUser, {
  type AskUserAnswer,
  type AskUserInput,
  MAX_ANSWER_DRAFT_UTF8_BYTES,
  answerDraftFits,
  formatAnswers,
  formatPreviewLine,
  formatReviewAnswer,
} from "../../../extensions/ask-user/index.ts";
import {
  prospectiveAnswerDraftFits,
  sanitizeAnswerDraftEditorInput,
} from "../../../extensions/ask-user/limits.ts";
import {
  ASK_USER_PROMPT_GUIDELINES,
  buildAskUserResultMessage,
} from "../../../extensions/ask-user/prompt.ts";
import {
  PLAN_MODE_CHANNEL,
  type PlanModeState,
} from "../../../extensions/shared/plan-mode-state.ts";
import {
  OPENPI_SETUP_EPISODE_CHANNEL,
  type OpenPiSetupEpisodeState,
} from "../../../extensions/shared/setup-episode-state.ts";

test("interaction tools follow overlapping Plan and Setup modes", () => {
  let active = ["read", "third_party_tool"];
  const channelHandlers = new Map<string, (state: unknown) => void>();
  let sessionStart: (() => void) | undefined;
  const pi = {
    registerTool(tool: { name: string }) {
      active = [...active.filter((name) => name !== tool.name), tool.name];
    },
    getActiveTools: () => [...active],
    setActiveTools(names: string[]) {
      active = [...names];
    },
    events: {
      on(channel: string, handler: (state: unknown) => void) {
        channelHandlers.set(channel, handler);
      },
    },
    on(event: string, handler: unknown) {
      if (event === "session_start") sessionStart = handler as () => void;
    },
  } as unknown as ExtensionAPI;

  askUser(pi);
  assert.ok(sessionStart);
  sessionStart();
  assert.deepEqual(active, ["read", "third_party_tool"]);

  channelHandlers.get(PLAN_MODE_CHANNEL)?.({
    planning: true,
  } satisfies PlanModeState);
  assert.deepEqual(active, ["read", "third_party_tool", "ask_user"]);

  channelHandlers.get(OPENPI_SETUP_EPISODE_CHANNEL)?.({
    active: true,
  } satisfies OpenPiSetupEpisodeState);
  assert.deepEqual(active, ["read", "third_party_tool", "ask_user"]);
  channelHandlers.get(PLAN_MODE_CHANNEL)?.({
    planning: false,
  } satisfies PlanModeState);
  assert.deepEqual(active, [
    "read",
    "third_party_tool",
    "ask_user",
    "human_handoff",
  ]);

  channelHandlers.get(OPENPI_SETUP_EPISODE_CHANNEL)?.({
    active: false,
  } satisfies OpenPiSetupEpisodeState);
  assert.deepEqual(active, ["read", "third_party_tool"]);
});

test("formats selected, noted, and custom answers", () => {
  const answers = [
    { id: "db", selected: "Postgres (Recommended)", note: "SQLite in tests" },
    { id: "region", custom: "Singapore" },
    { id: "scope", rephrase: true as const },
  ];
  assert.equal(
    formatAnswers(answers),
    "db: Postgres (Recommended) — SQLite in tests\nregion: Singapore\nscope: Rephrase or split this question",
  );
  assert.match(
    buildAskUserResultMessage({ kind: "answered", answers }),
    /db: Postgres \(Recommended\).*note: SQLite in tests/,
  );
});

test("preview truncation preserves Unicode characters and strips controls", () => {
  const rendered = formatPreviewLine(
    "123456789😀\u009b2J\u001b]52;c;payload\u0007safe",
    12,
  );
  const plain = stripVTControlCharacters(rendered);
  assert.match(plain, /😀…$/);
  assert.doesNotMatch(plain, /payload|[\u001b\u0080-\u009f]/);
});

test("prompt requires genuine ambiguity, recommendations, and no continue questions", () => {
  const text = ASK_USER_PROMPT_GUIDELINES.join("\n");
  assert.match(text, /genuine ambiguity/);
  assert.match(text, /recommendation first/);
  assert.match(text, /Never use it to ask whether to continue/);
  assert.match(text, /one question per independent finding/);
  assert.match(text, /blank free-form answer.*rephrased or split/i);
});

test("dismissal does not imply an answer", () => {
  assert.match(
    buildAskUserResultMessage({ kind: "dismissed" }),
    /Do not assume answers/,
  );
});

test("model-facing answers strip terminal controls and structural newlines", () => {
  const message = buildAskUserResultMessage({
    kind: "answered",
    answers: [
      {
        id: "safe\nspoofed",
        custom: "answer\u001b]52;c;payload\u0007\nnext",
        note: "note\ncontinued",
      },
    ],
  });
  assert.equal(stripVTControlCharacters(message), message);
  assert.doesNotMatch(message, /payload|\nnext|\ncontinued/);
  assert.match(message, /safe spoofed: answer next — note: note continued/);
});

test("answer drafts have a UTF-8 byte bound", () => {
  assert.equal(answerDraftFits("a".repeat(MAX_ANSWER_DRAFT_UTF8_BYTES)), true);
  assert.equal(
    answerDraftFits("a".repeat(MAX_ANSWER_DRAFT_UTF8_BYTES + 1)),
    false,
  );
  assert.equal(
    answerDraftFits("界".repeat(Math.floor(MAX_ANSWER_DRAFT_UTF8_BYTES / 3))),
    true,
  );
  assert.equal(
    answerDraftFits(
      "界".repeat(Math.floor(MAX_ANSWER_DRAFT_UTF8_BYTES / 3) + 1),
    ),
    false,
  );
  assert.equal(
    prospectiveAnswerDraftFits(
      "a".repeat(4_000),
      `\u001b[200~${"b".repeat(4_001)}\u001b[201~`,
    ),
    false,
  );
  assert.equal(
    sanitizeAnswerDraftEditorInput(
      "\u001b[200~safe\u202e\u001b]52;c;payload\u0007tail\u001b[201~",
    ),
    "\u001b[200~safetail\u001b[201~",
  );
});

test("review summaries are single-line, terminal-safe, and bounded", () => {
  const answer = formatReviewAnswer(
    {
      id: "region",
      custom: "Singapore\nwith controls\u001b]52;c;payload\u0007",
      note: "close to users",
    },
    32,
  );
  assert.equal(stripVTControlCharacters(answer), answer);
  assert.doesNotMatch(answer, /\n|payload/);
  assert.ok([...answer].length <= 32);
  assert.match(answer, /…$/);
});

interface InteractiveComponent {
  render(width: number): string[];
  handleInput(data: string): void;
}

interface AskUserToolResult {
  details: {
    answers: AskUserAnswer[];
    cancelled: boolean;
  };
}

type AskUserExecute = (
  toolCallId: string,
  params: AskUserInput,
  signal: AbortSignal,
  onUpdate: undefined,
  ctx: ExtensionContext,
) => Promise<AskUserToolResult>;

const identityTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

const input = {
  enter: "\r",
  escape: "\u001b",
  tab: "\t",
  up: "\u001b[A",
  down: "\u001b[B",
} as const;

async function runQuestionnaire(
  params: AskUserInput,
  drive: (component: InteractiveComponent, doneCalls: () => number) => void,
) {
  let execute: AskUserExecute | undefined;
  let active: string[] = [];
  const pi = {
    registerTool(definition: { name: string; execute: AskUserExecute }) {
      if (definition.name === "ask_user") execute = definition.execute;
      active = [
        ...active.filter((name) => name !== definition.name),
        definition.name,
      ];
    },
    getActiveTools: () => [...active],
    setActiveTools(names: string[]) {
      active = [...names];
    },
    events: { on() {} },
    on() {},
  } as unknown as ExtensionAPI;
  askUser(pi);
  assert.ok(execute);

  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      custom: async (
        factory: (
          tui: {
            requestRender(): void;
            terminal: { rows: number; columns: number };
          },
          theme: typeof identityTheme,
          keybindings: object,
          done: (value: AskUserAnswer[] | null) => void,
        ) => InteractiveComponent,
      ) =>
        new Promise<AskUserAnswer[] | null>((resolve) => {
          let calls = 0;
          const component = factory(
            {
              requestRender() {},
              terminal: { rows: 24, columns: 100 },
            },
            identityTheme,
            {},
            (value) => {
              calls++;
              resolve(value);
            },
          );
          drive(component, () => calls);
        }),
    },
  } as unknown as ExtensionContext;

  return execute("ask-1", params, new AbortController().signal, undefined, ctx);
}

test("option labels with the same terminal-safe display identity are rejected before UI", async () => {
  let uiOpened = false;
  await assert.rejects(
    runQuestionnaire(
      {
        questions: [
          {
            id: "database",
            header: "Database",
            question: "Which database?",
            options: [
              { label: "Café", description: "Composed Unicode" },
              {
                label: "  \u001b[31mCafe\u200d\u0301\u001b[0m\n",
                description:
                  "Joiner blocks composition until identity normalization",
              },
            ],
          },
        ],
      },
      () => {
        uiOpened = true;
        throw new Error("UI must not open for ambiguous option labels");
      },
    ),
    /question "database" option labels must be unique/,
  );
  assert.equal(uiOpened, false);
});

test("visibly distinct option labels remain valid", async () => {
  const result = await runQuestionnaire(
    {
      questions: [
        {
          id: "accent",
          header: "Accent",
          question: "Which spelling?",
          options: [
            { label: "Café", description: "Accented spelling" },
            { label: "Cafe", description: "Plain spelling" },
          ],
        },
      ],
    },
    (component) => {
      component.handleInput(input.enter);
      component.handleInput(input.enter);
    },
  );
  assert.deepEqual(result.details.answers, [
    { id: "accent", selected: "Café" },
  ]);
});

const reviewQuestions = {
  questions: [
    {
      id: "db",
      header: "Database",
      question: "Which database?",
      options: [
        { label: "Postgres", description: "Production database" },
        { label: "SQLite", description: "Local database" },
      ],
    },
    {
      id: "region",
      header: "Region",
      question: "Which region?",
      options: [
        { label: "Singapore", description: "Asia Pacific" },
        { label: "Frankfurt", description: "Europe" },
      ],
    },
  ],
} satisfies AskUserInput;

test("questionnaire rendering strips controls and wraps long CJK text without dropping it", async () => {
  const payload = "\u001b]52;c;hidden\u0007";
  const cjk = "界".repeat(40);
  let questionScreen = "";
  let reviewScreen = "";
  await runQuestionnaire(
    {
      questions: [
        {
          id: "safe",
          header: `Header${payload}`,
          question: `${cjk}${payload}`,
          options: [
            {
              label: `First${payload}`,
              description: `Description${payload}`,
            },
            { label: "Second", description: "Fallback" },
          ],
        },
      ],
    },
    (component) => {
      questionScreen = component.render(20).join("\n");
      component.handleInput(input.enter);
      reviewScreen = component.render(40).join("\n");
      component.handleInput(input.enter);
    },
  );

  assert.doesNotMatch(questionScreen, /\u001b\]52|hidden/);
  assert.equal(questionScreen.match(/界/g)?.length, 40);
  assert.doesNotMatch(reviewScreen, /\u001b\]52|hidden/);
});

test("answers stay draft until review, where any question can be revised", async () => {
  const result = await runQuestionnaire(
    reviewQuestions,
    (component, doneCalls) => {
      component.handleInput(input.enter); // Postgres
      component.handleInput(input.down);
      component.handleInput(input.enter); // Frankfurt

      const firstReview = stripVTControlCharacters(
        component.render(100).join("\n"),
      );
      assert.match(firstReview, /Review answers/);
      assert.match(firstReview, /Database — Postgres/);
      assert.match(firstReview, /Region — Frankfurt/);
      assert.equal(doneCalls(), 0, "draft answers must not auto-submit");

      component.handleInput(input.up); // submit -> Region
      component.handleInput(input.enter); // reopen Region
      component.handleInput(input.up); // Frankfurt -> Singapore
      component.handleInput(input.enter); // save revised draft -> review
      assert.equal(doneCalls(), 0);
      component.handleInput(input.enter); // explicit Submit answers
    },
  );

  assert.equal(result.details.cancelled, false);
  assert.deepEqual(result.details.answers, [
    { id: "db", selected: "Postgres" },
    { id: "region", selected: "Singapore" },
  ]);
});

test("free-form text survives leaving and reopening its draft editor", async () => {
  const result = await runQuestionnaire(
    { questions: [reviewQuestions.questions[0]!] },
    (component, doneCalls) => {
      component.handleInput("3"); // Write my own answer
      for (const character of "draft") component.handleInput(character);
      component.handleInput(input.escape); // preserve draft, return to options
      component.handleInput(input.enter); // reopen Other with the saved draft
      component.handleInput(input.enter); // save answer -> review
      assert.equal(doneCalls(), 0);
      component.handleInput(input.enter); // explicit submit
    },
  );

  assert.deepEqual(result.details.answers, [{ id: "db", custom: "draft" }]);
});

test("active TUI drafts strip terminal and bidi spoofing controls", async () => {
  let draftScreen = "";
  const result = await runQuestionnaire(
    { questions: [reviewQuestions.questions[0]!] },
    (component) => {
      component.handleInput("3"); // Write my own answer
      component.handleInput(
        "\u001b[200~safe\u202e\u001b]52;c;payload\u0007tail\u001b[201~",
      );
      draftScreen = component.render(100).join("\n");
      component.handleInput(input.enter); // answer -> review
      component.handleInput(input.enter); // submit
    },
  );

  const plainDraftScreen = stripVTControlCharacters(draftScreen);
  assert.doesNotMatch(plainDraftScreen, /payload|\u202e/);
  assert.match(plainDraftScreen, /safetail/);
  assert.deepEqual(result.details.answers, [{ id: "db", custom: "safetail" }]);
});

test("compact paste content survives Escape and reopening the draft", async () => {
  const draft = "界".repeat(600);
  const result = await runQuestionnaire(
    { questions: [reviewQuestions.questions[0]!] },
    (component) => {
      component.handleInput("3"); // Write my own answer
      component.handleInput(`\u001b[200~${draft}\u001b[201~`);
      component.handleInput(input.escape); // preserve expanded draft
      component.handleInput(input.enter); // reopen Other
      component.handleInput(input.enter); // save -> review
      component.handleInput(input.enter); // submit
    },
  );

  assert.deepEqual(result.details.answers, [{ id: "db", custom: draft }]);
});

test("a full-size draft can still be submitted", async () => {
  const draft = "a".repeat(MAX_ANSWER_DRAFT_UTF8_BYTES);
  let reviewShown = false;
  let extraTextRejected = false;
  const result = await runQuestionnaire(
    { questions: [reviewQuestions.questions[0]!] },
    (component) => {
      component.handleInput("3");
      component.handleInput(`\u001b[200~${draft}\u001b[201~`);
      component.handleInput("b");
      extraTextRejected = component
        .render(100)
        .join("\n")
        .includes("Answer drafts are limited");
      component.handleInput(input.enter);
      reviewShown = component.render(100).join("\n").includes("Review answers");
      if (reviewShown) component.handleInput(input.enter);
      else {
        component.handleInput(input.escape);
        component.handleInput(input.escape);
      }
    },
  );
  assert.equal(extraTextRejected, true);
  assert.equal(
    reviewShown,
    true,
    "Enter must open review for a valid 8000-byte draft",
  );
  assert.deepEqual(result.details.answers, [{ id: "db", custom: draft }]);
});

test("a full-size draft permits backspace before new text", async () => {
  const draft = "a".repeat(MAX_ANSWER_DRAFT_UTF8_BYTES - 1);
  let reviewShown = false;
  let backspaceRejected = false;
  const result = await runQuestionnaire(
    { questions: [reviewQuestions.questions[0]!] },
    (component) => {
      component.handleInput("3");
      component.handleInput(draft);
      component.handleInput("z");
      component.handleInput("\u007f");
      backspaceRejected = component
        .render(100)
        .join("\n")
        .includes("Answer drafts are limited");
      component.handleInput("b");
      component.handleInput(input.enter);
      reviewShown = component.render(100).join("\n").includes("Review answers");
      if (reviewShown) component.handleInput(input.enter);
      else {
        component.handleInput(input.escape);
        component.handleInput(input.escape);
      }
    },
  );
  assert.equal(
    backspaceRejected,
    false,
    "Backspace must not consume draft bytes",
  );
  assert.equal(reviewShown, true);
  assert.deepEqual(result.details.answers, [{ id: "db", custom: `${draft}b` }]);
});

test("a blank free-form draft explicitly requests a rephrased question", async () => {
  const result = await runQuestionnaire(
    { questions: [reviewQuestions.questions[0]!] },
    (component, doneCalls) => {
      component.handleInput("3"); // Write my own answer
      component.handleInput(input.enter); // blank -> rephrase draft -> review
      assert.equal(doneCalls(), 0);
      assert.match(
        stripVTControlCharacters(component.render(100).join("\n")),
        /Rephrase or split this question/,
      );
      component.handleInput(input.up); // submit -> question row
      component.handleInput(input.enter); // reopen rephrase draft
      assert.match(
        stripVTControlCharacters(component.render(100).join("\n")),
        /❯ ✎ Write my own answer/,
      );
      component.handleInput(input.enter); // reopen blank editor
      component.handleInput(input.enter); // keep rephrase draft -> review
      component.handleInput(input.enter); // explicit submit
    },
  );

  assert.deepEqual(result.details.answers, [{ id: "db", rephrase: true }]);
  assert.match(
    buildAskUserResultMessage({
      kind: "answered",
      answers: result.details.answers,
    }),
    /\[rephrase or split this question\]/,
  );
});

test("an oversized compact paste is rejected without clearing the existing draft", async () => {
  const result = await runQuestionnaire(
    { questions: [reviewQuestions.questions[0]!] },
    (component, doneCalls) => {
      component.handleInput("3"); // Write my own answer
      for (const character of "kept") component.handleInput(character);
      component.handleInput(`\u001b[200~${"x".repeat(1_000_000)}\u001b[201~`);
      component.handleInput(input.enter); // existing bounded draft -> review
      assert.equal(doneCalls(), 0);
      component.handleInput(input.enter); // explicit submit
    },
  );

  assert.deepEqual(result.details.answers, [{ id: "db", custom: "kept" }]);
});

test("split oversized bracketed paste is discarded before Editor accumulates it", async () => {
  const result = await runQuestionnaire(
    { questions: [reviewQuestions.questions[0]!] },
    (component, doneCalls) => {
      component.handleInput("3"); // Write my own answer
      for (const character of "kept") component.handleInput(character);
      component.handleInput("\u001b[200~");
      component.handleInput("x".repeat(4_000));
      component.handleInput("x".repeat(4_001));
      component.handleInput("\u001b[20");
      component.handleInput("1~");
      component.handleInput(input.enter); // bounded original draft -> review
      assert.equal(doneCalls(), 0);
      component.handleInput(input.enter); // submit
    },
  );

  assert.deepEqual(result.details.answers, [{ id: "db", custom: "kept" }]);
});

test("notes survive leaving and reopening their draft editor", async () => {
  const result = await runQuestionnaire(
    { questions: [reviewQuestions.questions[0]!] },
    (component, doneCalls) => {
      component.handleInput(input.tab);
      for (const character of "local tests") component.handleInput(character);
      component.handleInput(input.escape);
      component.handleInput(input.tab);
      component.handleInput(input.enter); // save selected option + note -> review
      assert.equal(doneCalls(), 0);
      component.handleInput(input.enter); // explicit submit
    },
  );

  assert.deepEqual(result.details.answers, [
    { id: "db", selected: "Postgres", note: "local tests" },
  ]);
});

test("dismissing the review returns no draft answers", async () => {
  const result = await runQuestionnaire(
    { questions: [reviewQuestions.questions[0]!] },
    (component) => {
      component.handleInput(input.enter); // answer -> review
      component.handleInput(input.escape); // dismiss all drafts
    },
  );

  assert.equal(result.details.cancelled, true);
  assert.deepEqual(result.details.answers, []);
});

interface CapturedInteractionTool {
  executionMode?: string;
  promptGuidelines?: string[];
  execute: unknown;
}

function captureInteractionTools() {
  const tools = new Map<string, CapturedInteractionTool>();
  let active: string[] = [];
  const pi = {
    registerTool(definition: CapturedInteractionTool & { name: string }) {
      tools.set(definition.name, definition);
      active = [
        ...active.filter((name) => name !== definition.name),
        definition.name,
      ];
    },
    getActiveTools: () => [...active],
    setActiveTools(names: string[]) {
      active = [...names];
    },
    events: { on() {} },
    on() {},
  } as unknown as ExtensionAPI;
  askUser(pi);
  return tools;
}

test("interaction tools are sequential and expose bounded usage guidance", () => {
  const tools = captureInteractionTools();
  assert.equal(tools.get("ask_user")?.executionMode, "sequential");
  assert.match(
    tools.get("ask_user")?.promptGuidelines?.join("\n") ?? "",
    /one question per independent finding/,
  );
  assert.equal(tools.get("human_handoff")?.executionMode, "sequential");
  assert.match(
    tools.get("human_handoff")?.promptGuidelines?.join("\n") ?? "",
    /only for an action the user must perform outside the available tools/,
  );
});

test("RPC dialogs preserve drafts, allow revision, and require explicit review", async () => {
  const execute = toolsExecute<AskUserExecute>("ask_user");
  let selectCalls = 0;
  const notes = ["first note", "revised note"];
  const ctx = {
    mode: "rpc",
    hasUI: true,
    ui: {
      async select(title: string, options: string[]) {
        selectCalls++;
        assert.equal(stripVTControlCharacters(title), title);
        assert.ok(
          options.every(
            (option) => stripVTControlCharacters(option) === option,
          ),
        );
        if (title === "Review answers") {
          return selectCalls === 2 ? options[0] : options.at(-2);
        }
        return selectCalls === 1 ? options[0] : options[1];
      },
      async input() {
        return notes.shift();
      },
      notify() {
        throw new Error("bounded RPC answers should not notify");
      },
    },
  } as unknown as ExtensionContext;

  const result = await execute(
    "ask-rpc",
    { questions: [reviewQuestions.questions[0]!] },
    new AbortController().signal,
    undefined,
    ctx,
  );

  assert.equal(selectCalls, 4);
  assert.deepEqual(result.details.answers, [
    { id: "db", selected: "SQLite", note: "revised note" },
  ]);
  assert.equal(result.details.cancelled, false);
});

test("RPC dialogs show an option preview before accepting that choice", async () => {
  const execute = toolsExecute<AskUserExecute>("ask_user");
  let selectCalls = 0;
  let preview = "";
  const ctx = {
    mode: "rpc",
    hasUI: true,
    ui: {
      async select(title: string, options: string[]) {
        selectCalls++;
        if (title === "Review answers") return options.at(-2);
        return selectCalls === 1 ? options[0] : options[1];
      },
      async confirm(_title: string, message: string) {
        preview = message;
        return false;
      },
      async input() {
        return "";
      },
      notify() {
        throw new Error("bounded RPC answers should not notify");
      },
    },
  } as unknown as ExtensionContext;

  const result = await execute(
    "ask-rpc-preview",
    {
      questions: [
        {
          id: "deploy",
          header: "Deploy",
          question: "Which deployment?",
          options: [
            {
              label: "Production",
              description: "Deploy to users",
              preview: "replicas: 3\nregion: sg",
            },
            { label: "Staging", description: "Deploy for testing" },
          ],
        },
      ],
    },
    new AbortController().signal,
    undefined,
    ctx,
  );

  assert.equal(preview, "replicas: 3\nregion: sg");
  assert.deepEqual(result.details.answers, [
    { id: "deploy", selected: "Staging" },
  ]);
});

type HumanHandoffExecute = (
  toolCallId: string,
  params: {
    title: string;
    instructions: string;
    completionSignal: string;
  },
  signal: AbortSignal,
  onUpdate: undefined,
  ctx: ExtensionContext,
) => Promise<{
  content: Array<{ type: "text"; text: string }>;
  details: { status: string; note?: string };
}>;

function toolsExecute<T>(name: string) {
  const execute = captureInteractionTools().get(name)?.execute;
  assert.ok(execute, `${name} must be registered`);
  return execute as T;
}

test("Web handoff accepts only a reviewed status and maps expiry to cancellation", async () => {
  const execute = toolsExecute<HumanHandoffExecute>("human_handoff");
  const scope = {};
  const ctx = {
    hasUI: false,
    sessionManager: scope,
  } as unknown as ExtensionContext;
  const params = {
    title: "Sign in",
    instructions: "Open the login page",
    completionSignal: "Account visible",
  };
  const signal = new AbortController().signal;
  const unregister = registerWebQuestionBridge(
    scope,
    async (_id, questions, _signal, handoff) => {
      assert.deepEqual(handoff, params);
      return {
        kind: "answered",
        answers: [
          {
            id: "handoff",
            selected: questions[0]!.options[1]!.label,
            note: "No access",
          },
        ],
      };
    },
  );
  try {
    const result = await execute("handoff-web", params, signal, undefined, ctx);
    assert.deepEqual(result.details, { status: "unable", note: "No access" });
    assert.match(result.content[0]!.text, /Do not claim it succeeded/);
  } finally {
    unregister();
  }
  const expire = registerWebQuestionBridge(scope, async () => ({
    kind: "expired",
  }));
  try {
    assert.equal(
      (await execute("expired", params, signal, undefined, ctx)).details.status,
      "cancelled",
    );
  } finally {
    expire();
  }
  assert.equal(
    (await execute("missing", params, signal, undefined, ctx)).details.status,
    "unavailable",
  );
});

test("human handoff reviews status and tells the agent to verify completion", async () => {
  const execute = toolsExecute<HumanHandoffExecute>("human_handoff");
  let selectCalls = 0;
  let confirmCalls = 0;
  const ctx = {
    mode: "rpc",
    hasUI: true,
    ui: {
      async select(title: string, options: string[]) {
        selectCalls++;
        assert.match(title, /Sign in/);
        assert.match(title, /Done when: dashboard shows account/);
        return options[0];
      },
      async input() {
        return "signed in";
      },
      async confirm(_title: string, message: string) {
        confirmCalls++;
        assert.match(message, /Expected completion signal/);
        return confirmCalls === 2;
      },
      notify() {
        throw new Error("bounded handoff notes should not notify");
      },
    },
  } as unknown as ExtensionContext;

  const result = await execute(
    "handoff-1",
    {
      title: "Sign in",
      instructions: "Complete the browser login.",
      completionSignal: "dashboard shows account",
    },
    new AbortController().signal,
    undefined,
    ctx,
  );

  assert.equal(selectCalls, 2, "a rejected review must reopen the handoff");
  assert.equal(confirmCalls, 2);
  assert.deepEqual(result.details, {
    status: "completed",
    note: "signed in",
  });
  assert.match(result.content[0]?.text ?? "", /not proof of completion/i);
  assert.match(result.content[0]?.text ?? "", /Verify the expected signal/);
});
