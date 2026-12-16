import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { probeDeliverableInvariants } from "../../../extensions/model-info/deliverable-probe.ts";
import { createStaleVerificationTracker } from "../../../extensions/model-info/verification-guard.ts";
import { buildWorkspaceMap } from "../../../extensions/model-info/workspace-map.ts";
import {
  boundChildSessionManagers,
  releaseBoundChildSessionManager,
} from "../../../extensions/shared/child-identity.ts";
import { applyResponsePreferencesToPayload } from "../../../extensions/shared/response-preferences.ts";

const isolatedAgentDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "openpi-wave-ah-agent-"),
);
process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
const { DEFAULT_SETUP_CONFIG, saveSetupConfig } = await import(
  "../../../extensions/shared/setup-config.ts"
);
const { default: modelInfoExtension } = await import(
  "../../../extensions/model-info/index.ts"
);
after(() => fs.rmSync(isolatedAgentDir, { recursive: true, force: true }));

test("Wave AH-2: Turn-0 # Env: reports exact pure-FS Python version without truncated package whitelists and skips pure JS repos", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-ah-env-"));
  const fakeSys = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-ah-sys-"));
  try {
    // Fake system python3 -> python3.12 symlink
    const fakeBinDir = path.join(fakeSys, "bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const py312Bin = path.join(fakeBinDir, "python3.12");
    fs.writeFileSync(py312Bin, "#!/bin/sh\n");
    const py3Link = path.join(fakeBinDir, "python3");
    fs.symlinkSync("python3.12", py3Link);

    // 1. Python workspace exposes exact py=3.12 without misleading truncated py_pkgs lists
    const pyWs = path.join(dir, "py-ws");
    fs.mkdirSync(pyWs, { recursive: true });
    fs.writeFileSync(path.join(pyWs, "filter.py"), "def clean(x): return x\n");
    const pyMap = buildWorkspaceMap(pyWs, {
      includeEnvSummary: true,
      systemBinCandidates: [py3Link],
    });
    assert.ok(pyMap, "expected workspace map");
    assert.ok(pyMap.includes("py=3.12"), `expected py=3.12 in:\n${pyMap}`);
    assert.ok(
      !pyMap.includes("py_pkgs=") && !pyMap.includes("venv_pkgs="),
      `must not emit truncated package whitelists:\n${pyMap}`,
    );

    // 2. Local .venv with different minor version reports py=venv:3.11,sys:3.12
    const venvSite = path.join(
      pyWs,
      ".venv",
      "lib",
      "python3.11",
      "site-packages",
    );
    fs.mkdirSync(venvSite, { recursive: true });
    const dualMap = buildWorkspaceMap(pyWs, {
      includeEnvSummary: true,
      systemBinCandidates: [py3Link],
    });
    assert.ok(
      dualMap?.includes("py=venv:3.11,sys:3.12") &&
        !dualMap.includes("venv_pkgs="),
      `expected py=venv:3.11,sys:3.12 without truncated venv_pkgs:\n${dualMap}`,
    );

    // 2b. Symlinked descendant `.venv/lib` pointing outside workspace MUST be rejected (P1)
    const symWs = path.join(dir, "sym-ws");
    fs.mkdirSync(path.join(symWs, ".venv"), { recursive: true });
    fs.writeFileSync(path.join(symWs, "app.py"), "x = 1\n");
    const outsideLib = path.join(fakeSys, "outside-lib");
    fs.mkdirSync(path.join(outsideLib, "python3.11", "site-packages"), {
      recursive: true,
    });
    fs.symlinkSync(outsideLib, path.join(symWs, ".venv", "lib"));
    const symMap = buildWorkspaceMap(symWs, {
      includeEnvSummary: true,
      systemBinCandidates: [py3Link],
    });
    assert.ok(
      symMap && !symMap.includes("venv:3.11"),
      `symlinked .venv/lib escaped containment:\n${symMap}`,
    );

    // 2c. Oversized .venv/lib fails closed cleanly under MAX_LIB_SCAN_ENTRIES
    const hugeLibWs = path.join(dir, "huge-lib-ws");
    const hugeLibDir = path.join(hugeLibWs, ".venv", "lib");
    fs.mkdirSync(hugeLibDir, { recursive: true });
    fs.writeFileSync(path.join(hugeLibWs, "app.py"), "x = 1\n");
    for (let i = 0; i < 140; i++) {
      fs.writeFileSync(path.join(hugeLibDir, `noise_${i}`), "");
    }
    const hugeMap = buildWorkspaceMap(hugeLibWs, {
      includeEnvSummary: true,
      systemBinCandidates: [py3Link],
    });
    assert.ok(hugeMap && !hugeMap.includes("venv:"));

    // 3. Pure JS repo (package.json, no Python files/prompt hint) omits global Python fingerprint
    const jsWs = path.join(dir, "js-ws");
    fs.mkdirSync(jsWs, { recursive: true });
    fs.writeFileSync(
      path.join(jsWs, "package.json"),
      JSON.stringify({ scripts: { test: "vitest" } }),
    );
    fs.writeFileSync(path.join(jsWs, "index.ts"), "export const x = 1;\n");
    const jsMap = buildWorkspaceMap(jsWs, {
      includeEnvSummary: true,
      systemBinCandidates: [py3Link],
    });
    assert.ok(jsMap?.includes("scripts=test"));
    assert.ok(
      !jsMap?.includes("py=3.12") && !jsMap?.includes("py_pkgs="),
      `pure JS workspace must not emit global Python noise:\n${jsMap}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fakeSys, { recursive: true, force: true });
  }
});

test("Wave AH-2: model-info child before_provider_request propagates saved response preferences while leaving parent untouched", async () => {
  const model = {
    api: "openai-codex-responses",
    id: "gpt-6.3-astra",
    reasoning: true,
  };
  const basePayload = {
    model: "gpt-6.3-astra",
    reasoning: { effort: "medium", summary: "auto" },
    text: { verbosity: "low" },
  };

  assert.equal(
    applyResponsePreferencesToPayload(basePayload, model, {
      verbosity: "default",
      reasoningSummary: "default",
    }),
    undefined,
  );

  await saveSetupConfig({
    ...DEFAULT_SETUP_CONFIG,
    response: { verbosity: "medium", reasoningSummary: "none" },
  });

  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const fakePi = {
    on(name: string, fn: (...args: unknown[]) => unknown) {
      handlers.set(name, fn);
    },
    events: { on() {}, emit() {} },
    registerMessageRenderer() {},
    registerCommand() {},
    getActiveTools: () => ["codemode"],
    getSettings: () => ({ codemode: { mode: "only" } }),
    appendEntry() {},
    sendMessage() {},
  };
  modelInfoExtension(fakePi as never);
  const beforeReq = handlers.get("before_provider_request");
  assert.ok(beforeReq, "expected before_provider_request handler");

  // Unbound parent session must remain untouched in model-info (setup owns parent)
  const parentSessionManager = {};
  assert.equal(
    beforeReq(
      { payload: basePayload },
      { sessionManager: parentSessionManager, model },
    ),
    undefined,
  );

  // Bound child session applies persisted reasoningSummary: "none" and verbosity
  const childSessionManager = {};
  boundChildSessionManagers().add(childSessionManager);
  try {
    const rewritten = beforeReq(
      { payload: basePayload },
      { sessionManager: childSessionManager, model },
    ) as Record<string, unknown>;
    assert.deepEqual(rewritten.reasoning, { effort: "medium" });
    assert.deepEqual(rewritten.text, { verbosity: "medium" });

    // Virtual model resolves routed physical model via modelRegistry
    const virtualModel = {
      api: "pi-virtual",
      provider: "openai-codex",
      id: "gpt-6.3-astra:adaptive",
      reasoning: true,
    };
    const sameProviderRegistry = {
      find(provider: string, id: string) {
        if (provider === "openai-codex" && id === "gpt-6.3-astra") {
          return model;
        }
        return undefined;
      },
      getAll: () => [virtualModel, model],
    };
    const virtualRewritten = beforeReq(
      { payload: basePayload },
      {
        sessionManager: childSessionManager,
        model: virtualModel,
        modelRegistry: sameProviderRegistry,
      },
    ) as Record<string, unknown>;
    assert.deepEqual(virtualRewritten.reasoning, { effort: "medium" });
    assert.deepEqual(virtualRewritten.text, { verbosity: "medium" });

    // Cross-provider virtual model resolves unique physical match, fails closed on ambiguity or non-Responses API
    const crossVirtual = {
      api: "pi-virtual",
      provider: "custom-router",
      id: "auto",
      reasoning: true,
    };
    assert.deepEqual(
      applyResponsePreferencesToPayload(
        basePayload,
        crossVirtual,
        { verbosity: "default", reasoningSummary: "none" },
        {
          find: () => undefined,
          getAll: () => [crossVirtual, model],
        },
      ),
      { ...basePayload, reasoning: { effort: "medium" } },
    );
    assert.equal(
      applyResponsePreferencesToPayload(
        basePayload,
        crossVirtual,
        { verbosity: "default", reasoningSummary: "none" },
        {
          find: () => undefined,
          getAll: () => [
            crossVirtual,
            model,
            { api: "openai-completions", id: "gpt-6.3-astra", reasoning: true },
          ],
        },
      ),
      undefined,
    );
    assert.equal(
      applyResponsePreferencesToPayload(basePayload, virtualModel, {
        verbosity: "default",
        reasoningSummary: "none",
      }),
      undefined,
    );
  } finally {
    releaseBoundChildSessionManager(childSessionManager);
  }
});

test("Wave AH-2: model-info omits bundled subagents skill when agent tool is excluded", () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const fakePi = {
    on(name: string, fn: (...args: unknown[]) => unknown) {
      handlers.set(name, fn);
    },
    events: {
      on() {},
      emit() {},
    },
    registerMessageRenderer() {},
    registerCommand() {},
    getActiveTools: () => ["codemode"],
    getSettings: () => ({ codemode: { mode: "only" } }),
    appendEntry() {},
    sendMessage() {},
  };
  modelInfoExtension(fakePi as never);
  const beforeStart = handlers.get("before_agent_start");
  assert.ok(beforeStart, "expected before_agent_start handler");

  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../..",
  );
  const skills = [
    {
      name: "subagents",
      description: "Subagents",
      filePath: path.join(repoRoot, "skills", "subagents", "SKILL.md"),
    },
    {
      name: "semantic-navigation",
      description: "Semantic",
      filePath: path.join(
        repoRoot,
        "skills",
        "semantic-navigation",
        "SKILL.md",
      ),
    },
  ];
  const event = {
    prompt: "fix bug",
    systemPrompt: "",
    systemPromptOptions: {
      selectedTools: ["codemode"],
      skills: [...skills],
      sections: {} as Record<string, string | undefined>,
    },
  };
  beforeStart(event, { cwd: repoRoot, mode: "json" });
  const renderedSkills = event.systemPromptOptions.sections.skills ?? "";
  assert.ok(
    renderedSkills.includes("semantic-navigation") &&
      !renderedSkills.includes("subagents"),
    `expected semantic-navigation without subagents in compacted skills section:\n${renderedSkills}`,
  );
});

test("Wave AH-1: deliverable-probe catches Python 3.12 private/removed stdlib imports without starving structured data deliverables", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-ah-probe-"));
  try {
    fs.writeFileSync(
      path.join(dir, "filter.py"),
      "from html.parser import HTMLParser, locatetagend\nclass P(HTMLParser): pass\n",
    );
    fs.writeFileSync(
      path.join(dir, "legacy.py"),
      "import distutils.util\nprint('hi')\n",
    );
    fs.writeFileSync(
      path.join(dir, "clean.py"),
      [
        '"""',
        "import imp",
        "import distutils",
        "from html.parser import locatetagend",
        '"""',
        'NOTE = "html.parser.locatetagend"',
        "# do not use html.parser.locatetagend",
        "from bs4 import BeautifulSoup",
      ].join("\n"),
    );
    // Performance / ReDoS guard: 40 KiB single line of repeated html.parser.HTMLParser
    const bigLine = `x = [${"html.parser.HTMLParser,".repeat(1800)}]\n`;
    fs.writeFileSync(path.join(dir, "big_line.py"), bigLine);
    fs.writeFileSync(path.join(dir, "broken.json"), '{"bad": ');

    const t0 = performance.now();
    const findings = probeDeliverableInvariants(
      dir,
      new Map([
        ["clean.py", { created: false }],
        ["big_line.py", { created: false }],
        ["filter.py", { created: false }],
        ["legacy.py", { created: false }],
        ["broken.json", { created: false }],
      ]),
      { pythonVersion: { major: 3, minor: 12 }, budgetMs: 200 },
    );
    const elapsedMs = performance.now() - t0;
    assert.ok(
      elapsedMs < 200,
      `Python probe took ${elapsedMs.toFixed(1)}ms on 40KB line (must stay linear)`,
    );

    assert.equal(findings.length, 3, `unexpected findings: ${findings}`);
    // Structured JSON deliverable MUST be prioritized ahead of .py files!
    assert.ok(
      findings[0]!.includes("broken.json has invalid JSON syntax"),
      `structured data must sort first, got: ${findings[0]}`,
    );
    assert.ok(
      findings.some(
        (f) => f.includes("filter.py") && f.includes("locatetagend"),
      ),
      `expected locatetagend catch, got: ${findings}`,
    );
    assert.ok(
      findings.some((f) => f.includes("legacy.py") && f.includes("distutils")),
      `expected distutils catch on py3.12, got: ${findings}`,
    );
    assert.ok(
      !findings.some((f) => f.includes("clean.py")),
      `clean.py docstrings/strings/comments must not false-positive: ${findings}`,
    );

    // On Python 3.11 (including via workspace .venv), distutils is still valid -> silent!
    const py311Findings = probeDeliverableInvariants(
      dir,
      new Map([["legacy.py", { created: false }]]),
      { pythonVersion: { major: 3, minor: 11 } },
    );
    assert.deepEqual(py311Findings, []);

    // Tracking-limit starvation guard: 35 distinct .py edits must NEVER reject or evict broken.json!
    const tracker = createStaleVerificationTracker();
    tracker.observeSessionDeliverable("broken.json", {
      created: false,
      cwd: dir,
    });
    for (let i = 0; i < 35; i++) {
      const pyRel = `mod_${i}.py`;
      fs.writeFileSync(path.join(dir, pyRel), `x = ${i}\n`);
      tracker.observeToolCall({
        toolCallId: `py-${i}`,
        toolName: "edit",
        input: { path: pyRel },
      });
      tracker.observeToolResult({
        toolCallId: `py-${i}`,
        toolName: "edit",
        isError: false,
      });
    }
    const notice = tracker.checkBeforeSettle({
      cwd: dir,
      isProjectTrusted: true,
    });
    assert.ok(
      notice?.includes("broken.json has invalid JSON syntax"),
      `35 .py edits must never evict or starve structured broken.json, got: ${notice}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
