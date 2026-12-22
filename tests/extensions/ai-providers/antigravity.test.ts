/**
 * Behavioral tests for the Antigravity provider: request envelope shape,
 * SSE-to-event mapping, endpoint failover, and credential codec. fetch is
 * mocked; no network access.
 */

import assert from "node:assert/strict";
import * as http from "node:http";
import { after, before, test } from "node:test";
import type {
  Api,
  AssistantMessageEventStream,
  Context,
  Model,
} from "@earendil-works/pi-ai/compat";
import {
  type AntigravityCredentials,
  decodeApiKey,
  encodeApiKey,
} from "../../../extensions/ai-providers/antigravity/credentials.ts";
import { fetchAntigravityModels } from "../../../extensions/ai-providers/antigravity/discovery.ts";
import {
  convertMessages,
  isThinkingPart,
  mapStopReasonString,
  retainThoughtSignature,
} from "../../../extensions/ai-providers/antigravity/google-conversion.ts";
import { ANTIGRAVITY_MODELS } from "../../../extensions/ai-providers/antigravity/models.ts";
import {
  loginAntigravity,
  refreshAntigravityToken,
} from "../../../extensions/ai-providers/antigravity/oauth.ts";
import {
  buildRequestBody,
  sanitizeSchemaForCca,
  streamAntigravity,
} from "../../../extensions/ai-providers/antigravity/provider.ts";
import { collapseAntigravityModels } from "../../../extensions/ai-providers/antigravity/routing.ts";
import { resolveTranscript } from "../../../extensions/ai-providers/transcript.ts";

const GEMINI_MODEL: Model<Api> = {
  id: "gemini-3.1-pro",
  name: "Gemini 3.1 Pro (Antigravity)",
  api: "antigravity-cloudcode",
  provider: "google-antigravity",
  baseUrl: "https://daily-cloudcode-pa.googleapis.com",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 64_000,
};

const CLAUDE_MODEL: Model<Api> = {
  ...GEMINI_MODEL,
  id: "claude-sonnet-4-6",
  name: "Claude Sonnet 4.6 (Antigravity)",
};

const SIMPLE_CONTEXT: Context = {
  systemPrompt: "You are helpful.",
  messages: [{ role: "user", content: "hello", timestamp: 0 }],
};

const API_KEY = encodeApiKey({
  refresh: "r",
  access: "tok",
  expires: 0,
  projectId: "proj-1",
});

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function sseResponse(events: unknown[]): Response {
  const payload = events
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("");
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

async function collectEvents(stream: AssistantMessageEventStream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

function getStatus(url: URL): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const request = http.get(url, (response) => {
    response.resume();
    response.once("end", () => resolve(response.statusCode ?? 0));
  });
  request.once("error", reject);
  return promise;
}

// --- credentials -----------------------------------------------------------

test("credentials codec round-trips and tolerates bare tokens", () => {
  const encoded = encodeApiKey({
    refresh: "r",
    access: "a",
    expires: 1,
    projectId: "p",
  });
  assert.deepEqual(decodeApiKey(encoded), { token: "a", projectId: "p" });
  assert.deepEqual(decodeApiKey("bare-token"), { token: "bare-token" });
  assert.deepEqual(decodeApiKey("{not json"), { token: "{not json" });
});

test("local Google conversion preserves only valid same-model signatures", () => {
  const contents = convertMessages(GEMINI_MODEL, {
    messages: [
      {
        role: "assistant",
        api: GEMINI_MODEL.api,
        provider: GEMINI_MODEL.provider,
        model: GEMINI_MODEL.id,
        content: [
          { type: "text", text: "", textSignature: "YWJjZA==" },
          {
            type: "thinking",
            thinking: "reasoning",
            thinkingSignature: "not-base64",
          },
        ],
        usage: ZERO_USAGE,
        stopReason: "stop",
        timestamp: 0,
      },
    ],
  });

  assert.deepEqual(contents, [
    {
      role: "model",
      parts: [
        { text: "", thoughtSignature: "YWJjZA==" },
        { thought: true, text: "reasoning" },
      ],
    },
  ]);

  const crossModel = convertMessages(GEMINI_MODEL, {
    messages: [
      {
        role: "assistant",
        api: GEMINI_MODEL.api,
        provider: GEMINI_MODEL.provider,
        model: "another-model",
        content: [
          {
            type: "thinking",
            thinking: "reasoning",
            thinkingSignature: "YWJjZA==",
          },
          {
            type: "toolCall",
            id: "call|with spaces",
            name: "read_file",
            arguments: {},
            thoughtSignature: "YWJjZA==",
          },
        ],
        usage: ZERO_USAGE,
        stopReason: "toolUse",
        timestamp: 0,
      },
      {
        role: "toolResult",
        toolCallId: "call|with spaces",
        toolName: "read_file",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: 0,
      },
    ],
  });
  assert.deepEqual(crossModel, [
    {
      role: "model",
      parts: [
        { text: "reasoning" },
        {
          functionCall: {
            id: "call_with_spaces",
            name: "read_file",
            args: {},
          },
        },
      ],
    },
    {
      role: "user",
      parts: [
        {
          functionResponse: {
            id: "call_with_spaces",
            name: "read_file",
            response: { output: "ok" },
          },
        },
      ],
    },
  ]);
});

test("local Google conversion repairs orphaned calls and routes tool images", () => {
  const orphaned = convertMessages(GEMINI_MODEL, {
    messages: [
      {
        role: "assistant",
        api: GEMINI_MODEL.api,
        provider: GEMINI_MODEL.provider,
        model: GEMINI_MODEL.id,
        content: [
          { type: "toolCall", id: "call-1", name: "capture", arguments: {} },
        ],
        usage: ZERO_USAGE,
        stopReason: "toolUse",
        timestamp: 0,
      },
      { role: "user", content: "continue", timestamp: 1 },
    ],
  });
  assert.deepEqual(orphaned[1], {
    role: "user",
    parts: [
      {
        functionResponse: {
          id: "call-1",
          name: "capture",
          response: { error: "No result provided" },
        },
      },
    ],
  });

  const imageResult = {
    role: "toolResult" as const,
    toolCallId: "call-2",
    toolName: "capture",
    content: [{ type: "image" as const, mimeType: "image/png", data: "AA==" }],
    isError: false,
    timestamp: 0,
  };
  const gemini3 = convertMessages(GEMINI_MODEL, { messages: [imageResult] });
  assert.deepEqual(gemini3[0]?.parts[0]?.functionResponse?.parts, [
    { inlineData: { mimeType: "image/png", data: "AA==" } },
  ]);

  const gemini2 = convertMessages(
    { ...GEMINI_MODEL, id: "gemini-2.5-pro" },
    { messages: [imageResult] },
  );
  assert.equal(gemini2.length, 2);
  assert.equal(gemini2[0]?.parts[0]?.functionResponse?.parts, undefined);
  assert.deepEqual(gemini2[1], {
    role: "user",
    parts: [
      { text: "Tool result image:" },
      { inlineData: { mimeType: "image/png", data: "AA==" } },
    ],
  });
});

test("local Google stream helpers preserve protocol semantics", () => {
  assert.equal(
    isThinkingPart({ thought: true, thoughtSignature: "sig" }),
    true,
  );
  assert.equal(isThinkingPart({ thoughtSignature: "sig" }), false);
  assert.equal(retainThoughtSignature("old", undefined), "old");
  assert.equal(retainThoughtSignature("old", "new"), "new");
  assert.equal(mapStopReasonString("STOP"), "stop");
  assert.equal(mapStopReasonString("MAX_TOKENS"), "length");
  assert.equal(mapStopReasonString("SAFETY"), "error");
});

test("OAuth callback ignores a wrong state without consuming the real waiter", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("oauth2.googleapis.com/token")) {
      return Response.json({
        access_token: "access",
        refresh_token: "refresh",
        expires_in: 3_600,
      });
    }
    if (url.includes("v1internal:loadCodeAssist")) {
      return Response.json({
        currentTier: { id: "free-tier" },
        cloudaicompanionProject: "project",
      });
    }
    if (url.includes("googleapis.com/oauth2/v1/userinfo")) {
      return Response.json({ email: "user@example.test" });
    }
    throw new Error(`Unexpected OAuth fetch: ${url}`);
  }) as typeof fetch;

  const authReady = Promise.withResolvers<string>();
  const manualReady = Promise.withResolvers<AbortSignal>();
  const login = loginAntigravity({
    onAuth(info) {
      authReady.resolve(info.url);
    },
    onDeviceCode() {},
    async onPrompt() {
      return "";
    },
    async onSelect() {
      return undefined;
    },
    onManualCodeInput(signal) {
      assert.ok(signal);
      manualReady.resolve(signal);
      return new Promise<string>((_resolve, reject) => {
        const onAbort = () => reject(new Error("manual prompt cancelled"));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
    },
  });
  const authUrl = new URL(await authReady.promise);
  const manualSignal = await manualReady.promise;
  const state = authUrl.searchParams.get("state");
  const redirect = authUrl.searchParams.get("redirect_uri");
  assert.ok(state && redirect);
  assert.equal(manualSignal.aborted, false);

  const wrong = new URL(redirect);
  wrong.searchParams.set("code", "wrong-code");
  wrong.searchParams.set("state", "wrong-state");
  assert.equal(await getStatus(wrong), 400);
  assert.equal(manualSignal.aborted, false);

  const valid = new URL(redirect);
  valid.searchParams.set("code", "valid-code");
  valid.searchParams.set("state", state);
  assert.equal(await getStatus(valid), 200);
  const credentials = await login;
  assert.equal(manualSignal.aborted, true);
  assert.equal(credentials.access, "access");
  assert.equal(credentials.refresh, "refresh");
  assert.equal(credentials.projectId, "project");
});

test("manual OAuth denial with matching state preserves the authorization error", async () => {
  let requests = 0;
  globalThis.fetch = (async () => {
    requests++;
    throw new Error("No token exchange expected for denied authorization");
  }) as typeof fetch;
  const controller = new AbortController();
  let callback: URL | undefined;
  let prompts = 0;
  try {
    await assert.rejects(
      loginAntigravity({
        signal: controller.signal,
        onAuth({ url }) {
          const auth = new URL(url);
          callback = new URL(auth.searchParams.get("redirect_uri")!);
          callback.searchParams.set("state", auth.searchParams.get("state")!);
          callback.searchParams.set("error", "access_denied");
        },
        onDeviceCode() {},
        onPrompt: async () => "",
        onSelect: async () => undefined,
        onManualCodeInput: async () => {
          prompts++;
          // Bound the pre-fix loop without a timer-dependent failure.
          if (prompts > 1) controller.abort("unexpected repeat prompt");
          assert.ok(callback);
          return callback.href;
        },
      }),
      /Authorization failed: access_denied/,
    );
    assert.equal(prompts, 1);
    assert.equal(requests, 0);
  } finally {
    controller.abort();
  }
});

for (const scenario of [
  "raw code",
  "matching callback",
  "callback without state",
  "denial with wrong state",
  "denial without state",
] as const) {
  test(`manual OAuth accepts valid authorization after ${scenario}`, async () => {
    let exchangedCode: string | null | undefined;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        assert.ok(init?.body instanceof URLSearchParams);
        exchangedCode = init.body.get("code");
        return Response.json({
          access_token: "access",
          refresh_token: "refresh",
          expires_in: 3_600,
        });
      }
      if (url.includes("v1internal:loadCodeAssist")) {
        return Response.json({
          currentTier: { id: "free-tier" },
          paidTier: null,
          cloudaicompanionProject: "project",
        });
      }
      if (url.includes("googleapis.com/oauth2/v1/userinfo")) {
        return Response.json({ email: "user@example.test" });
      }
      throw new Error(`Unexpected OAuth fetch: ${url}`);
    }) as typeof fetch;
    let callback: URL | undefined;
    let prompts = 0;
    const controller = new AbortController();
    try {
      const credentials = await loginAntigravity({
        signal: controller.signal,
        onAuth({ url }) {
          const auth = new URL(url);
          callback = new URL(auth.searchParams.get("redirect_uri")!);
          if (scenario === "matching callback") {
            callback.searchParams.set("state", auth.searchParams.get("state")!);
          } else if (scenario === "denial with wrong state") {
            callback.searchParams.set("state", "unrelated-login");
          }
          callback.searchParams.set(
            scenario.startsWith("denial") ? "error" : "code",
            scenario.startsWith("denial") ? "access_denied" : "valid-code",
          );
        },
        onDeviceCode() {},
        onPrompt: async () => "",
        onSelect: async () => undefined,
        onManualCodeInput: async () => {
          prompts++;
          if (prompts > 2) controller.abort("unexpected repeat prompt");
          assert.ok(callback);
          return scenario === "raw code" || prompts > 1
            ? "valid-code"
            : callback.href;
        },
      });
      assert.equal(prompts, scenario.startsWith("denial") ? 2 : 1);
      assert.equal(exchangedCode, "valid-code");
      assert.equal(credentials.access, "access");
      assert.equal(credentials.projectId, "project");
    } finally {
      controller.abort();
    }
  });
}

test("OAuth refresh preserves provider metadata and the old refresh token", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (_input, init) => {
      assert.equal(init?.method, "POST");
      const body = init?.body;
      assert.ok(body instanceof URLSearchParams);
      assert.equal(body.get("refresh_token"), "old-refresh");
      return new Response(
        JSON.stringify({ access_token: "new-access", expires_in: 3_600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const refreshed = await refreshAntigravityToken(
      {
        access: "old-access",
        refresh: "old-refresh",
        expires: 0,
        projectId: "project-1",
        email: "user@example.com",
      } satisfies AntigravityCredentials,
      new AbortController().signal,
    );
    assert.equal(refreshed.access, "new-access");
    assert.equal(refreshed.refresh, "old-refresh");
    assert.equal((refreshed as { projectId?: string }).projectId, "project-1");
    assert.equal((refreshed as { email?: string }).email, "user@example.com");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- schema sanitization ---------------------------------------------------

test("sanitizeSchemaForCca strips CCA-rejected keywords recursively", () => {
  const schema = {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1, pattern: "^/" },
      lines: { type: "array", items: { type: "string", format: "uri" } },
    },
    $schema: "http://json-schema.org/draft-07/schema#",
    additionalProperties: false,
  };
  assert.deepEqual(sanitizeSchemaForCca(schema), {
    type: "object",
    properties: {
      path: { type: "string", description: '{minLength: 1, pattern: "^/"}' },
      lines: {
        type: "array",
        items: { type: "string", description: '{format: "uri"}' },
      },
    },
  });
});

test("sanitizeSchemaForCca preserves property names that match schema keywords", () => {
  assert.deepEqual(
    sanitizeSchemaForCca({
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Search pattern",
          pattern: "^[a-z]+$",
        },
        format: { type: "string" },
      },
      required: ["pattern"],
    }),
    {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: 'Search pattern\n\n{pattern: "^[a-z]+$"}',
        },
        format: { type: "string" },
      },
      required: ["pattern"],
    },
  );
});

test("sanitizeSchemaForCca collapses only unconstrained same-type literal anyOf", () => {
  // TypeBox serializes Type.Union([Type.Literal(...)]) this way; CCA 400s the
  // whole request on "const" while accepting enum in the same payload. The
  // plain alternatives collapse so the model sees one enum instead of
  // anyOf-of-singleton-enums, without changing the allowed value set.
  assert.deepEqual(
    sanitizeSchemaForCca({
      type: "object",
      properties: {
        evidence: {
          description: 'Evidence to read: "transcript", "final", "structured".',
          anyOf: [
            { type: "string", const: "transcript" },
            { type: "string", const: "final" },
            { type: "string", const: "structured" },
          ],
        },
      },
    }),
    {
      type: "object",
      properties: {
        evidence: {
          description: 'Evidence to read: "transcript", "final", "structured".',
          type: "string",
          enum: ["transcript", "final", "structured"],
        },
      },
    },
  );
  // Literals without an explicit type still collapse, inferring "string".
  assert.deepEqual(
    sanitizeSchemaForCca({
      anyOf: [{ const: "a" }, { const: "b" }],
    }),
    { type: "string", enum: ["a", "b"] },
  );
  // Conjunction and exclusive choice must not become a union of values.
  for (const combiner of ["allOf", "oneOf"]) {
    assert.deepEqual(
      sanitizeSchemaForCca({
        [combiner]: [
          { type: "string", const: "a" },
          { type: "string", const: "b" },
        ],
      }),
      {
        [combiner]: [
          { type: "string", enum: ["a"] },
          { type: "string", enum: ["b"] },
        ],
      },
    );
  }
  assert.deepEqual(
    sanitizeSchemaForCca({ oneOf: [{ const: "a" }, { const: "a" }] }),
    {
      oneOf: [
        { type: "string", enum: ["a"] },
        { type: "string", enum: ["a"] },
      ],
    },
  );
  assert.deepEqual(
    sanitizeSchemaForCca({
      anyOf: [{ type: "string", const: "a" }, { const: 1 }],
    }),
    {
      anyOf: [
        { type: "string", enum: ["a"] },
        { type: "number", enum: [1] },
      ],
    },
  );
  assert.deepEqual(
    sanitizeSchemaForCca({
      anyOf: [{ const: "a", description: "First choice" }, { const: "b" }],
      enum: ["a"],
    }),
    {
      anyOf: [
        { type: "string", enum: ["a"], description: "First choice" },
        { type: "string", enum: ["b"] },
      ],
      enum: ["a"],
    },
  );
  assert.deepEqual(
    sanitizeSchemaForCca({
      anyOf: [{ const: "a", enum: ["a"] }, { const: "b" }],
    }),
    {
      anyOf: [
        { type: "string", enum: ["a"] },
        { type: "string", enum: ["b"] },
      ],
    },
  );
});

test("sanitizeSchemaForCca keeps mixed-type combinators as anyOf", () => {
  // Not every variant carries `const` — the union must stay a union.
  assert.deepEqual(
    sanitizeSchemaForCca({
      type: "object",
      properties: {
        exclude: {
          anyOf: [
            { type: "string" },
            { type: "array", items: { type: "string" } },
          ],
        },
      },
    }),
    {
      type: "object",
      properties: {
        exclude: {
          anyOf: [
            { type: "string" },
            { type: "array", items: { type: "string" } },
          ],
        },
      },
    },
  );
});

test("sanitizeSchemaForCca intersects const with a sibling enum", () => {
  assert.deepEqual(
    sanitizeSchemaForCca({ type: "string", const: "chromium" }),
    {
      type: "string",
      enum: ["chromium"],
    },
  );
  // A bare const infers its type when the node has none.
  assert.deepEqual(sanitizeSchemaForCca({ const: "chromium" }), {
    type: "string",
    enum: ["chromium"],
  });
  assert.deepEqual(
    sanitizeSchemaForCca({
      type: "string",
      const: "chrome",
      enum: ["chrome", "edge"],
    }),
    { type: "string", enum: ["chrome"] },
  );
  assert.throws(
    () => sanitizeSchemaForCca({ const: "chrome", enum: ["edge"] }),
    /conflicting const and enum/,
  );
  const literal = { const: "keep", pattern: "literal data" };
  assert.deepEqual(sanitizeSchemaForCca({ enum: [literal] }), {
    enum: [literal],
  });
  assert.deepEqual(
    sanitizeSchemaForCca({ const: literal, enum: [{ ...literal }] }),
    { enum: [literal] },
  );
});

test("sanitizeSchemaForCca preserves a property named const", () => {
  assert.deepEqual(
    sanitizeSchemaForCca({
      type: "object",
      properties: {
        const: { type: "string", description: "Value to pin" },
      },
    }),
    {
      type: "object",
      properties: {
        const: { type: "string", description: "Value to pin" },
      },
    },
  );
});

test("sanitizeSchemaForCca strips omp-synced keywords (contains, additionalItems, $id)", () => {
  assert.deepEqual(
    sanitizeSchemaForCca({
      type: "array",
      items: { type: "string" },
      contains: { type: "string" },
      minContains: 1,
      additionalItems: { type: "string" },
      contentEncoding: "base64",
      $id: "https://example.com/schema",
    }),
    { type: "array", items: { type: "string" } },
  );
});

test("sanitizeSchemaForCca drops unknown keywords as a fail-soft final gate", () => {
  // Keep existing metadata and schema structure while omitting keywords
  // outside this projection. This gate is not a complete CCA validator.
  assert.deepEqual(
    sanitizeSchemaForCca({
      type: "object",
      title: "Files to write",
      if: { type: "object" },
      // biome-ignore lint/suspicious/noThenProperty: JSON Schema keyword under test
      then: { type: "object" },
      properties: {
        path: { type: "string", title: "Path", nullable: true },
      },
      required: ["path"],
    }),
    {
      type: "object",
      title: "Files to write",
      properties: {
        path: { type: "string", title: "Path" },
      },
      required: ["path"],
    },
  );
});

test("sanitizeSchemaForCca keeps every non-null type in type arrays", () => {
  assert.deepEqual(sanitizeSchemaForCca({ type: ["string", "null"] }), {
    type: "string",
  });
  assert.deepEqual(
    sanitizeSchemaForCca({
      type: ["string", "number"],
      description: "Either type",
      anyOf: [{ enum: ["a"] }, { enum: [1] }],
    }),
    {
      anyOf: [
        {
          type: "string",
          description: "Either type",
          anyOf: [{ enum: ["a"] }, { enum: [1] }],
        },
        {
          type: "number",
          description: "Either type",
          anyOf: [{ enum: ["a"] }, { enum: [1] }],
        },
      ],
    },
  );
  assert.deepEqual(sanitizeSchemaForCca({ type: ["null"] }), {});
  assert.deepEqual(
    sanitizeSchemaForCca({
      type: ["string", "array", "object"],
      items: { type: "string" },
      properties: { value: { type: "string" } },
      required: ["value"],
    }),
    {
      anyOf: [
        { type: "string" },
        { type: "array", items: { type: "string" } },
        {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
        },
      ],
    },
  );
});

test("sanitizeSchemaForCca preserves a property named anyOf", () => {
  assert.deepEqual(
    sanitizeSchemaForCca({
      type: "object",
      properties: {
        anyOf: { type: "string", description: "Coin flip" },
      },
    }),
    {
      type: "object",
      properties: {
        anyOf: { type: "string", description: "Coin flip" },
      },
    },
  );
});

test("buildRequestBody strips CCA-rejected keywords and spills constraints into description", () => {
  const contextWithTools = {
    ...SIMPLE_CONTEXT,
    tools: [
      {
        name: "write_files",
        description: "d",
        parameters: {
          type: "object",
          properties: {
            files: {
              type: "array",
              description: "paths",
              items: { type: "string", deprecated: true },
              uniqueItems: true,
            },
            mode: { type: "string", readOnly: false },
            pattern: { type: "string", description: "Search pattern" },
            $id: { type: "string", description: "User-defined property" },
            // TypeBox Type.Union([Type.Literal(...)]) shape: must reach the
            // wire as a flat enum, never as anyOf branches carrying const.
            evidence: {
              description: 'Evidence to read: "transcript", "final".',
              anyOf: [
                { type: "string", const: "transcript" },
                { type: "string", const: "final" },
              ],
            },
          },
        },
      },
    ],
  };
  const body = buildRequestBody(
    CLAUDE_MODEL,
    contextWithTools as never,
    undefined,
    "p",
  ) as {
    request: {
      tools: {
        functionDeclarations: { parameters: Record<string, unknown> }[];
      }[];
    };
  };
  const parameters = body.request.tools[0]!.functionDeclarations[0]!
    .parameters as {
    properties: Record<string, Record<string, unknown>>;
  };
  assert.deepEqual(parameters.properties.files, {
    type: "array",
    description: "paths\n\n{uniqueItems: true}",
    items: { type: "string" },
  });
  assert.deepEqual(parameters.properties.mode, { type: "string" });
  assert.deepEqual(parameters.properties.pattern, {
    type: "string",
    description: "Search pattern",
  });
  assert.deepEqual(parameters.properties.$id, {
    type: "string",
    description: "User-defined property",
  });
  assert.deepEqual(parameters.properties.evidence, {
    type: "string",
    description: 'Evidence to read: "transcript", "final".',
    enum: ["transcript", "final"],
  });
});

// --- request envelope ------------------------------------------------------

test("buildRequestBody preserves raw literal data and special property names on both routes", () => {
  const literal = { type: "data", const: "keep", pattern: "data", $id: "data" };
  const context = {
    ...SIMPLE_CONTEXT,
    tools: [
      {
        name: "choose",
        description: "d",
        parameters: {
          type: "object",
          properties: {
            ["__proto__"]: { type: "string" },
            choice: { enum: [literal] },
          },
          required: ["__proto__", "choice"],
        },
      },
    ],
  };
  const original = structuredClone(context);
  for (const model of [CLAUDE_MODEL, GEMINI_MODEL]) {
    const body = buildRequestBody(model, context as never, undefined, "p") as {
      request: {
        tools: {
          functionDeclarations: {
            parameters: unknown;
            parametersJsonSchema?: unknown;
          }[];
        }[];
      };
    };
    const declaration = body.request.tools[0]!.functionDeclarations[0]!;
    assert.deepEqual(declaration.parameters, original.tools[0]!.parameters);
    assert.equal(Object.hasOwn(declaration, "parametersJsonSchema"), false);
  }
  assert.deepEqual(context, original);
});

test("buildRequestBody produces the Antigravity envelope", () => {
  const body = buildRequestBody(
    CLAUDE_MODEL,
    SIMPLE_CONTEXT,
    { reasoning: "medium" },
    "proj-1",
  ) as {
    project: string;
    model: string;
    userAgent: string;
    requestType: string;
    request: {
      contents: unknown[];
      systemInstruction: { role: string; parts: { text: string }[] };
      toolConfig: { functionCallingConfig: { mode: string } };
      generationConfig: {
        maxOutputTokens: number;
        thinkingConfig: Record<string, unknown>;
      };
      labels: Record<string, string>;
      sessionId: string;
    };
  };
  assert.equal(body.project, "proj-1");
  assert.equal(body.model, "claude-sonnet-4-6");
  assert.equal(body.userAgent, "antigravity");
  assert.equal(body.requestType, "agent");
  assert.equal(body.request.systemInstruction.role, "user");
  assert.equal(
    body.request.systemInstruction.parts[0].text,
    "You are helpful.",
  );
  assert.ok(Array.isArray(body.request.contents));
  assert.ok(body.request.contents.length > 0);
  // Claude routes force VALIDATED even with no tools.
  assert.equal(body.request.toolConfig.functionCallingConfig.mode, "VALIDATED");
  // Claude reasoning models take a token budget, not a thinking level.
  assert.equal(
    body.request.generationConfig.thinkingConfig.includeThoughts,
    true,
  );
  assert.equal(
    typeof body.request.generationConfig.thinkingConfig.thinkingBudget,
    "number",
  );
  assert.equal(body.request.labels.used_claude, "true");
  assert.ok(body.request.sessionId.length > 0);
});

test("buildRequestBody routes Gemini 3.1 high away from the broken deployment", () => {
  const body = buildRequestBody(
    GEMINI_MODEL,
    SIMPLE_CONTEXT,
    { reasoning: "high" },
    "p",
  ) as {
    model: string;
    request: { generationConfig: { thinkingConfig: Record<string, unknown> } };
  };
  assert.equal(body.model, "gemini-pro-agent");
  assert.equal(
    body.request.generationConfig.thinkingConfig.thinkingBudget,
    10_001,
  );
});

test("buildRequestBody keeps mandatory Gemini 3.7 thinking enabled", () => {
  const body = buildRequestBody(
    { ...GEMINI_MODEL, id: "gemini-3.7-flash" },
    SIMPLE_CONTEXT,
    undefined,
    "p",
  ) as {
    model: string;
    request: { generationConfig: { thinkingConfig: Record<string, unknown> } };
  };
  assert.equal(body.model, "gemini-3.7-flash-low");
  assert.equal(
    body.request.generationConfig.thinkingConfig.thinkingLevel,
    "LOW",
  );
});

test("buildRequestBody explicitly suppresses optional Claude thinking when off", () => {
  const body = buildRequestBody(
    CLAUDE_MODEL,
    SIMPLE_CONTEXT,
    undefined,
    "p",
  ) as {
    request: { generationConfig: { thinkingConfig: Record<string, unknown> } };
  };
  assert.deepEqual(body.request.generationConfig.thinkingConfig, {
    includeThoughts: false,
    thinkingBudget: 0,
  });
});

test("buildRequestBody honors disabled and forced tool choices", () => {
  const contextWithTools = {
    ...SIMPLE_CONTEXT,
    tools: [
      {
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: {} },
      },
    ],
  } as Context;
  const disabled = buildRequestBody(
    GEMINI_MODEL,
    contextWithTools,
    { toolChoice: "none" } as never,
    "p",
  ) as { request: Record<string, unknown> };
  assert.equal(disabled.request.tools, undefined);
  assert.equal(disabled.request.toolConfig, undefined);

  const forced = buildRequestBody(
    GEMINI_MODEL,
    contextWithTools,
    {
      toolChoice: { mode: "ANY", allowedFunctionNames: ["read_file"] },
    } as never,
    "p",
  ) as {
    request: {
      contents: { parts?: { text?: string }[] }[];
      toolConfig: {
        functionCallingConfig: {
          mode: string;
          allowedFunctionNames: string[];
        };
      };
    };
  };
  assert.deepEqual(forced.request.toolConfig.functionCallingConfig, {
    mode: "ANY",
    allowedFunctionNames: ["read_file"],
  });
  assert.match(
    forced.request.contents.at(-1)?.parts?.[0]?.text ?? "",
    /TOOL-ONLY TURN/,
  );
});

// --- transcript input shape (Pi 0.86+) -------------------------------------

const TRANSCRIPT_TOOLS = [
  {
    name: "read",
    description: "Read file contents",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "bash",
    description: "Execute bash commands",
    parameters: { type: "object", properties: {} },
  },
];

/**
 * Pi 0.86+ hands a custom provider a TranscriptContext: `systemPrompt` and `tools`
 * are folded into a leading system message, and later system messages carry
 * prompt/tool deltas. `content` is empty in that leading message.
 */
function transcriptContext(extraSystem: Record<string, unknown>[] = []) {
  return {
    messages: [
      {
        role: "system",
        content: "",
        sections: {
          preamble: "You are an expert coding assistant.",
          rules: "- be concise",
        },
        toolsAdded: TRANSCRIPT_TOOLS,
        timestamp: 0,
      },
      ...extraSystem,
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
        timestamp: 1,
      },
    ],
  } as unknown as Context;
}

test("resolveTranscript replays the system prompt and tools from a Pi 0.86+ transcript", () => {
  const resolved = resolveTranscript(transcriptContext());
  assert.deepEqual(resolved.systemPrompts, [
    "You are an expert coding assistant.\n\n- be concise",
  ]);
  assert.deepEqual(
    resolved.tools?.map((tool) => tool.name),
    ["read", "bash"],
  );
  assert.deepEqual(
    resolved.messages.map((message) => message.role),
    ["user"],
  );
});

test("resolveTranscript applies tool removals and section patches in order", () => {
  const resolved = resolveTranscript(
    transcriptContext([
      {
        role: "system",
        content: "Second instruction.",
        sections: { rules: null, docs: "docs section" },
        toolsAdded: [
          {
            name: "edit",
            description: "Edit files",
            parameters: { type: "object", properties: {} },
          },
        ],
        toolsRemoved: [{ name: "read" }],
        timestamp: 2,
      },
    ]),
  );
  // Matches Pi's own getCurrentSystemPrompt(): all content first, then the
  // sections still in effect, in first-insertion order.
  assert.deepEqual(resolved.systemPrompts, [
    "Second instruction.\n\nYou are an expert coding assistant.\n\ndocs section",
  ]);
  assert.deepEqual(
    resolved.tools?.map((tool) => tool.name),
    ["bash", "edit"],
  );
});

test("resolveTranscript accepts Pi's shorthand Context input", () => {
  const resolved = resolveTranscript(SIMPLE_CONTEXT);
  assert.deepEqual(resolved.systemPrompts, ["You are helpful."]);
  assert.equal(resolved.tools, undefined);
  assert.deepEqual(resolved.messages, SIMPLE_CONTEXT.messages);
});

test("buildRequestBody reads the system prompt and tools from a Pi 0.86+ transcript", () => {
  const body = buildRequestBody(
    GEMINI_MODEL,
    transcriptContext(),
    undefined,
    "p",
  ) as {
    request: {
      contents: { role: string; parts: { text?: string }[] }[];
      systemInstruction: { role: string; parts: { text: string }[] };
      tools: { functionDeclarations: { name: string }[] }[];
    };
  };
  assert.equal(
    body.request.systemInstruction.parts[0]!.text,
    "You are an expert coding assistant.\n\n- be concise",
  );
  assert.deepEqual(
    body.request.tools[0]!.functionDeclarations.map(
      (declaration) => declaration.name,
    ),
    ["read", "bash"],
  );
  assert.deepEqual(body.request.contents, [
    { role: "user", parts: [{ text: "hello" }] },
  ]);
});

test("convertMessages never turns a transcript system message into a functionResponse", () => {
  // The regression: a leading system message with empty content used to reach the
  // tool-result branch and produce `{ functionResponse: { response: ... } }` with no
  // name, which Cloud Code Assist rejects as contents[0].parts[0].
  const contents = convertMessages(GEMINI_MODEL, transcriptContext());
  assert.deepEqual(contents, [{ role: "user", parts: [{ text: "hello" }] }]);
  assert.equal(
    contents.some((content) =>
      content.parts.some((part) => part.functionResponse !== undefined),
    ),
    false,
  );
});

test("convertMessages keeps a nameless tool result out of the functionResponse path", () => {
  const contents = convertMessages(GEMINI_MODEL, {
    messages: [
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "",
        content: [{ type: "text", text: "tool output" }],
        isError: false,
        timestamp: 0,
      },
    ],
  } as unknown as Context);
  assert.deepEqual(contents, [
    { role: "user", parts: [{ text: "tool output" }] },
  ]);
});

test("discovery collapses wire variants and validates advertised capabilities", async () => {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        models: {
          "gemini-3.1-pro-low": {
            displayName: "Gemini 3.1 Pro Low",
            supportsThinking: true,
            supportsImages: true,
            maxTokens: -1,
            maxOutputTokens: 0,
          },
          "gemini-3.1-pro-high": {
            displayName: "Broken high deployment",
            supportsThinking: true,
          },
          "text-only": { supportsImages: false },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

  const models = await fetchAntigravityModels({
    allowNetwork: true,
    credential: {
      type: "oauth",
      refresh: "refresh",
      access: "access",
      expires: Date.now() + 60_000,
    },
    publish: async () => true,
    signal: new AbortController().signal,
  });
  assert.deepEqual(
    models.map((model) => model.id),
    ["gemini-3.1-pro", "text-only"],
  );
  assert.deepEqual(models[0]?.input, ["text", "image"]);
  assert.equal(models[0]?.contextWindow, 200_000);
  assert.equal(models[0]?.maxTokens, 64_000);
  assert.deepEqual(models[1]?.input, ["text"]);
});

test("discovery routes through the only live family member", async () => {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        models: {
          "gemini-3.7-flash-high": {
            supportsThinking: true,
            supportsImages: true,
          },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;
  const [discovered] = await fetchAntigravityModels({
    allowNetwork: true,
    credential: {
      type: "oauth",
      refresh: "refresh",
      access: "access",
      expires: Date.now() + 60_000,
    },
    publish: async () => true,
    signal: new AbortController().signal,
  });
  assert.ok(discovered);
  const body = buildRequestBody(
    { ...GEMINI_MODEL, ...discovered },
    SIMPLE_CONTEXT,
    { reasoning: "low" },
    "p",
  );
  assert.equal(body.model, "gemini-3.7-flash-high");
});

test("variant collapse drops a family when discovery only exposes a retired member", () => {
  const collapsed = collapseAntigravityModels([
    {
      id: "gemini-3.1-pro-high",
      name: "retired",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 64_000,
    },
  ]);
  assert.deepEqual(collapsed, []);
});

for (const [logicalId, retiredId, liveId] of [
  ["claude-opus-4-6", "claude-opus-4-6", "claude-opus-4-6-thinking"],
  ["claude-sonnet-4-6", "claude-sonnet-4-6-thinking", "claude-sonnet-4-6"],
  ["gemini-3.1-pro", "gemini-3.1-pro-high", "gemini-3.1-pro-low"],
] as const) {
  for (const [scenario, wireIds] of [
    ["retired only", [retiredId]],
    ["live only", [liveId]],
    ["retired and live", [retiredId, liveId]],
  ] as const) {
    test(`discovery respects ${logicalId} retirement: ${scenario}`, async () => {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            models: Object.fromEntries(
              wireIds.map((id) => [
                id,
                { supportsThinking: true, supportsImages: true },
              ]),
            ),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;
      const models = await fetchAntigravityModels({
        allowNetwork: true,
        credential: {
          type: "oauth",
          refresh: "refresh",
          access: "access",
          expires: Date.now() + 60_000,
        },
        publish: async () => true,
        signal: new AbortController().signal,
      });
      if (scenario === "retired only") {
        assert.deepEqual(models, []);
      } else {
        assert.equal(models.length, 1);
        assert.equal(models[0]?.id, logicalId);
        const body = buildRequestBody(
          { ...GEMINI_MODEL, ...models[0] },
          SIMPLE_CONTEXT,
          { reasoning: "low" },
          "p",
        );
        assert.equal(body.model, liveId);
      }
    });
  }
}

test("Claude discovery and request output tokens are capped at 64000", async () => {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        models: {
          "claude-sonnet-4-6": {
            supportsThinking: true,
            maxOutputTokens: 65_536,
          },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

  const [discovered] = await fetchAntigravityModels({
    allowNetwork: true,
    credential: {
      type: "oauth",
      refresh: "refresh",
      access: "access",
      expires: Date.now() + 60_000,
    },
    publish: async () => true,
    signal: new AbortController().signal,
  });
  assert.ok(discovered);
  assert.equal(discovered.maxTokens, 64_000);

  const body = buildRequestBody(
    { ...CLAUDE_MODEL, ...discovered, maxTokens: 65_536 },
    SIMPLE_CONTEXT,
    { maxTokens: 65_536, reasoning: "medium" },
    "p",
  );
  assert.equal(
    (body.request as { generationConfig: { maxOutputTokens: number } })
      .generationConfig.maxOutputTokens,
    64_000,
  );
});

test("Antigravity discovery failure throws instead of replacing cached models", async () => {
  globalThis.fetch = (async () =>
    new Response("unavailable", { status: 503 })) as typeof fetch;

  await assert.rejects(
    fetchAntigravityModels({
      allowNetwork: true,
      credential: {
        type: "oauth",
        refresh: "refresh",
        access: "access",
        expires: Date.now() + 60_000,
      },
      publish: async () => true,
      signal: new AbortController().signal,
    }),
    /failed on all endpoints/,
  );
});

test("static GPT-OSS uses its medium wire deployment", () => {
  const model = ANTIGRAVITY_MODELS.find((entry) => entry.id === "gpt-oss-120b");
  assert.ok(model);
  assert.deepEqual(model.input, ["text"]);
  assert.equal(model.contextWindow, 131_072);
  assert.equal(model.maxTokens, 32_768);
  const body = buildRequestBody(
    { ...GEMINI_MODEL, ...model },
    SIMPLE_CONTEXT,
    undefined,
    "p",
  );
  assert.equal(body.model, "gpt-oss-120b-medium");
  assert.equal(
    (body.request as { generationConfig: { maxOutputTokens: number } })
      .generationConfig.maxOutputTokens,
    32_768,
  );
});

// --- streaming -------------------------------------------------------------

let originalFetch: typeof globalThis.fetch;
let originalVersion: string | undefined;

before(() => {
  originalFetch = globalThis.fetch;
  originalVersion = process.env.OPENPI_ANTIGRAVITY_VERSION;
  process.env.OPENPI_ANTIGRAVITY_VERSION = "2.8.0";
});

after(() => {
  globalThis.fetch = originalFetch;
  if (originalVersion === undefined) {
    delete process.env.OPENPI_ANTIGRAVITY_VERSION;
  } else {
    process.env.OPENPI_ANTIGRAVITY_VERSION = originalVersion;
  }
});

test("fallback IDs avoid prior provider and generated IDs across SSE chunks", async () => {
  const parts = [
    "call_bash_1",
    "call_bash_2",
    undefined,
    "call_bash_1",
    "call_bash_3",
  ].map((id) => ({ functionCall: { id, name: "bash", args: {} } }));
  const events = await collectEvents(
    streamAntigravity(CLAUDE_MODEL, SIMPLE_CONTEXT, {
      apiKey: API_KEY,
      fetch: async () =>
        sseResponse(
          parts.map((part, index) => ({
            response: {
              candidates: [
                {
                  content: { parts: [part] },
                  ...(index === parts.length - 1
                    ? { finishReason: "STOP" }
                    : {}),
                },
              ],
            },
          })),
        ),
    }),
  );
  const ids = events.flatMap((event) =>
    event.type === "toolcall_end" ? [event.toolCall.id] : [],
  );
  assert.deepEqual(ids.slice(0, 2), ["call_bash_1", "call_bash_2"]);
  assert.equal(ids.length, parts.length);
  assert.equal(new Set(ids).size, parts.length);
});

test("throwing onResponse cancels the unread body and preserves the hook error", async () => {
  let cancelled = false;
  const events = await collectEvents(
    streamAntigravity(CLAUDE_MODEL, SIMPLE_CONTEXT, {
      apiKey: API_KEY,
      fetch: async () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
              throw new Error("cleanup failed");
            },
          }),
        ),
      onResponse() {
        throw new Error("hook failed");
      },
    }),
  );
  const error = events.find((event) => event.type === "error");
  assert.equal(error?.error.errorMessage, "hook failed");
  assert.equal(cancelled, true);
});

test("streamAntigravity maps SSE parts to pi events", async () => {
  const requests: { url: string; body: string }[] = [];
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    requests.push({ url: String(input), body: String(init?.body) });
    return sseResponse([
      {
        response: {
          candidates: [
            {
              content: {
                parts: [
                  { text: "Thinking", thought: true, thoughtSignature: "c2ln" },
                  { text: "Hi there" },
                  {
                    functionCall: { name: "bash", args: { command: "ls" } },
                    thoughtSignature: "c2ln",
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 120,
            cachedContentTokenCount: 20,
            candidatesTokenCount: 5,
            thoughtsTokenCount: 10,
            totalTokenCount: 135,
          },
        },
      },
    ]);
  }) as typeof fetch;

  const events = await collectEvents(
    streamAntigravity(CLAUDE_MODEL, SIMPLE_CONTEXT, { apiKey: API_KEY }),
  );

  const types = events.map((event) => event.type);
  assert.deepEqual(types, [
    "start",
    "thinking_start",
    "thinking_delta",
    "thinking_end",
    "text_start",
    "text_delta",
    "text_end",
    "toolcall_start",
    "toolcall_delta",
    "toolcall_end",
    "done",
  ]);

  const done = events.find((event) => event.type === "done");
  assert.ok(done && done.type === "done");
  assert.equal(done.reason, "toolUse");
  const message = done.message;
  assert.equal(message.provider, "google-antigravity");
  assert.equal(message.stopReason, "toolUse");
  const toolCall = message.content.find((b) => b.type === "toolCall");
  assert.ok(toolCall && toolCall.type === "toolCall");
  assert.equal(toolCall.name, "bash");
  assert.deepEqual(toolCall.arguments, { command: "ls" });
  assert.equal(message.usage.input, 100);
  assert.equal(message.usage.cacheRead, 20);
  assert.equal(message.usage.output, 15);

  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /daily-cloudcode-pa\.googleapis\.com/);
  const sent = JSON.parse(requests[0].body);
  assert.equal(sent.project, "proj-1");
});

test("streamAntigravity fails over to the sandbox endpoint on 5xx", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    urls.push(String(input));
    if (urls.length === 1) {
      return new Response("boom", { status: 500 });
    }
    return sseResponse([
      {
        response: {
          candidates: [
            { content: { parts: [{ text: "ok" }] }, finishReason: "STOP" },
          ],
        },
      },
    ]);
  }) as typeof fetch;

  const events = await collectEvents(
    streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, { apiKey: API_KEY }),
  );
  assert.equal(urls.length, 2);
  assert.match(urls[1], /sandbox/);
  const done = events.find((event) => event.type === "done");
  assert.ok(done && done.type === "done" && done.reason === "stop");
});

test("streamAntigravity bounds a stalled non-2xx body and fails over", async () => {
  const stalledBodyTimeoutMs = 500;
  const stalledBodyOuterMs = 2 * stalledBodyTimeoutMs + 500;
  let requests = 0;
  const server = http.createServer((_request, response) => {
    requests++;
    if (requests === 1) {
      response.writeHead(503, { "Content-Type": "text/plain" });
      response.write("partial error");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":"fallback"}]},"finishReason":"STOP"}]}}\n\n',
    );
  });
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const localUrl = `http://127.0.0.1:${address.port}/stream`;
  const startedAt = Date.now();
  let events;
  try {
    events = await collectEvents(
      streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, {
        apiKey: API_KEY,
        timeoutMs: stalledBodyTimeoutMs,
        fetch: (_input, init) => originalFetch(localUrl, init),
      }),
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  assert.ok(Date.now() - startedAt < stalledBodyOuterMs);
  assert.equal(requests, 2);
  const done = events.find((event) => event.type === "done");
  assert.ok(done && done.type === "done" && done.reason === "stop");
});

test("streamAntigravity truncates and cancels an oversized error body", async () => {
  let cancellations = 0;
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("x".repeat(128 * 1024)));
        },
        cancel() {
          cancellations++;
        },
      }),
      { status: 400 },
    )) as typeof fetch;

  const events = await collectEvents(
    streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, { apiKey: API_KEY }),
  );
  assert.equal(cancellations, 1);
  const error = events.find((event) => event.type === "error");
  assert.ok(error && error.type === "error");
  assert.match(error.error.errorMessage ?? "", /\[truncated\]$/);
  assert.ok((error.error.errorMessage?.length ?? 0) < 70 * 1024);
});

test("streamAntigravity preserves an error body that exactly fits the byte limit", async () => {
  let cancellations = 0;
  const body = "x".repeat(64 * 1024);
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
        cancel() {
          cancellations++;
        },
      }),
      { status: 400 },
    )) as typeof fetch;

  const events = await collectEvents(
    streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, { apiKey: API_KEY }),
  );
  assert.equal(cancellations, 0);
  const error = events.find((event) => event.type === "error");
  assert.ok(error && error.type === "error");
  const message = error.error.errorMessage ?? "";
  assert.ok(message.endsWith(body));
  assert.equal(message.endsWith("… [truncated]"), false);
});

test("streamAntigravity fails over after a transient error in a 200 stream", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    urls.push(String(input));
    if (urls.length === 1) {
      return sseResponse([
        { response: { usageMetadata: { promptTokenCount: 2 } } },
        { error: { code: 408, message: "upstream timeout" } },
      ]);
    }
    return sseResponse([
      {
        response: {
          candidates: [
            { content: { parts: [{ text: "ok" }] }, finishReason: "STOP" },
          ],
        },
      },
    ]);
  }) as typeof fetch;

  const events = await collectEvents(
    streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, { apiKey: API_KEY }),
  );
  assert.equal(urls.length, 2);
  assert.match(urls[1], /sandbox/);
  assert.equal(events.filter((event) => event.type === "start").length, 1);
  const done = events.find((event) => event.type === "done");
  assert.ok(done && done.type === "done" && done.reason === "stop");
});

test("streamAntigravity fails over after an empty completed stream", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    urls.push(String(input));
    if (urls.length === 1) {
      return sseResponse([
        { response: { candidates: [{ finishReason: "STOP" }] } },
      ]);
    }
    return sseResponse([
      {
        response: {
          candidates: [
            {
              content: { parts: [{ text: "fallback" }] },
              finishReason: "STOP",
            },
          ],
        },
      },
    ]);
  }) as typeof fetch;

  const events = await collectEvents(
    streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, { apiKey: API_KEY }),
  );
  assert.equal(urls.length, 2);
  assert.match(urls[1], /sandbox/);
  const done = events.find((event) => event.type === "done");
  assert.ok(done && done.type === "done" && done.reason === "stop");
});

test("streamAntigravity treats thought-only completion as empty and retries", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    urls.push(String(input));
    if (urls.length === 1) {
      return sseResponse([
        {
          response: {
            candidates: [
              {
                content: {
                  parts: [{ text: "internal only", thought: true }],
                },
                finishReason: "STOP",
              },
            ],
          },
        },
      ]);
    }
    return sseResponse([
      {
        response: {
          candidates: [
            {
              content: { parts: [{ text: "final answer" }] },
              finishReason: "STOP",
            },
          ],
        },
      },
    ]);
  }) as typeof fetch;

  const events = await collectEvents(
    streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, { apiKey: API_KEY }),
  );
  assert.equal(urls.length, 2);
  assert.match(urls[1], /sandbox/);
  const done = events.find((event) => event.type === "done");
  assert.ok(done && done.type === "done");
  assert.equal(done.message.content.length, 1);
  assert.equal(done.message.content[0]?.type, "text");
  assert.equal(
    done.message.content[0]?.type === "text"
      ? done.message.content[0].text
      : undefined,
    "final answer",
  );
});

test("streamAntigravity treats whitespace-only completion as empty and retries", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return sseResponse([
      {
        response: {
          candidates: [
            {
              content: {
                parts: [{ text: calls === 1 ? "   " : "answer" }],
              },
              finishReason: "STOP",
            },
          ],
        },
      },
    ]);
  }) as typeof fetch;
  const events = await collectEvents(
    streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, { apiKey: API_KEY }),
  );
  assert.equal(calls, 2);
  const done = events.find((event) => event.type === "done");
  assert.ok(done && done.type === "done");
  assert.equal(done.message.content[0]?.type, "text");
});

test("streamAntigravity bounds the first event wait and releases both bodies", async () => {
  const urls: string[] = [];
  let cancellations = 0;
  globalThis.fetch = (async (input: unknown) => {
    urls.push(String(input));
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
        },
        cancel() {
          cancellations++;
        },
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const events = await collectEvents(
    streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, {
      apiKey: API_KEY,
      timeoutMs: 5,
    }),
  );
  assert.equal(urls.length, 2);
  assert.equal(cancellations, 2);
  const error = events.find((event) => event.type === "error");
  assert.ok(error && error.type === "error");
  assert.match(error.error.errorMessage ?? "", /first SSE event/);
});

const SSE_CLOCK_ORIGIN = 1_700_000_000_000;
const SSE_TIMEOUT_MS = 1_000;
const SSE_METADATA = new TextEncoder().encode(
  'data: {"response":{"usageMetadata":{"promptTokenCount":1}}}\n\n',
);

// timeoutMs is both deadlines. The body prefetches one extra chunk before the
// first read is parsed, so the third pull is the read after that event. Move
// the clock there. Advancing earlier still reports the first SSE event.
async function withSseClock<T>(
  run: (clock: { advance: (ms: number) => void }) => Promise<T>,
) {
  const realNow = Date.now;
  const previousVersion = process.env.OPENPI_ANTIGRAVITY_VERSION;
  let now = SSE_CLOCK_ORIGIN;
  Date.now = () => now;
  process.env.OPENPI_ANTIGRAVITY_VERSION = "1.2.3";
  try {
    return await run({
      advance(ms) {
        now += ms;
      },
    });
  } finally {
    Date.now = realNow;
    if (previousVersion === undefined) {
      delete process.env.OPENPI_ANTIGRAVITY_VERSION;
    } else process.env.OPENPI_ANTIGRAVITY_VERSION = previousVersion;
  }
}

test("streamAntigravity bounds the full SSE lifetime after the first event", async () => {
  const urls: string[] = [];
  let cancellations = 0;
  await withSseClock(async (clock) => {
    globalThis.fetch = (async (input: unknown) => {
      urls.push(String(input));
      let pulls = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            if (pulls < 3) {
              controller.enqueue(SSE_METADATA);
              return;
            }
            clock.advance(SSE_TIMEOUT_MS);
            controller.enqueue(new TextEncoder().encode(": stall\n"));
          },
          cancel() {
            cancellations++;
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const events = await collectEvents(
      streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, {
        apiKey: API_KEY,
        timeoutMs: SSE_TIMEOUT_MS,
      }),
    );
    assert.equal(urls.length, 2);
    assert.equal(cancellations, 2);
    const error = events.find((event) => event.type === "error");
    assert.ok(error && error.type === "error");
    assert.match(error.error.errorMessage ?? "", /next SSE event/);
  });
});

test("streamAntigravity reports the first SSE event when the deadline passes before a payload", async () => {
  const urls: string[] = [];
  let cancellations = 0;
  await withSseClock(async (clock) => {
    globalThis.fetch = (async (input: unknown) => {
      urls.push(String(input));
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            clock.advance(SSE_TIMEOUT_MS);
            controller.enqueue(SSE_METADATA);
          },
          cancel() {
            cancellations++;
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const events = await collectEvents(
      streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, {
        apiKey: API_KEY,
        timeoutMs: SSE_TIMEOUT_MS,
      }),
    );
    assert.equal(urls.length, 2);
    assert.equal(cancellations, 2);
    const error = events.find((event) => event.type === "error");
    assert.ok(error && error.type === "error");
    assert.match(error.error.errorMessage ?? "", /first SSE event/);
    assert.doesNotMatch(error.error.errorMessage ?? "", /next SSE event/);
  });
});

test("streamAntigravity bounds the response-header wait and fails over", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Promise<Response>(() => {});
  }) as typeof fetch;
  const events = await collectEvents(
    streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, {
      apiKey: API_KEY,
      timeoutMs: 5,
    }),
  );
  assert.equal(calls, 2);
  const error = events.find((event) => event.type === "error");
  assert.ok(error && error.type === "error");
  assert.match(error.error.errorMessage ?? "", /response headers/);
});

test("streamAntigravity carries session execution state across turns", async () => {
  const bodies: Record<string, unknown>[] = [];
  let responseIndex = 0;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    responseIndex++;
    return sseResponse([
      {
        response: {
          ...(responseIndex === 1 ? { responseId: "execution-1" } : {}),
          candidates: [
            { content: { parts: [{ text: "ok" }] }, finishReason: "STOP" },
          ],
        },
      },
    ]);
  }) as typeof fetch;

  const options = { apiKey: API_KEY, sessionId: "session-state-test" };
  await collectEvents(streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, options));
  await collectEvents(streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, options));
  await collectEvents(streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, options));
  assert.equal(bodies.length, 3);
  const first = bodies[0] as {
    requestId: string;
    request: { labels: Record<string, string> };
  };
  const second = bodies[1] as {
    requestId: string;
    request: { labels: Record<string, string> };
  };
  const third = bodies[2] as {
    requestId: string;
    request: { labels: Record<string, string> };
  };
  assert.equal(first.request.labels.last_step_index, "1");
  assert.equal(second.request.labels.last_step_index, "2");
  assert.equal(second.request.labels.last_execution_id, "execution-1");
  assert.equal(third.request.labels.last_execution_id, undefined);
  assert.equal(first.requestId.split("/")[1], second.requestId.split("/")[1]);
  assert.equal(first.requestId.split("/")[3], second.requestId.split("/")[3]);
});

test("streamAntigravity aborts and cancels after a metadata-only event", async () => {
  const controller = new AbortController();
  let cancellations = 0;
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(
            new TextEncoder().encode(
              'data: {"response":{"usageMetadata":{"promptTokenCount":1}}}\n\n',
            ),
          );
        },
        cancel() {
          cancellations++;
        },
      }),
      { status: 200 },
    )) as typeof fetch;
  setTimeout(() => controller.abort("test cancellation"), 5);
  const events = await collectEvents(
    streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, {
      apiKey: API_KEY,
      signal: controller.signal,
    }),
  );
  assert.equal(cancellations, 1);
  const error = events.find((event) => event.type === "error");
  assert.ok(error && error.type === "error");
  assert.equal(error.reason, "aborted");
});

test("streamAntigravity honors provider request lifecycle options", async () => {
  let payloadCalls = 0;
  let responseCalls = 0;
  let sentBody: Record<string, unknown> | undefined;
  let sentHeaders: Headers | undefined;
  let manifestCalls = 0;
  const customFetch: typeof fetch = async (input, init) => {
    if (String(input).includes("manifest/latest-arm64-mac.yml")) {
      manifestCalls++;
      return new Response("version: 2.8.1\n", { status: 200 });
    }
    sentBody = JSON.parse(String(init?.body));
    sentHeaders = new Headers(init?.headers);
    return sseResponse([
      {
        response: {
          candidates: [
            { content: { parts: [{ text: "ok" }] }, finishReason: "STOP" },
          ],
        },
      },
    ]);
  };
  globalThis.fetch = (async () => {
    throw new Error("global fetch should not be used");
  }) as typeof fetch;

  const pinnedVersion = process.env.OPENPI_ANTIGRAVITY_VERSION;
  delete process.env.OPENPI_ANTIGRAVITY_VERSION;
  let events;
  try {
    events = await collectEvents(
      streamAntigravity(CLAUDE_MODEL, SIMPLE_CONTEXT, {
        apiKey: API_KEY,
        fetch: customFetch,
        headers: { "X-Probe": "present", "anthropic-beta": null },
        onPayload(payload) {
          payloadCalls++;
          return {
            ...(payload as Record<string, unknown>),
            project: "override",
          };
        },
        onResponse(response) {
          responseCalls++;
          assert.equal(response.status, 200);
        },
      }),
    );
  } finally {
    if (pinnedVersion === undefined) {
      delete process.env.OPENPI_ANTIGRAVITY_VERSION;
    } else {
      process.env.OPENPI_ANTIGRAVITY_VERSION = pinnedVersion;
    }
  }
  assert.ok(events.some((event) => event.type === "done"));
  assert.equal(manifestCalls, 1);
  assert.equal(payloadCalls, 1);
  assert.equal(responseCalls, 1);
  assert.equal(sentBody?.project, "override");
  assert.equal(sentHeaders?.get("x-probe"), "present");
  assert.equal(sentHeaders?.get("authorization"), "Bearer tok");
  assert.equal(sentHeaders?.has("anthropic-beta"), false);
});

test("streamAntigravity surfaces 4xx as an error event without failover", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    urls.push(String(input));
    return new Response("bad request", { status: 400 });
  }) as typeof fetch;

  const events = await collectEvents(
    streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, { apiKey: API_KEY }),
  );
  assert.equal(urls.length, 1);
  const error = events.find((event) => event.type === "error");
  assert.ok(error && error.type === "error");
  assert.match(error.error.errorMessage ?? "", /400/);
});

test("streamAntigravity requires a project id", async () => {
  const events = await collectEvents(
    streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, {
      apiKey: encodeApiKey({ refresh: "r", access: "tok", expires: 0 }),
    }),
  );
  const error = events.find((event) => event.type === "error");
  assert.ok(error && error.type === "error");
  assert.match(error.error.errorMessage ?? "", /project id/);
});

test("streamAntigravity reports an already-aborted request as aborted", async () => {
  const controller = new AbortController();
  controller.abort("test cancellation");
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    assert.equal(init?.signal?.aborted, true);
    throw new Error("request aborted");
  }) as typeof fetch;
  const events = await collectEvents(
    streamAntigravity(GEMINI_MODEL, SIMPLE_CONTEXT, {
      apiKey: API_KEY,
      signal: controller.signal,
    }),
  );
  const error = events.find((event) => event.type === "error");
  assert.ok(error && error.type === "error");
  assert.equal(error.reason, "aborted");
});
