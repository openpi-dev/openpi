/**
 * ai-providers — OAuth-backed model providers for pi.
 *
 * Adds OAuth-backed Google Antigravity and Cursor model providers. Both are
 * inert until the user logs in and selects one of their models. Cursor uses
 * AgentService/Run with an experimental bridge to normal Pi tool calls.
 * Cursor-native coding tools are not exposed or executed by this extension.
 *
 * Wire protocol: Cloud Code Assist `v1internal:streamGenerateContent` over
 * SSE (see antigravity/provider.ts). Reference implementation: oh-my-pi's
 * google-gemini-cli provider (shared google-gemini-cli/google-antigravity).
 */

import {
  createAssistantMessageEventStream,
  createProvider,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  ANTIGRAVITY_API_URL,
  ANTIGRAVITY_MODELS,
} from "./antigravity/models.ts";
import { CURSOR_MODELS } from "./cursor/models.ts";
import { createOAuthAuth } from "./oauth-adapter.ts";

let antigravityCredsPromise:
  | Promise<typeof import("./antigravity/credentials.ts")>
  | undefined;
let antigravityDiscoveryPromise:
  | Promise<typeof import("./antigravity/discovery.ts")>
  | undefined;
let antigravityOAuthPromise:
  | Promise<typeof import("./antigravity/oauth.ts")>
  | undefined;
let antigravityProviderPromise:
  | Promise<typeof import("./antigravity/provider.ts")>
  | undefined;

let cursorCredsPromise:
  | Promise<typeof import("./cursor/credentials.ts")>
  | undefined;
let cursorDiscoveryPromise:
  | Promise<typeof import("./cursor/discovery.ts")>
  | undefined;
let cursorInputImagesPromise:
  | Promise<typeof import("./cursor/input-images.ts")>
  | undefined;
let cursorOAuthPromise: Promise<typeof import("./cursor/oauth.ts")> | undefined;
let cursorProviderPromise:
  | Promise<typeof import("./cursor/provider.ts")>
  | undefined;

const loadAntigravityCreds = () =>
  (antigravityCredsPromise ??= import("./antigravity/credentials.ts"));
const loadAntigravityDiscovery = () =>
  (antigravityDiscoveryPromise ??= import("./antigravity/discovery.ts"));
const loadAntigravityOAuth = () =>
  (antigravityOAuthPromise ??= import("./antigravity/oauth.ts"));
const loadAntigravityProvider = () =>
  (antigravityProviderPromise ??= import("./antigravity/provider.ts"));

const loadCursorCreds = () =>
  (cursorCredsPromise ??= import("./cursor/credentials.ts"));
const loadCursorDiscovery = () =>
  (cursorDiscoveryPromise ??= import("./cursor/discovery.ts"));
const loadCursorInputImages = () =>
  (cursorInputImagesPromise ??= import("./cursor/input-images.ts"));
const loadCursorOAuth = () =>
  (cursorOAuthPromise ??= import("./cursor/oauth.ts"));
const loadCursorProvider = () =>
  (cursorProviderPromise ??= import("./cursor/provider.ts"));

function lazyStreamSimple(
  load: () => Promise<ProviderStreams["streamSimple"]>,
): ProviderStreams["streamSimple"] {
  return (model, context, options) => {
    const proxy = createAssistantMessageEventStream();
    void (async () => {
      try {
        const impl = await load();
        const inner = impl(model, context, options);
        for await (const event of inner) {
          proxy.push(event);
        }
        proxy.end();
      } catch (error) {
        proxy.push({
          type: "error",
          reason: options?.signal?.aborted ? "aborted" : "error",
          error: {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
            stopReason: options?.signal?.aborted ? "aborted" : "error",
            errorMessage:
              error instanceof Error ? error.message : String(error),
            timestamp: Date.now(),
          },
        });
        proxy.end();
      }
    })();
    return proxy;
  };
}

function providerStreams(
  streamSimple: ProviderStreams["streamSimple"],
): ProviderStreams {
  return {
    stream: (model, context, options) => streamSimple(model, context, options),
    streamSimple,
  };
}

export default function authProviders(pi: ExtensionAPI) {
  pi.on("input", async (event, ctx) => {
    if (
      event.source !== "interactive" ||
      ctx.model?.provider !== "cursor" ||
      (event.images?.length ?? 0) > 0
    ) {
      return { action: "continue" as const };
    }
    const { transformCursorImageInput } = await loadCursorInputImages();
    return transformCursorImageInput(event, ctx);
  });

  pi.registerProvider(
    createProvider({
      id: "google-antigravity",
      name: "Google Antigravity",
      baseUrl: ANTIGRAVITY_API_URL,
      api: providerStreams(
        lazyStreamSimple(
          async () => (await loadAntigravityProvider()).streamAntigravity,
        ),
      ),
      auth: {
        oauth: createOAuthAuth({
          name: "Google (Antigravity)",
          isSubscription: true,
          login: async (callbacks) =>
            (await loadAntigravityOAuth()).loginAntigravity(callbacks),
          refreshToken: async (creds, signal) =>
            (await loadAntigravityOAuth()).refreshAntigravityToken(
              creds,
              signal,
            ),
          getApiKey: async (creds) =>
            (await loadAntigravityCreds()).encodeApiKey(creds),
        }),
      },
      models: ANTIGRAVITY_MODELS,
      fetchModels: async (auth) =>
        (await loadAntigravityDiscovery()).fetchAntigravityModels(auth),
    }),
  );

  pi.registerProvider(
    createProvider({
      id: "cursor",
      name: "Cursor",
      baseUrl: "https://api2.cursor.sh",
      api: providerStreams(
        lazyStreamSimple(async () => (await loadCursorProvider()).streamCursor),
      ),
      auth: {
        oauth: createOAuthAuth({
          name: "Cursor",
          isSubscription: true,
          login: async (callbacks) =>
            (await loadCursorOAuth()).loginCursor(callbacks),
          refreshToken: async (creds, signal) =>
            (await loadCursorOAuth()).refreshCursorToken(creds, signal),
          getApiKey: async (creds) =>
            (await loadCursorCreds()).getCursorApiKey(creds),
        }),
      },
      models: CURSOR_MODELS,
      fetchModels: async (auth) =>
        (await loadCursorDiscovery()).fetchCursorModels(auth),
    }),
  );
}
