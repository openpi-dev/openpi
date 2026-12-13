#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import * as nodeModule from "node:module";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import * as acorn from "acorn";

const MAX_INPUT = 8 * 1024 * 1024;
const MAX_FRAME = 4 * 1024 * 1024;
const MAX_WIRE = 16 * 1024 * 1024;
const MAX_ITEMS = 10000;
const limitation =
  "Only the requested document and observed server report are bound. Dependencies, configuration, environment and other documents are not frozen; this is not project-wide verification or edit causation.";
const help = {
  usage:
    "node semantic.mjs < request.json (JSON result on stdout; no files written)",
  request: {
    operation: "definition | references | diagnostics",
    root: "absolute project directory",
    server: {
      command: "explicit executable (no shell)",
      args: ["explicit arguments"],
    },
    document: { path: "file within root", languageId: "e.g. typescript" },
    position: {
      line: "1-based integer (navigation only)",
      column: "1-based UTF-16 code units",
    },
    includeDeclaration: "optional boolean for references; default true",
    timeoutMs: "optional total request budget 100..60000; default 15000",
  },
  compare: {
    operation: "compare",
    before: "complete snapshot object",
    after: "complete snapshot object",
  },
  blast_radius: {
    operation: "blast_radius",
    root: "absolute project directory",
    target: "JS/TS or Python module within root",
    maxFiles: "optional integer 1..3000; default 1500",
  },
  limits: {
    inputBytes: MAX_INPUT,
    documentBytes: MAX_FRAME,
    frameBytes: MAX_FRAME,
    totalProtocolBytes: MAX_WIRE,
    resultItems: MAX_ITEMS,
    cleanupMs: 2000,
  },
  notes: [
    "Server is trusted executable code, not sandboxed. Use only a trusted installed server; this client sends read-only LSP requests and refuses applyEdit.",
    "No downloads, server discovery, configuration writes or project-clean claims.",
    limitation,
  ],
};
const stable = (value) =>
  JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => a.localeCompare(b)),
        )
      : item,
  );
const errorText = (error) =>
  error instanceof Error ? error.message : String(error);
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const validPosition = (p) =>
  p &&
  Number.isInteger(p.line) &&
  p.line >= 0 &&
  Number.isInteger(p.character) &&
  p.character >= 0;
const validRange = (r) =>
  r &&
  validPosition(r.start) &&
  validPosition(r.end) &&
  (r.end.line > r.start.line ||
    (r.end.line === r.start.line && r.end.character >= r.start.character));
const validDiagnostic = (d) =>
  d &&
  validRange(d.range) &&
  typeof d.message === "string" &&
  (d.severity === undefined ||
    (Number.isInteger(d.severity) && d.severity >= 1 && d.severity <= 4)) &&
  (d.code === undefined ||
    typeof d.code === "string" ||
    typeof d.code === "number") &&
  (d.source === undefined || typeof d.source === "string");

function compare(before, after) {
  const complete = (s) =>
    s?.schemaVersion === 1 &&
    s.status === "complete" &&
    s.reportKind === "full" &&
    typeof s.root === "string" &&
    isAbsolute(s.root) &&
    s.document &&
    typeof s.document.uri === "string" &&
    s.document.uri.startsWith("file:") &&
    typeof s.document.languageId === "string" &&
    Number.isInteger(s.document.version) &&
    /^[a-f0-9]{64}$/.test(s.document.sha256) &&
    typeof s.server?.command === "string" &&
    Array.isArray(s.server.args) &&
    s.server.args.every((a) => typeof a === "string") &&
    typeof s.observedAt === "string" &&
    s.environmentLimitation === limitation &&
    Array.isArray(s.diagnostics) &&
    s.diagnostics.length <= MAX_ITEMS &&
    s.diagnostics.every(validDiagnostic);
  const identity = (s) => ({
    root: s.root,
    uri: s.document.uri,
    languageId: s.document.languageId,
    server: s.server,
    environmentLimitation: s.environmentLimitation,
  });
  if (
    !complete(before) ||
    !complete(after) ||
    stable(identity(before)) !== stable(identity(after))
  )
    return {
      status: "unknown",
      reason:
        "Snapshots are incomplete, invalid, or have incompatible document/server metadata.",
      limitation,
    };
  const sameSource = before.document.sha256 === after.document.sha256;
  const signature = (d) =>
    stable([d.source ?? null, d.code ?? null, d.severity ?? null, d.message]);
  const groups = new Map();
  for (const [side, snapshot] of [
    ["before", before],
    ["after", after],
  ])
    for (const diagnostic of snapshot.diagnostics) {
      const key = signature(diagnostic);
      if (!groups.has(key)) groups.set(key, { before: [], after: [] });
      groups.get(key)[side].push(diagnostic);
    }
  const unchanged = [],
    ambiguous = [],
    newlyObserved = [],
    resolvedObserved = [];
  for (const group of groups.values()) {
    if (!group.before.length) newlyObserved.push(...group.after);
    else if (!group.after.length) resolvedObserved.push(...group.before);
    else if (
      sameSource &&
      stable(group.before.map(stable).sort()) ===
        stable(group.after.map(stable).sort())
    )
      unchanged.push(group);
    else ambiguous.push(group);
  }
  return {
    status: "compared",
    sameSource,
    unchanged,
    ambiguous,
    newlyObserved,
    resolvedObserved,
    limitation,
  };
}

async function observe(input) {
  assert(
    ["definition", "references", "diagnostics"].includes(input.operation),
    "Unknown operation",
  );
  assert(
    typeof input.root === "string" && isAbsolute(input.root),
    "root must be absolute",
  );
  const root = await realpath(input.root);
  assert((await stat(root)).isDirectory(), "root must be a directory");
  assert(
    typeof input.server?.command === "string" &&
      input.server.command.length > 0 &&
      Array.isArray(input.server.args) &&
      input.server.args.every((a) => typeof a === "string"),
    "server requires command and string args array",
  );
  assert(
    typeof input.document?.path === "string" &&
      typeof input.document.languageId === "string" &&
      input.document.languageId.length > 0,
    "document requires path and languageId",
  );
  const file = await realpath(resolve(root, input.document.path));
  const rel = relative(root, file);
  assert(
    rel !== ".." &&
      !rel.startsWith("../") &&
      !rel.startsWith("..\\") &&
      !isAbsolute(rel),
    "document must be within root",
  );
  assert((await stat(file)).size <= MAX_FRAME, "Document exceeds byte limit");
  const bytes = await readFile(file);
  assert(bytes.length <= MAX_FRAME, "Document exceeds byte limit");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const uri = pathToFileURL(file).href;
  const timeoutMs = input.timeoutMs ?? 15000;
  assert(
    Number.isInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 60000,
    "timeoutMs must be 100..60000",
  );
  let position;
  if (input.operation !== "diagnostics") {
    const p = input.position;
    assert(
      p &&
        Number.isInteger(p.line) &&
        p.line >= 1 &&
        Number.isInteger(p.column) &&
        p.column >= 1,
      "position requires positive 1-based line and column",
    );
    const lines = text.split(/\r\n|\n|\r/);
    assert(
      p.line <= lines.length && p.column <= lines[p.line - 1].length + 1,
      "Position outside document",
    );
    position = { line: p.line - 1, character: p.column - 1 };
  }
  assert(
    input.includeDeclaration === undefined ||
      typeof input.includeDeclaration === "boolean",
    "includeDeclaration must be boolean",
  );
  const output = {
    operation: input.operation,
    request: { status: "failed" },
    lifecycle: { shutdown: "not-requested", exit: null, termination: "none" },
    limitation,
  };
  let child,
    timer,
    failed,
    exitResolve,
    initialized = false,
    opened = false;
  let buffer = Buffer.alloc(0),
    wireBytes = 0,
    stderr = "",
    nextId = 0;
  const pending = new Map();
  const exitPromise = new Promise((resolveExit) => {
    exitResolve = resolveExit;
  });
  const rejectAll = (error) => {
    failed ??= error;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };
  const terminate = (signal = "SIGTERM") => {
    if (child && !output.lifecycle.exit) {
      output.lifecycle.termination = signal;
      child.kill(signal);
    }
  };
  const fail = (error) => {
    output.lifecycle.error = errorText(error);
    rejectAll(error);
    terminate();
  };
  const interrupt = (signal) => fail(new Error(`Interrupted by ${signal}`));
  const onInt = () => interrupt("SIGINT"),
    onTerm = () => interrupt("SIGTERM");
  const send = (message) => {
    if (failed) throw failed;
    const data = Buffer.from(JSON.stringify(message));
    assert(data.length <= MAX_FRAME, "Outgoing frame exceeds byte limit");
    child.stdin.write(
      Buffer.concat([
        Buffer.from(`Content-Length: ${data.length}\r\n\r\n`),
        data,
      ]),
    );
  };
  const request = (method, params) =>
    new Promise((resolveRequest, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve: resolveRequest, reject });
      try {
        send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  const notify = (method, params) => send({ jsonrpc: "2.0", method, params });
  try {
    child = spawn(input.server.command, input.server.args, {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    child.on("error", (error) => {
      fail(error);
      exitResolve();
    });
    child.on("exit", (code, signal) => {
      output.lifecycle.exit = { code, signal };
      rejectAll(new Error(`Server exited (${code ?? signal})`));
      exitResolve();
    });
    child.stdin.on("error", fail);
    child.stderr.on("data", (data) => {
      stderr = (stderr + data.toString()).slice(-8192);
    });
    child.stdout.on("data", (data) => {
      try {
        wireBytes += data.length;
        assert(wireBytes <= MAX_WIRE, "Protocol exceeds total byte limit");
        buffer = Buffer.concat([buffer, data]);
        while (true) {
          const end = buffer.indexOf("\r\n\r\n");
          if (end < 0) {
            assert(buffer.length <= 8192, "Protocol header exceeds limit");
            return;
          }
          assert(end <= 8192, "Protocol header exceeds limit");
          const lengths = [
            ...buffer
              .subarray(0, end)
              .toString()
              .matchAll(/^Content-Length:\s*(\d+)\s*$/gim),
          ];
          assert(lengths.length === 1, "Invalid Content-Length header");
          const length = Number(lengths[0][1]);
          assert(length <= MAX_FRAME, "Protocol frame exceeds limit");
          if (buffer.length < end + 4 + length) return;
          const message = JSON.parse(
            buffer.subarray(end + 4, end + 4 + length).toString("utf8"),
          );
          buffer = buffer.subarray(end + 4 + length);
          assert(
            message && message.jsonrpc === "2.0",
            "Invalid JSON-RPC message",
          );
          if (message.method && message.id !== undefined) {
            // No server request may mutate files or ask the client to run commands.
            if (
              message.method === "workspace/configuration" &&
              Array.isArray(message.params?.items)
            )
              send({
                jsonrpc: "2.0",
                id: message.id,
                result: message.params.items.map(() => null),
              });
            else if (message.method === "workspace/workspaceFolders")
              send({
                jsonrpc: "2.0",
                id: message.id,
                result: [{ uri: pathToFileURL(root).href, name: root }],
              });
            else if (message.method === "workspace/applyEdit")
              send({
                jsonrpc: "2.0",
                id: message.id,
                result: { applied: false, failureReason: "Read-only client" },
              });
            else
              send({
                jsonrpc: "2.0",
                id: message.id,
                error: {
                  code: -32601,
                  message: "Unsupported by read-only client",
                },
              });
          } else if (message.id !== undefined) {
            const waiter = pending.get(message.id);
            if (waiter) {
              assert(
                message.error || Object.hasOwn(message, "result"),
                "Missing response result",
              );
              pending.delete(message.id);
              if (message.error)
                waiter.reject(
                  new Error(
                    `LSP ${message.error.code}: ${message.error.message}`,
                  ),
                );
              else {
                assert(
                  Object.hasOwn(message, "result"),
                  "Missing response result",
                );
                waiter.resolve(message.result);
              }
            }
          }
        }
      } catch (error) {
        fail(error);
      }
    });
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    timer = setTimeout(() => fail(new Error("Request timeout")), timeoutMs);
    const init = await request("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(root).href,
      workspaceFolders: [{ uri: pathToFileURL(root).href, name: root }],
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        textDocument: {
          definition: { linkSupport: true },
          diagnostic: { relatedDocumentSupport: false },
        },
      },
    });
    assert(
      init?.capabilities &&
        (!init.capabilities.positionEncoding ||
          init.capabilities.positionEncoding === "utf-16"),
      "Server did not negotiate UTF-16",
    );
    initialized = true;
    notify("initialized", {});
    const capability = {
      definition: "definitionProvider",
      references: "referencesProvider",
      diagnostics: "diagnosticProvider",
    }[input.operation];
    if (!init.capabilities[capability])
      output.request = {
        status: "unsupported",
        reason: `Server did not advertise ${capability}`,
      };
    else {
      notify("textDocument/didOpen", {
        textDocument: {
          uri,
          languageId: input.document.languageId,
          version: 1,
          text,
        },
      });
      opened = true;
      if (input.operation === "diagnostics") {
        const provider = init.capabilities.diagnosticProvider;
        const report = await request("textDocument/diagnostic", {
          textDocument: { uri },
          ...(provider.identifier === undefined
            ? {}
            : { identifier: provider.identifier }),
        });
        assert(
          report?.kind === "full" && Array.isArray(report.items),
          "Expected full single-document diagnostic report",
        );
        assert(
          !report.relatedDocuments ||
            Object.keys(report.relatedDocuments).length === 0,
          "Related-document report is outside requested scope",
        );
        assert(
          report.items.length <= MAX_ITEMS &&
            report.items.every(validDiagnostic),
          "Invalid or excessive diagnostics",
        );
        output.snapshot = {
          schemaVersion: 1,
          status: "complete",
          reportKind: "full",
          root,
          document: {
            uri,
            languageId: input.document.languageId,
            version: 1,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
          server: {
            command: input.server.command,
            args: input.server.args,
            serverInfo: init.serverInfo ?? null,
          },
          observedAt: new Date().toISOString(),
          diagnostics: report.items,
          environmentLimitation: limitation,
        };
        output.request = { status: "completed" };
      } else {
        const result = await request(`textDocument/${input.operation}`, {
          textDocument: { uri },
          position,
          ...(input.operation === "references"
            ? {
                context: {
                  includeDeclaration: input.includeDeclaration ?? true,
                },
              }
            : {}),
        });
        const locations =
          result === null ? [] : Array.isArray(result) ? result : [result];
        assert(
          locations.length <= MAX_ITEMS &&
            locations.every(
              (l) =>
                l &&
                ((typeof l.uri === "string" && validRange(l.range)) ||
                  (input.operation === "definition" &&
                    typeof l.targetUri === "string" &&
                    validRange(l.targetRange) &&
                    validRange(l.targetSelectionRange))),
            ),
          "Invalid or excessive locations",
        );
        output.request = {
          status: "completed",
          result,
          noLocation: result === null || locations.length === 0,
        };
      }
    }
  } catch (error) {
    output.request = { status: "failed", error: errorText(error) };
  } finally {
    clearTimeout(timer);
    if (child) {
      if (!failed && initialized) {
        const shutdownTimer = setTimeout(
          () => fail(new Error("Shutdown timeout")),
          500,
        );
        try {
          if (opened)
            notify("textDocument/didClose", { textDocument: { uri } });
          await request("shutdown");
          output.lifecycle.shutdown = "acknowledged";
          notify("exit");
          child.stdin.end();
        } catch (error) {
          output.lifecycle.shutdown = errorText(error);
        }
        clearTimeout(shutdownTimer);
      }
      const wait = (ms) =>
        new Promise((done) => {
          const t = setTimeout(done, ms);
          exitPromise.then(() => {
            clearTimeout(t);
            done();
          });
        });
      await wait(500);
      if (!output.lifecycle.exit) {
        terminate();
        await wait(500);
      }
      if (!output.lifecycle.exit) {
        terminate("SIGKILL");
        await wait(500);
      }
      if (!output.lifecycle.exit) output.lifecycle.cleanup = "exit-unconfirmed";
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
      child.unref();
    }
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  }
  output.lifecycle.stderrTail = stderr;
  if (
    output.request.status !== "completed" &&
    input.operation === "diagnostics"
  )
    output.snapshot = {
      schemaVersion: 1,
      status: "unknown",
      reason: output.request.reason ?? output.request.error,
    };
  return output;
}

const BLAST_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  ".cache",
  "out",
  "vendor",
  ".pi",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
]);
const BLAST_SOURCE_EXTS = [
  ".ts",
  ".tsx",
  ".mts",
  ".js",
  ".mjs",
  ".jsx",
  ".cjs",
  ".cts",
  ".py",
];
const BLAST_JS_SOURCE_EXTS = BLAST_SOURCE_EXTS.filter((ext) => ext !== ".py");
const BLAST_JS_FALLBACK_MAP = {
  ".js": [".ts", ".tsx", ".js", ".jsx"],
  ".mjs": [".mts", ".mjs"],
  ".cjs": [".cts", ".cjs"],
};
const BLAST_LIMITATION =
  "Static intra-root JS/TS (ESM/CJS) and Python module-graph lower bound (up to 4 barrel/__init__.py re-export hops). Path aliases, computed/dynamic specifiers, external packages, and ambient globals are not resolved.";

function stripTsQuiet(code, sourceUrl) {
  const fn = nodeModule.stripTypeScriptTypes;
  if (typeof fn !== "function") return null;
  const origEmitWarning = process.emitWarning;
  process.emitWarning = ((warning, ...rest) => {
    const msg = typeof warning === "string" ? warning : (warning?.message ?? "");
    const typeArg = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
    const name = typeof warning === "object" && warning !== null ? warning.name : typeArg;
    if (name === "ExperimentalWarning" && String(msg).includes("TypeScript")) return;
    return origEmitWarning.call(process, warning, ...rest);
  });
  try {
    try {
      return {
        code: fn(code, { mode: "strip", sourceUrl }),
        preserveLines: true,
      };
    } catch (err) {
      if (err?.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
        return {
          code: fn(code, { mode: "transform", sourceUrl }),
          preserveLines: false,
        };
      }
      throw err;
    }
  } finally {
    process.emitWarning = origEmitWarning;
  }
}

function blankCommentsPreserveLines(src) {
  const chars = Array.from(src);
  let i = 0;
  const n = chars.length;
  let prevNonWs = "";
  let prevKeyword = "";
  const REGEX_PRECEDING_KEYWORDS = new Set([
    "return",
    "case",
    "throw",
    "typeof",
    "void",
    "delete",
    "in",
    "of",
    "instanceof",
    "new",
    "yield",
    "await",
    "else",
  ]);
  const canStartRegex = () =>
    !prevNonWs ||
    "([{:;,=!?&|+-%*^~<>".includes(prevNonWs) ||
    REGEX_PRECEDING_KEYWORDS.has(prevKeyword);

  while (i < n) {
    const ch = chars[i];
    const next = chars[i + 1];
    if (ch === "/" && next === "/") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 2;
      while (i < n && chars[i] !== "\n") {
        if (chars[i] !== "\r") chars[i] = " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 2;
      while (i < n && !(chars[i] === "*" && chars[i + 1] === "/")) {
        if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
        i++;
      }
      if (i < n) {
        chars[i] = " ";
        if (i + 1 < n) chars[i + 1] = " ";
        i += 2;
      }
      continue;
    }
    if (ch === "/" && canStartRegex()) {
      // Blank regex literal interiors (e.g. /"/g or /\/*/) so quotes inside regexes never invert string parity.
      i++;
      let inClass = false;
      while (i < n && chars[i] !== "\n" && chars[i] !== "\r") {
        const rc = chars[i];
        if (rc === "\\") {
          chars[i] = " ";
          if (i + 1 < n && chars[i + 1] !== "\n" && chars[i + 1] !== "\r") {
            chars[i + 1] = " ";
            i += 2;
            continue;
          }
          i++;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          i++;
          while (i < n && /[A-Za-z]/u.test(chars[i])) i++;
          break;
        }
        chars[i] = " ";
        i++;
      }
      prevNonWs = "/";
      prevKeyword = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < n && chars[i] !== q) {
        if (chars[i] === "\\") {
          i += 2;
          continue;
        }
        i++;
      }
      i++;
      prevNonWs = q;
      prevKeyword = "";
      continue;
    }
    if (/[A-Za-z_$]/u.test(ch)) {
      let word = ch;
      i++;
      while (i < n && /[\w$]/u.test(chars[i])) {
        word += chars[i];
        i++;
      }
      prevNonWs = word[word.length - 1];
      prevKeyword = word;
      continue;
    }
    if (!/\s/u.test(ch)) {
      prevNonWs = ch;
      prevKeyword = "";
    }
    i++;
  }
  return chars.join("");
}

function buildLineStarts(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function offsetToLoc(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, hi);
  return { line: lineIdx + 1, column: offset - lineStarts[lineIdx] + 1 };
}

function parseNamedClauseBindings(clauseText, defaultKind = "value") {
  const bindings = [];
  for (const rawPart of clauseText.split(",")) {
    let part = rawPart.trim();
    if (!part) continue;
    let kind = defaultKind;
    if (/^type\s+/u.test(part)) {
      kind = "type";
      part = part.replace(/^type\s+/u, "").trim();
    }
    const asMatch = /^([A-Za-z_$][\w$]*|\*)\s+as\s+([A-Za-z_$][\w$]*)$/u.exec(part);
    if (asMatch) {
      bindings.push({ imported: asMatch[1], local: asMatch[2], kind });
    } else if (/^[A-Za-z_$][\w$]*$/u.test(part)) {
      bindings.push({ imported: part, local: part, kind });
    }
  }
  return bindings;
}

function analyzeModuleSource(rawText, relPath) {
  const text = rawText.replace(/^\uFEFF/u, "");
  const clean = blankCommentsPreserveLines(text);
  const lineStarts = buildLineStarts(clean);
  const ext = extname(relPath).toLowerCase();
  const exportsMap = new Map();
  const imports = [];
  const reExports = [];
  let hasDynamicImport = false;
  let ast = null;
  let preserveLines = true;
  let astFailed = false;

  const addExport = (name, kind, line, column, authoritativeLoc = false) => {
    if (!name) return;
    const prev = exportsMap.get(name);
    if (!prev) {
      exportsMap.set(name, { name, kind, line, column });
    } else if (authoritativeLoc) {
      exportsMap.set(name, {
        name,
        kind: prev.kind === "value" ? "value" : kind,
        line,
        column,
      });
    } else if (prev.kind === "type" && kind === "value") {
      exportsMap.set(name, { name, kind, line, column });
    }
  };

  if (ext !== ".tsx" && ext !== ".jsx") {
    try {
      const stripped =
        ext === ".ts" || ext === ".mts" || ext === ".cts"
          ? stripTsQuiet(text, relPath)
          : { code: text, preserveLines: true };
      const jsSource = stripped?.code ?? null;
      preserveLines = stripped?.preserveLines ?? true;
      if (typeof jsSource === "string") {
        try {
          ast = acorn.parse(jsSource, {
            ecmaVersion: "latest",
            sourceType: ext === ".cjs" || ext === ".cts" ? "script" : "module",
            locations: true,
            allowHashBang: true,
          });
        } catch (err) {
          if (ext === ".js") {
            ast = acorn.parse(jsSource, {
              ecmaVersion: "latest",
              sourceType: "script",
              locations: true,
              allowHashBang: true,
            });
          } else {
            throw err;
          }
        }
      }
    } catch {
      astFailed = true;
    }
  }

  const collectDeclNames = (pat, out) => {
    if (!pat || typeof pat !== "object") return;
    if (pat.type === "Identifier") {
      out.push({ name: pat.name, loc: pat.loc?.start });
    } else if (pat.type === "AssignmentPattern") {
      collectDeclNames(pat.left, out);
    } else if (pat.type === "ObjectPattern") {
      for (const p of pat.properties ?? []) collectDeclNames(p.value ?? p.argument, out);
    } else if (pat.type === "ArrayPattern") {
      for (const el of pat.elements ?? []) collectDeclNames(el, out);
    } else if (pat.type === "RestElement") {
      collectDeclNames(pat.argument, out);
    }
  };

  const identifierLines = new Map();
  const walkAst = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "Identifier" && typeof node.name === "string" && node.loc?.start) {
      let set = identifierLines.get(node.name);
      if (!set) {
        set = new Set();
        identifierLines.set(node.name, set);
      }
      set.add(node.loc.start.line);
    }
    if (node.type === "ImportExpression") {
      if (node.source?.type === "Literal" && typeof node.source.value === "string") {
        imports.push({
          specifier: node.source.value,
          line: node.loc?.start?.line ?? 1,
          bindings: [{ imported: "*", local: "*", kind: "dynamic" }],
        });
      } else {
        hasDynamicImport = true;
      }
    }
    if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === "require" &&
      node.arguments?.length === 1
    ) {
      const arg = node.arguments[0];
      if (arg?.type === "Literal" && typeof arg.value === "string") {
        imports.push({
          specifier: arg.value,
          line: node.loc?.start?.line ?? 1,
          bindings: [{ imported: "*", local: "*", kind: "require" }],
        });
      } else {
        hasDynamicImport = true;
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "range") continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) {
          if (item && typeof item.type === "string") walkAst(item);
        }
      } else if (val && typeof val === "object" && typeof val.type === "string") {
        walkAst(val);
      }
    }
  };

  if (ast) {
    walkAst(ast);
    for (const stmt of ast.body ?? []) {
      if (stmt.type === "ImportDeclaration" && typeof stmt.source?.value === "string") {
        const bindings = [];
        for (const sp of stmt.specifiers ?? []) {
          const spLine = sp.loc?.start?.line ?? stmt.loc?.start?.line ?? 1;
          if (sp.type === "ImportSpecifier") {
            const imp = sp.imported?.name ?? sp.imported?.value;
            bindings.push({
              imported: imp,
              local: sp.local.name,
              kind: "value",
              line: spLine,
            });
          } else if (sp.type === "ImportDefaultSpecifier") {
            bindings.push({
              imported: "default",
              local: sp.local.name,
              kind: "value",
              line: spLine,
            });
          } else if (sp.type === "ImportNamespaceSpecifier") {
            bindings.push({
              imported: "*",
              local: sp.local.name,
              kind: "value",
              line: spLine,
            });
          }
        }
        imports.push({
          specifier: stmt.source.value,
          line: stmt.loc?.start?.line ?? 1,
          endLine: stmt.loc?.end?.line ?? stmt.loc?.start?.line ?? 1,
          bindings,
        });
      } else if (stmt.type === "ExportAllDeclaration" && typeof stmt.source?.value === "string") {
        const exportedName = stmt.exported?.name ?? stmt.exported?.value ?? null;
        reExports.push({
          specifier: stmt.source.value,
          line: stmt.loc?.start?.line ?? 1,
          star: exportedName === null,
          mappings: exportedName ? [{ imported: "*", exported: exportedName, kind: "value" }] : [],
        });
        if (exportedName) {
          addExport(exportedName, "value", stmt.loc?.start?.line ?? 1, (stmt.loc?.start?.column ?? 0) + 1);
        }
      } else if (stmt.type === "ExportDefaultDeclaration") {
        addExport("default", "value", stmt.loc?.start?.line ?? 1, (stmt.loc?.start?.column ?? 0) + 1);
      } else if (stmt.type === "ExportNamedDeclaration") {
        if (stmt.source && typeof stmt.source.value === "string") {
          const mappings = [];
          for (const sp of stmt.specifiers ?? []) {
            const imp = sp.local?.name ?? sp.local?.value;
            const exp = sp.exported?.name ?? sp.exported?.value;
            if (imp && exp) {
              mappings.push({ imported: imp, exported: exp, kind: "value" });
              addExport(exp, "value", sp.loc?.start?.line ?? stmt.loc?.start?.line ?? 1, (sp.loc?.start?.column ?? 0) + 1);
            }
          }
          reExports.push({
            specifier: stmt.source.value,
            line: stmt.loc?.start?.line ?? 1,
            star: false,
            mappings,
          });
        } else if (stmt.declaration) {
          const decl = stmt.declaration;
          if (decl.id?.name) {
            addExport(decl.id.name, "value", decl.id.loc?.start?.line ?? 1, (decl.id.loc?.start?.column ?? 0) + 1);
          } else if (decl.declarations) {
            const names = [];
            for (const d of decl.declarations) collectDeclNames(d.id, names);
            for (const item of names) {
              addExport(item.name, "value", item.loc?.line ?? 1, (item.loc?.column ?? 0) + 1);
            }
          }
        } else {
          for (const sp of stmt.specifiers ?? []) {
            const exp = sp.exported?.name ?? sp.exported?.value;
            if (exp) {
              addExport(exp, "value", sp.loc?.start?.line ?? 1, (sp.loc?.start?.column ?? 0) + 1);
            }
          }
        }
      }
    }
  }

  // TypeScript type/interface/enum/namespace declaration & type-import/JSX supplement on comment-blanked text.
  const tsTypeExportRe =
    /(?:^|\n)\s*export\s+(?:declare\s+)?(?:(interface|type|enum)\s+([A-Za-z_$][\w$]*)|(const\s+enum|namespace|(?:abstract\s+)?class|function|const|let|var)\s+([A-Za-z_$][\w$]*))/gu;
  for (const m of clean.matchAll(tsTypeExportRe)) {
    const kind = m[1] ? (m[1] === "enum" ? "value" : "type") : "value";
    const name = m[2] ?? m[4];
    const nameIdx = m.index + m[0].lastIndexOf(name);
    const loc = offsetToLoc(lineStarts, nameIdx);
    addExport(name, kind, loc.line, loc.column, !preserveLines);
  }

  const localExportClauseRe =
    /(?:^|\n)\s*export\s+(type\s+)?\{([^}]*)\}(?!\s*from\b)/gu;
  for (const m of clean.matchAll(localExportClauseRe)) {
    const isTopType = Boolean(m[1]);
    const clause = m[2];
    const hasInlineType = /\btype\s+[A-Za-z_$]/u.test(clause);
    if (ast && !isTopType && !hasInlineType) continue;
    const loc = offsetToLoc(lineStarts, m.index + m[0].indexOf("export"));
    const bindings = parseNamedClauseBindings(
      clause,
      isTopType ? "type" : "value",
    );
    for (const b of bindings) {
      if (!ast || isTopType || b.kind === "type") {
        addExport(b.local, b.kind, loc.line, loc.column, !preserveLines);
      }
    }
  }

  const reExportStmtRe =
    /(?:^|\n)\s*export\s+(type\s+)?(?:\*(?:\s+as\s+([A-Za-z_$][\w$]*))?|\{([^}]*)\})\s*from\s*["']([^"']+)["']/gu;
  for (const m of clean.matchAll(reExportStmtRe)) {
    const isTopType = Boolean(m[1]);
    const starAlias = m[2];
    const namedClause = m[3];
    const hasInlineType =
      namedClause !== undefined && /\btype\s+[A-Za-z_$]/u.test(namedClause);
    if (ast && !isTopType && !hasInlineType) continue;
    const specifier = m[4];
    const loc = offsetToLoc(lineStarts, m.index + m[0].indexOf("export"));
    const defaultKind = isTopType ? "type" : "value";
    if (namedClause !== undefined) {
      const bindings = parseNamedClauseBindings(namedClause, defaultKind).filter(
        (b) => !ast || isTopType || b.kind === "type",
      );
      if (bindings.length === 0) continue;
      const mappings = bindings.map((b) => ({
        imported: b.imported,
        exported: b.local,
        kind: b.kind,
      }));
      for (const mp of mappings)
        addExport(mp.exported, mp.kind, loc.line, loc.column);
      reExports.push({ specifier, line: loc.line, star: false, mappings });
    } else {
      if (starAlias) addExport(starAlias, defaultKind, loc.line, loc.column);
      reExports.push({
        specifier,
        line: loc.line,
        star: !starAlias,
        mappings: starAlias
          ? [{ imported: "*", exported: starAlias, kind: defaultKind }]
          : [],
      });
    }
  }

  const importStmtRe =
    /(?:^|\n)\s*import\s+(type\s+)?([\s\S]*?)\s+from\s*["']([^"']+)["']/gu;
  for (const m of clean.matchAll(importStmtRe)) {
    const clause = m[2].trim();
    if (clause.includes("import ") || clause.includes(";")) continue;
    const isTopType = Boolean(m[1]);
    const hasInlineType = /\btype\s+[A-Za-z_$]/u.test(clause);
    if (ast && !isTopType && !hasInlineType) continue;
    const specifier = m[3];
    const loc = offsetToLoc(lineStarts, m.index + m[0].indexOf("import"));
    const endLoc = offsetToLoc(lineStarts, m.index + m[0].length);
    const defaultKind = isTopType ? "type" : "value";
    const bindings = [];
    const braceStart = clause.indexOf("{");
    const braceEnd = clause.lastIndexOf("}");
    if (braceStart >= 0 && braceEnd > braceStart) {
      const prefix = clause.slice(0, braceStart).replace(/,\s*$/u, "").trim();
      if (prefix && /^[A-Za-z_$][\w$]*$/u.test(prefix)) {
        bindings.push({ imported: "default", local: prefix, kind: defaultKind });
      }
      const parsedNamed = parseNamedClauseBindings(
        clause.slice(braceStart + 1, braceEnd),
        defaultKind,
      );
      for (const b of parsedNamed) {
        if (!ast || isTopType || b.kind === "type") bindings.push(b);
      }
    } else {
      const nsMatch = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/u.exec(clause);
      if (nsMatch) {
        bindings.push({ imported: "*", local: nsMatch[1], kind: defaultKind });
      } else if (/^[A-Za-z_$][\w$]*$/u.test(clause)) {
        bindings.push({ imported: "default", local: clause, kind: defaultKind });
      }
    }
    if (bindings.length > 0) {
      imports.push({
        specifier,
        line: loc.line,
        endLine: endLoc.line,
        bindings,
      });
    }
  }

  const findIdentifierUsageLines = (
    localName,
    declStartLine,
    kind = "value",
    declEndLine = declStartLine,
  ) => {
    if (!localName || localName === "*") return [];
    const inDeclSpan = (ln) => ln >= declStartLine && ln <= declEndLine;
    if (
      kind !== "type" &&
      ast &&
      preserveLines &&
      identifierLines.has(localName)
    ) {
      return [...identifierLines.get(localName)]
        .filter((ln) => !inDeclSpan(ln))
        .sort((a, b) => a - b)
        .slice(0, 20);
    }
    const escaped = localName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const re = new RegExp(`\\b${escaped}\\b`, "gu");
    const lines = new Set();
    for (const match of clean.matchAll(re)) {
      const ln = offsetToLoc(lineStarts, match.index).line;
      if (!inDeclSpan(ln)) lines.add(ln);
      if (lines.size >= 20) break;
    }
    return [...lines].sort((a, b) => a - b);
  };

  return {
    exports: [...exportsMap.values()].sort((a, b) => a.line - b.line || a.name.localeCompare(b.name)),
    imports,
    reExports,
    hasDynamicImport,
    unparsed: astFailed,
    findIdentifierUsageLines,
  };
}

function blankPythonCommentsAndStringsPreserveLines(src, preserveStringLiterals = false) {
  const chars = Array.from(src);
  const n = chars.length;
  let i = 0;
  while (i < n) {
    const ch = chars[i];
    if (ch === "#") {
      while (i < n && chars[i] !== "\n") {
        if (chars[i] !== "\r") chars[i] = " ";
        i += 1;
      }
      continue;
    }
    if (
      (ch === '"' || ch === "'") &&
      chars[i + 1] === ch &&
      chars[i + 2] === ch
    ) {
      const q = ch;
      chars[i] = " ";
      chars[i + 1] = " ";
      chars[i + 2] = " ";
      i += 3;
      while (
        i < n &&
        !(chars[i] === q && chars[i + 1] === q && chars[i + 2] === q)
      ) {
        if (chars[i] === "\\") {
          if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
          if (i + 1 < n && chars[i + 1] !== "\n" && chars[i + 1] !== "\r") {
            chars[i + 1] = " ";
            i += 2;
            continue;
          }
        }
        if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
        i += 1;
      }
      if (i < n) {
        chars[i] = " ";
        if (i + 1 < n) chars[i + 1] = " ";
        if (i + 2 < n) chars[i + 2] = " ";
        i += 3;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < n && chars[i] !== q && chars[i] !== "\n") {
        if (chars[i] === "\\") {
          if (!preserveStringLiterals) {
            chars[i] = " ";
            if (i + 1 < n && chars[i + 1] !== "\n" && chars[i + 1] !== "\r") {
              chars[i + 1] = " ";
            }
          }
          i += 2;
          continue;
        }
        if (!preserveStringLiterals && chars[i] !== "\r") chars[i] = " ";
        i += 1;
      }
      if (i < n && chars[i] === q) i += 1;
      continue;
    }
    i += 1;
  }
  return chars.join("");
}

function analyzePythonModuleSource(rawText, relPath) {
  const text = rawText.replace(/^\uFEFF/u, "");
  const cleanWithStrings = blankPythonCommentsAndStringsPreserveLines(text, true);
  const clean = blankPythonCommentsAndStringsPreserveLines(text, false);
  const lineStarts = buildLineStarts(clean);
  const isInitPy = /(?:^|\/)__init__\.py$/iu.test(relPath);
  const exportsMap = new Map();
  const imports = [];
  const reExports = [];
  const hasDynamicImport = /\b(?:__import__|importlib\.import_module)\s*\(/u.test(clean);

  let explicitAll = null;
  const allMatch = /(?:^|\n)__all__\s*(?::[^\n=]+)?=\s*(?:\[([^\]]*)\]|\(([^)]*)\))/u.exec(
    cleanWithStrings,
  );
  if (allMatch) {
    explicitAll = new Set();
    const body = allMatch[1] ?? allMatch[2] ?? "";
    for (const sm of body.matchAll(/["']([A-Za-z_]\w*)["']/gu)) {
      explicitAll.add(sm[1]);
    }
  }

  const addExport = (name, line, column = 1, force = false) => {
    if (!name) return;
    if (!force) {
      if (explicitAll ? !explicitAll.has(name) : name.startsWith("_")) return;
    }
    if (!exportsMap.has(name)) {
      exportsMap.set(name, { name, kind: "value", line, column });
    }
  };

  for (const m of clean.matchAll(/(?:^|\n)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gu)) {
    const idx = m.index + m[0].lastIndexOf(m[1]);
    const loc = offsetToLoc(lineStarts, idx);
    addExport(m[1], loc.line, loc.column);
  }
  for (const m of clean.matchAll(/(?:^|\n)class\s+([A-Za-z_]\w*)\b/gu)) {
    const idx = m.index + m[0].lastIndexOf(m[1]);
    const loc = offsetToLoc(lineStarts, idx);
    addExport(m[1], loc.line, loc.column);
  }
  for (const m of clean.matchAll(/(?:^|\n)([A-Za-z_]\w*)\s*(?::[^=\n]+)?=(?!=)/gu)) {
    const name = m[1];
    if (name === "__all__") continue;
    const idx = m.index + m[0].indexOf(name);
    const loc = offsetToLoc(lineStarts, idx);
    addExport(name, loc.line, loc.column);
  }

  const parsePyImportBindings = (clause, baseLine) => {
    const out = [];
    for (const rawPart of clause.replace(/[()\\]/gu, " ").split(",")) {
      const part = rawPart.trim();
      if (!part) continue;
      if (part === "*") {
        out.push({ imported: "*", local: "*", kind: "value", line: baseLine });
        continue;
      }
      const asMatch = /^([A-Za-z_]\w*)\s+as\s+([A-Za-z_]\w*)$/u.exec(part);
      if (asMatch) {
        out.push({
          imported: asMatch[1],
          local: asMatch[2],
          kind: "value",
          line: baseLine,
        });
      } else if (/^[A-Za-z_]\w*$/u.test(part)) {
        out.push({
          imported: part,
          local: part,
          kind: "value",
          line: baseLine,
        });
      }
    }
    return out;
  };

  const findIdentifierUsageLines = (
    localName,
    declStartLine,
    _kind = "value",
    declEndLine = declStartLine,
  ) => {
    if (!localName || localName === "*") return [];
    const escaped = localName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const re = new RegExp(`\\b${escaped}\\b`, "gu");
    const lines = new Set();
    for (const match of clean.matchAll(re)) {
      const ln = offsetToLoc(lineStarts, match.index).line;
      if (ln < declStartLine || ln > declEndLine) lines.add(ln);
      if (lines.size >= 20) break;
    }
    return [...lines].sort((a, b) => a - b);
  };

  const fromImportRe =
    /(?:^|\n)([ \t]*)from\s+(\.*)\s*([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)?\s+import\s+(\([\s\S]*?\)|\*|[^\n#;]+(?:\s*\\\r?\n[^\n#;]+)*)/gu;
  for (const m of clean.matchAll(fromImportRe)) {
    const indent = m[1] ?? "";
    const dots = (m[2] ?? "").length;
    const modPath = m[3] ?? "";
    if (dots === 0 && !modPath) continue;
    const loc = offsetToLoc(lineStarts, m.index + m[0].indexOf("from"));
    const endLoc = offsetToLoc(lineStarts, m.index + m[0].length);
    const bindings = parsePyImportBindings(m[4] ?? "", loc.line);
    if (bindings.length === 0) continue;
    const spec = dots > 0 ? `pyrel:${dots}:${modPath}` : `pyabs:${modPath}`;

    const isTopLevel = indent.length === 0;
    const reExportedLocals = new Set();
    let isStarBarrelReExport = false;
    if (isTopLevel && (isInitPy || explicitAll !== null)) {
      const hasStar = bindings.some((b) => b.imported === "*");
      if (hasStar && isInitPy) {
        isStarBarrelReExport = true;
        reExports.push({ specifier: spec, line: loc.line, star: true, mappings: [] });
      } else {
        const mappings = [];
        for (const b of bindings) {
          if (b.imported === "*") continue;
          const exposed = isInitPy
            ? explicitAll === null || explicitAll.has(b.local)
            : explicitAll !== null && explicitAll.has(b.local);
          if (exposed && (explicitAll !== null || !b.local.startsWith("_"))) {
            reExportedLocals.add(b.local);
            mappings.push({ imported: b.imported, exported: b.local, kind: "value" });
            addExport(b.local, loc.line, loc.column, true);
          }
        }
        if (mappings.length > 0) {
          reExports.push({ specifier: spec, line: loc.line, star: false, mappings });
        }
      }
    }

    const consumerBindings = isStarBarrelReExport
      ? []
      : bindings.filter(
          (b) =>
            !reExportedLocals.has(b.local) ||
            findIdentifierUsageLines(b.local, loc.line, "value", endLoc.line)
              .length > 0,
        );
    if (consumerBindings.length > 0) {
      imports.push({
        specifier: spec,
        line: loc.line,
        endLine: endLoc.line,
        bindings: consumerBindings,
      });
    }

    // Also emit candidate submodule import edges (`from pkg import submodule as s`)
    for (const b of consumerBindings) {
      if (b.imported === "*") continue;
      const subMod = modPath ? `${modPath}.${b.imported}` : b.imported;
      const subSpec = dots > 0 ? `pyrel:${dots}:${subMod}` : `pyabs:${subMod}`;
      imports.push({
        specifier: subSpec,
        line: loc.line,
        endLine: endLoc.line,
        bindings: [{ imported: "*", local: b.local, kind: "value", line: loc.line }],
        submoduleCandidate: true,
      });
    }
  }

  const plainImportRe =
    /(?:^|\n)[ \t]*import\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*(?:\s+as\s+[A-Za-z_]\w*)?(?:\s*,\s*[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*(?:\s+as\s+[A-Za-z_]\w*)?)*)/gu;
  for (const m of clean.matchAll(plainImportRe)) {
    const loc = offsetToLoc(lineStarts, m.index + m[0].indexOf("import"));
    for (const rawPart of (m[1] ?? "").split(",")) {
      const part = rawPart.trim();
      if (!part) continue;
      const asMatch = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s+as\s+([A-Za-z_]\w*)$/u.exec(part);
      const modPath = asMatch ? asMatch[1] : part;
      const local = asMatch ? asMatch[2] : modPath.split(".")[0];
      imports.push({
        specifier: `pyabs:${modPath}`,
        line: loc.line,
        endLine: loc.line,
        bindings: [{ imported: "*", local, kind: "value", line: loc.line }],
      });
    }
  }

  return {
    exports: [...exportsMap.values()].sort((a, b) => a.line - b.line || a.name.localeCompare(b.name)),
    imports,
    reExports,
    hasDynamicImport,
    unparsed: false,
    findIdentifierUsageLines,
  };
}

function resolveRelativeModule(fromRealFile, specifier, knownFiles, realRoot = null) {
  if (typeof specifier !== "string") return null;
  if (specifier.startsWith("pyrel:") || specifier.startsWith("pyabs:")) {
    if (!realRoot) return null;
    if (specifier.startsWith("pyrel:")) {
      const firstColon = specifier.indexOf(":", 6);
      if (firstColon < 0) return null;
      const dots = Number.parseInt(specifier.slice(6, firstColon), 10);
      const modPath = specifier.slice(firstColon + 1);
      if (!Number.isInteger(dots) || dots < 1) return null;
      let baseDir = dirname(fromRealFile);
      for (let step = 1; step < dots; step += 1) {
        baseDir = dirname(baseDir);
      }
      const relCheck = relative(realRoot, baseDir);
      if (relCheck.startsWith("..") || isAbsolute(relCheck)) return null;
      if (!modPath) {
        const initCand = join(baseDir, "__init__.py");
        return knownFiles.has(initCand) ? initCand : null;
      }
      const segs = modPath.split(".");
      const fileCand = `${join(baseDir, ...segs)}.py`;
      if (knownFiles.has(fileCand)) return fileCand;
      const pkgCand = join(baseDir, ...segs, "__init__.py");
      return knownFiles.has(pkgCand) ? pkgCand : null;
    }
    const modPath = specifier.slice(6);
    if (!modPath) return null;
    const segs = modPath.split(".");
    for (const pyRoot of [realRoot, join(realRoot, "src"), join(realRoot, "lib")]) {
      const fileCand = `${join(pyRoot, ...segs)}.py`;
      if (knownFiles.has(fileCand)) return fileCand;
      const pkgCand = join(pyRoot, ...segs, "__init__.py");
      if (knownFiles.has(pkgCand)) return pkgCand;
    }
    return null;
  }
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    return null;
  }
  const cleanSpec = specifier.split(/[?#]/u, 1)[0];
  const baseAbs = resolve(dirname(fromRealFile), cleanSpec);
  if (knownFiles.has(baseAbs)) return baseAbs;

  const ext = extname(baseAbs).toLowerCase();
  if (ext && BLAST_JS_FALLBACK_MAP[ext]) {
    const stem = baseAbs.slice(0, -ext.length);
    for (const candidateExt of BLAST_JS_FALLBACK_MAP[ext]) {
      if (knownFiles.has(stem + candidateExt)) return stem + candidateExt;
    }
  }

  for (const candidateExt of BLAST_JS_SOURCE_EXTS) {
    if (knownFiles.has(baseAbs + candidateExt)) return baseAbs + candidateExt;
  }
  for (const candidateExt of BLAST_JS_SOURCE_EXTS) {
    const idxCandidate = join(baseAbs, `index${candidateExt}`);
    if (knownFiles.has(idxCandidate)) return idxCandidate;
  }
  return null;
}

function isTestConsumerPath(relPosixPath) {
  return (
    /(?:^|\/)(?:test|tests|__tests__|__mocks__)\//iu.test(relPosixPath) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(relPosixPath) ||
    /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|conftest\.py)$/iu.test(relPosixPath)
  );
}

async function blastRadius(input) {
  assert(typeof input.root === "string" && isAbsolute(input.root), "Invalid root");
  assert(
    typeof input.target === "string" && input.target.trim().length > 0,
    "Invalid target",
  );
  const maxFiles =
    input.maxFiles === undefined
      ? 1500
      : (assert(
          Number.isInteger(input.maxFiles) &&
            input.maxFiles >= 1 &&
            input.maxFiles <= 3000,
          "Invalid maxFiles",
        ),
        input.maxFiles);

  const realRoot = await realpath(input.root);
  assert((await stat(realRoot)).isDirectory(), "Root must be a directory");
  const targetReal = await realpath(resolve(realRoot, input.target));
  const targetRelNative = relative(realRoot, targetReal);
  assert(
    targetRelNative &&
      !targetRelNative.startsWith("..") &&
      !isAbsolute(targetRelNative),
    "Target escapes root",
  );
  const targetStat = await stat(targetReal);
  assert(
    targetStat.isFile() && targetStat.size <= MAX_FRAME,
    "Target must be a file within size limit",
  );
  const toPosixRel = (abs) => relative(realRoot, abs).split(sep).join("/");
  const targetRel = toPosixRel(targetReal);

  const visitedDirs = new Set();
  const discoveredFiles = new Set([targetReal]);
  let truncatedScan = false;

  const walkDir = async (dirReal) => {
    if (visitedDirs.has(dirReal) || truncatedScan) return;
    visitedDirs.add(dirReal);
    let entries;
    try {
      entries = await readdir(dirReal, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (discoveredFiles.size >= maxFiles) {
        truncatedScan = true;
        return;
      }
      if (entry.name.startsWith(".")) {
        if (BLAST_SKIP_DIRS.has(entry.name)) continue;
      }
      if (BLAST_SKIP_DIRS.has(entry.name)) continue;
      const fullPath = join(dirReal, entry.name);
      let entryReal;
      let entryStat;
      try {
        entryReal = await realpath(fullPath);
        const rel = relative(realRoot, entryReal);
        if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
        entryStat = await stat(entryReal);
      } catch {
        continue;
      }
      if (entryStat.isDirectory()) {
        await walkDir(entryReal);
      } else if (entryStat.isFile() && entryStat.size <= MAX_FRAME) {
        const lower = entry.name.toLowerCase();
        if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) {
          continue;
        }
        if (BLAST_SOURCE_EXTS.some((e) => lower.endsWith(e))) {
          discoveredFiles.add(entryReal);
        }
      }
    }
  };

  await walkDir(realRoot);

  const parsedByFile = new Map();
  let unparsedFiles = 0;
  let dynamicImportFiles = 0;

  for (const fileReal of discoveredFiles) {
    let raw;
    try {
      raw = await readFile(fileReal, "utf8");
    } catch {
      continue;
    }
    if (raw.includes("\0")) continue;
    const rel = toPosixRel(fileReal);
    const info = rel.toLowerCase().endsWith(".py")
      ? analyzePythonModuleSource(raw, rel)
      : analyzeModuleSource(raw, rel);
    if (info.unparsed) unparsedFiles += 1;
    if (info.hasDynamicImport) dynamicImportFiles += 1;
    parsedByFile.set(fileReal, info);
  }

  const targetInfo = parsedByFile.get(targetReal);
  assert(targetInfo, "Unable to read target module");

  // Trace multi-hop barrel re-exports up to 4 hops:
  // exposedByModule maps moduleReal -> { hops, symbols: Set<string> ("*" means all target exports) }
  const targetExportNames = new Set(targetInfo.exports.map((e) => e.name));
  const exposedByModule = new Map([
    [targetReal, { hops: 0, symbols: new Set(["*"]), originMap: new Map() }],
  ]);

  for (let hop = 1; hop <= 4; hop++) {
    let added = false;
    for (const [fileReal, info] of parsedByFile) {
      if (fileReal === targetReal || info.reExports.length === 0) continue;
      for (const reExp of info.reExports) {
        const resolved = resolveRelativeModule(
          fileReal,
          reExp.specifier,
          parsedByFile,
          realRoot,
        );
        if (!resolved || !exposedByModule.has(resolved)) continue;
        const upstream = exposedByModule.get(resolved);
        if (upstream.hops >= hop) continue;

        const propagated = new Set();
        const originMap = new Map();
        if (reExp.star) {
          if (upstream.symbols.has("*")) {
            propagated.add("*");
          } else {
            for (const s of upstream.symbols) {
              propagated.add(s);
              originMap.set(s, upstream.originMap.get(s) ?? s);
            }
          }
        } else {
          for (const mp of reExp.mappings) {
            const matchesUpstream =
              mp.imported === "*" ||
              upstream.symbols.has("*")
                ? mp.imported === "*" ||
                  targetExportNames.size === 0 ||
                  targetExportNames.has(mp.imported)
                : upstream.symbols.has(mp.imported);
            if (matchesUpstream) {
              propagated.add(mp.exported);
              originMap.set(
                mp.exported,
                upstream.originMap.get(mp.imported) ?? mp.imported,
              );
            }
          }
        }
        if (propagated.size === 0) continue;

        const existing = exposedByModule.get(fileReal);
        if (!existing) {
          exposedByModule.set(fileReal, { hops: hop, symbols: propagated, originMap });
          added = true;
        } else {
          for (const s of propagated) {
            if (!existing.symbols.has(s)) {
              existing.symbols.add(s);
              added = true;
            }
          }
          for (const [k, v] of originMap) {
            if (!existing.originMap.has(k)) existing.originMap.set(k, v);
          }
        }
      }
    }
    if (!added) break;
  }

  const reExportedVia = [];
  for (const [modReal, meta] of exposedByModule) {
    if (modReal === targetReal) continue;
    reExportedVia.push({
      path: toPosixRel(modReal),
      hops: meta.hops,
      symbols: meta.symbols.has("*")
        ? ["*"]
        : [...meta.symbols].sort((a, b) => a.localeCompare(b)),
    });
  }
  reExportedVia.sort((a, b) => a.hops - b.hops || a.path.localeCompare(b.path));

  const productionConsumers = [];
  const testConsumers = [];

  for (const [fileReal, info] of parsedByFile) {
    if (fileReal === targetReal) continue;
    const edgesByVia = new Map();
    for (const imp of info.imports) {
      const resolved = resolveRelativeModule(
        fileReal,
        imp.specifier,
        parsedByFile,
        realRoot,
      );
      if (!resolved || !exposedByModule.has(resolved)) continue;
      const upstream = exposedByModule.get(resolved);
      const relevantBindings =
        imp.bindings.length === 0
          ? [{ imported: "(side-effect)", local: "", kind: "side-effect" }]
          : imp.bindings.filter((b) => {
              if (b.imported === "*" || upstream.symbols.has("*")) {
                return (
                  resolved === targetReal ||
                  b.imported === "*" ||
                  targetExportNames.size === 0 ||
                  targetExportNames.has(b.imported)
                );
              }
              return upstream.symbols.has(b.imported);
            });
      if (relevantBindings.length === 0) continue;
      const viaPath = toPosixRel(resolved);
      const bucketBindings = edgesByVia.get(viaPath) ?? [];
      for (const b of relevantBindings) {
        const mappedImported = upstream.originMap.get(b.imported) ?? b.imported;
        const bindingLine = b.line ?? imp.line;
        const dup = bucketBindings.some(
          (x) =>
            x.imported === mappedImported &&
            x.local === b.local &&
            x.importLine === bindingLine,
        );
        if (!dup) {
          bucketBindings.push({
            imported: mappedImported,
            local: b.local,
            kind: b.kind,
            importLine: bindingLine,
            usageLines: info.findIdentifierUsageLines(
              b.local,
              imp.line,
              b.kind,
              imp.endLine ?? imp.line,
            ),
          });
        }
      }
      edgesByVia.set(viaPath, bucketBindings);
    }
    if (edgesByVia.size === 0) continue;

    const rel = toPosixRel(fileReal);
    const bucket = isTestConsumerPath(rel)
      ? testConsumers
      : productionConsumers;
    for (const [importedVia, bindings] of edgesByVia) {
      bucket.push({
        path: rel,
        importedVia,
        imports: bindings,
      });
    }
  }

  const sortConsumers = (list) =>
    list.sort(
      (a, b) =>
        a.path.localeCompare(b.path) || a.importedVia.localeCompare(b.importedVia),
    );
  sortConsumers(productionConsumers);
  sortConsumers(testConsumers);

  return {
    schemaVersion: 1,
    operation: "blast_radius",
    status: "complete",
    root: realRoot,
    target: targetRel,
    exports: targetInfo.exports,
    reExportedVia,
    productionConsumers,
    testConsumers,
    scan: {
      scannedFiles: parsedByFile.size,
      truncatedScan,
      unparsedFiles,
      dynamicImportFiles,
    },
    limitation: BLAST_LIMITATION,
  };
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === "--help") return help;
  assert(
    process.argv.length === 2,
    "Use --help or supply one JSON request on stdin",
  );
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    assert(size <= MAX_INPUT, "Input exceeds byte limit");
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  assert(input && typeof input === "object", "Expected JSON object");
  if (input.operation === "blast_radius") return blastRadius(input);
  return input.operation === "compare"
    ? compare(input.before, input.after)
    : observe(input);
}
try {
  const output = await main();
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  if (output.request?.status === "failed" || output.status === "unknown")
    process.exitCode = 1;
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ request: { status: "failed", error: errorText(error) } })}\n`,
  );
  process.exitCode = 1;
}
