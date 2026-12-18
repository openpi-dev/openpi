import assert from "node:assert/strict";
import test from "node:test";
import modelInfoExtension from "../../../extensions/model-info/index.ts";
import {
  buildSoftSplitCodemodePlan,
  INDEPENDENT_ACCEPTANCE_CHECK_GUIDELINE,
  shouldSuggestIndependentAcceptanceChecks,
} from "../../../extensions/model-info/soft-split-codemode.ts";
import {
  boundChildSessionManagers,
  releaseBoundChildSessionManager,
} from "../../../extensions/shared/child-identity.ts";

test("Wave AI-1: soft-split uses Pi toolSnippets, preserves overrides/MCP/setup episodes, and documents read image blocks", () => {
  const toolSnippets: Record<string, string> = {
    read: "Read file contents",
    bash: "Execute bash commands",
    edit: "Make precise file edits",
    write: "Create or overwrite files",
    grep: "Search file contents",
    find: "Find files by glob",
    ls: "List directory contents",
    codemode: "Run JavaScript that calls other tools",
    agent: "Delegate independent parallel or isolated work",
    mcp_custom_query: "Query internal catalog",
  };

  // Standard built-in tools (Pi ToolInfo has exposure + sourceInfo, no promptSnippet)
  const plan = buildSoftSplitCodemodePlan({
    selectedTools: Object.keys(toolSnippets),
    toolSnippets,
    allTools: [
      { name: "read", exposure: "direct" },
      { name: "bash", exposure: "direct" },
      { name: "edit", exposure: "direct" },
      { name: "write", exposure: "direct" },
      { name: "grep", exposure: "direct" },
      { name: "find", exposure: "direct" },
      { name: "ls", exposure: "direct" },
      {
        name: "codemode",
        exposure: "model-only",
        sourceInfo: { path: "builtin:codemode", source: "builtin" },
      },
      {
        name: "agent",
        exposure: "model-only",
        sourceInfo: { path: "/ext/subagents/index.ts" },
      },
      {
        name: "mcp_custom_query",
        exposure: "direct",
        sourceInfo: { path: "/ext/mcp/index.ts" },
      },
    ],
    codemodeMode: "on",
    isChildSession: false,
  });
  assert.ok(plan, "expected soft-split plan");
  assert.deepEqual(plan.omittedSnippetTools, ["read", "grep", "find", "ls"]);
  assert.ok(
    plan.codemodeToolsSection.includes('type: "image"') &&
      plan.codemodeToolsSection.includes("image()"),
    `read doc must document image block return shape:\n${plan.codemodeToolsSection}`,
  );

  // Model-only or extension override of `bash` must NOT be moved into codemode_tools!
  const overridePlan = buildSoftSplitCodemodePlan({
    selectedTools: ["read", "bash", "grep", "edit", "codemode"],
    toolSnippets: {
      read: "Read",
      bash: "Guarded bash",
      grep: "Grep",
      edit: "Edit",
      codemode: "Codemode",
    },
    allTools: [
      { name: "read", exposure: "direct" },
      {
        name: "bash",
        exposure: "model-only",
        sourceInfo: { path: "/custom/guarded-bash.ts" },
      },
      { name: "grep", exposure: "direct" },
      { name: "edit", exposure: "direct" },
      {
        name: "codemode",
        exposure: "model-only",
        sourceInfo: { path: "builtin:codemode" },
      },
    ],
    codemodeMode: "on",
  });
  assert.ok(overridePlan);
  assert.deepEqual(overridePlan.omittedSnippetTools, ["read", "grep"]);
  assert.ok(!overridePlan.codemodeToolsSection.includes("### `bash`"));

  // Setup episode must skip soft-split cleanly (preserving dynamic tool toggling)
  assert.equal(
    buildSoftSplitCodemodePlan({
      selectedTools: [
        "read",
        "bash",
        "edit",
        "codemode",
        "configure_my_pi_setup",
      ],
      toolSnippets: {
        read: "Read",
        bash: "Bash",
        edit: "Edit",
        codemode: "Codemode",
        configure_my_pi_setup: "Configure setup",
      },
      codemodeMode: "on",
    }),
    null,
  );

  // Must return null in codemode:only, child sessions, or without codemode
  assert.equal(
    buildSoftSplitCodemodePlan({
      selectedTools: ["read", "bash", "edit", "write", "codemode"],
      toolSnippets,
      codemodeMode: "only",
    }),
    null,
  );
  assert.equal(
    buildSoftSplitCodemodePlan({
      selectedTools: ["read", "bash", "edit", "write", "codemode"],
      toolSnippets,
      codemodeMode: "on",
      isChildSession: true,
    }),
    null,
  );
  assert.equal(
    buildSoftSplitCodemodePlan({
      selectedTools: ["read", "bash", "edit", "write"],
      toolSnippets,
      codemodeMode: "on",
    }),
    null,
  );
});

test("native api() discovery needs no soft-split even without a codemode section", () => {
  const plan = buildSoftSplitCodemodePlan({
    selectedTools: ["read", "bash", "codemode"],
    allTools: [
      {
        name: "codemode",
        description: "Use `await api(...)` to discover tools.",
      },
    ],
    codemodeMode: "on",
  });
  assert.equal(plan, null);
});

test("Wave AI-2: model-info mutates Pi toolSnippets without freezing sections.tools, respects custom sections, and stays silent for children", () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const fakePi = {
    on(name: string, fn: (...args: unknown[]) => unknown) {
      handlers.set(name, fn);
    },
    events: { on() {}, emit() {} },
    registerMessageRenderer() {},
    registerCommand() {},
    getActiveTools: () => [
      "read",
      "bash",
      "edit",
      "write",
      "grep",
      "find",
      "ls",
      "codemode",
      "agent",
    ],
    getAllTools: () => [
      { name: "read", exposure: "direct" },
      { name: "bash", exposure: "direct" },
      { name: "edit", exposure: "direct" },
      { name: "write", exposure: "direct" },
      { name: "grep", exposure: "direct" },
      { name: "find", exposure: "direct" },
      { name: "ls", exposure: "direct" },
      {
        name: "codemode",
        exposure: "model-only",
        sourceInfo: { path: "builtin:codemode" },
      },
      {
        name: "agent",
        exposure: "model-only",
        sourceInfo: { path: "/ext/subagents/index.ts" },
      },
    ],
    getSettings: () => ({ codemode: { mode: "on" } }),
    appendEntry() {},
    sendMessage() {},
  };
  modelInfoExtension(fakePi as never);
  const beforeStart = handlers.get("before_agent_start");
  assert.ok(beforeStart);

  // 1. Parent coding session with codemode: "on" omits workspace snippets and leaves sections.tools owned by Pi
  const parentEvent = {
    prompt: "solve task",
    systemPrompt: "",
    systemPromptOptions: {
      selectedTools: [
        "read",
        "bash",
        "edit",
        "write",
        "grep",
        "find",
        "ls",
        "codemode",
        "agent",
      ],
      toolSnippets: {
        read: "Read files",
        bash: "Run shell",
        edit: "Edit files",
        write: "Write files",
        grep: "Grep files",
        find: "Find files",
        ls: "List files",
        codemode: "Run JS",
        agent: "Delegate work",
      } as Record<string, string>,
      skills: [],
      sections: {} as Record<string, string | undefined>,
      promptGuidelines: [] as string[],
    },
  };
  const nativeEvent = structuredClone(parentEvent);
  const nativeOptions = nativeEvent.systemPromptOptions;
  nativeOptions.sections.codemode = "Native workspace declarations";
  const snippets = { ...nativeOptions.toolSnippets };
  beforeStart(nativeEvent, { cwd: process.cwd(), mode: "json" });
  assert.equal(
    nativeOptions.sections.codemode,
    "Native workspace declarations",
  );
  assert.deepEqual(nativeOptions.toolSnippets, snippets);
  assert.equal(nativeOptions.sections.codemode_tools, undefined);
  assert.ok(
    nativeOptions.promptGuidelines.includes(
      INDEPENDENT_ACCEPTANCE_CHECK_GUIDELINE,
    ),
  );

  beforeStart(parentEvent, { cwd: process.cwd(), mode: "json" });
  assert.equal(
    parentEvent.systemPromptOptions.sections.tools,
    undefined,
    "must keep sections.tools dynamic (owned by Pi)",
  );
  // Explicit empty-string overrides survive Pi's next-turn merge (`{ ...baseSnippets, ...overrides }`)
  const mergedNextTurn = {
    read: "Read files",
    bash: "Run shell",
    edit: "Edit files",
    write: "Write files",
    grep: "Grep files",
    find: "Find files",
    ls: "List files",
    codemode: "Run JS",
    agent: "Delegate work",
    ...parentEvent.systemPromptOptions.toolSnippets,
  };
  const visibleAfterMerge = Object.entries(mergedNextTurn)
    .filter(([, snippet]) => Boolean(snippet))
    .map(([name]) => name)
    .sort();
  assert.deepEqual(visibleAfterMerge, [
    "agent",
    "bash",
    "codemode",
    "edit",
    "write",
  ]);
  assert.ok(
    parentEvent.systemPromptOptions.sections.codemode_tools?.includes(
      "### `read`",
    ),
  );
  assert.ok(
    parentEvent.systemPromptOptions.promptGuidelines.includes(
      INDEPENDENT_ACCEPTANCE_CHECK_GUIDELINE,
    ),
  );

  // 2. Existing custom sections.tools must not be overwritten or have toolSnippets modified
  const customEvent = {
    prompt: "solve task",
    systemPrompt: "",
    systemPromptOptions: {
      selectedTools: ["read", "bash", "edit", "write", "codemode"],
      toolSnippets: {
        read: "Read",
        bash: "Bash",
        edit: "Edit",
        write: "Write",
        codemode: "Codemode",
      } as Record<string, string>,
      skills: [],
      sections: { tools: "CUSTOM TOOLS" } as Record<string, string | undefined>,
      promptGuidelines: [] as string[],
    },
  };
  beforeStart(customEvent, { cwd: process.cwd(), mode: "json" });
  assert.equal(customEvent.systemPromptOptions.sections.tools, "CUSTOM TOOLS");
  assert.equal(customEvent.systemPromptOptions.toolSnippets.read, "Read");
  assert.equal(
    customEvent.systemPromptOptions.sections.codemode_tools,
    undefined,
  );

  // 3. Bound child session receives NEITHER soft-split NOR VCHECK guideline
  const childManager = {};
  boundChildSessionManagers().add(childManager);
  try {
    const childEvent = {
      prompt: "inspect code",
      systemPrompt: "",
      systemPromptOptions: {
        selectedTools: ["read", "bash", "edit", "write", "codemode"],
        toolSnippets: {
          read: "Read",
          bash: "Bash",
          edit: "Edit",
          write: "Write",
          codemode: "Codemode",
        } as Record<string, string>,
        skills: [],
        sections: {} as Record<string, string | undefined>,
        promptGuidelines: [] as string[],
      },
    };
    beforeStart(childEvent, {
      cwd: process.cwd(),
      mode: "json",
      sessionManager: childManager,
    });
    assert.equal(childEvent.systemPromptOptions.toolSnippets.read, "Read");
    assert.equal(
      childEvent.systemPromptOptions.sections.codemode_tools,
      undefined,
    );
    assert.equal(childEvent.systemPromptOptions.promptGuidelines.length, 0);
  } finally {
    releaseBoundChildSessionManager(childManager);
  }

  assert.equal(
    shouldSuggestIndependentAcceptanceChecks({
      selectedTools: ["read", "bash", "edit", "write"],
    }),
    false,
  );
  // Non-builtin `codemode` replacement must be rejected for acceptance guidance too
  assert.equal(
    shouldSuggestIndependentAcceptanceChecks({
      selectedTools: ["read", "bash", "edit", "write", "codemode"],
      allTools: [
        {
          name: "codemode",
          exposure: "model-only",
          sourceInfo: { path: "/custom/fake-codemode.ts" },
        },
      ],
    }),
    false,
  );
});
