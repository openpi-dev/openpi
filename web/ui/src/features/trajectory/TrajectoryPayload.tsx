import DOMPurify from "dompurify";
import { Check, Copy, WrapText } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { copyText } from "../../lib/clipboard.ts";

type JsonTokenKind =
  | "property"
  | "string"
  | "number"
  | "keyword"
  | "punctuation"
  | "plain";

interface JsonToken {
  kind: JsonTokenKind;
  offset: number;
  text: string;
}

const JSON_TOKEN_RE =
  /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|([{}[\],:])|(\s+)/g;

/** Tokenize JSON source losslessly so pre.textContent remains byte-identical. */
function tokenizeJson(text: string): JsonToken[] | null {
  if (!text || text.length > 100_000) return null;
  const trimmed = text.trim();
  if (
    !(
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    )
  ) {
    return null;
  }
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  const tokens: JsonToken[] = [];
  let cursor = 0;
  JSON_TOKEN_RE.lastIndex = 0;
  for (const match of text.matchAll(JSON_TOKEN_RE)) {
    const index = match.index ?? 0;
    if (index > cursor) {
      tokens.push({
        kind: "plain",
        offset: cursor,
        text: text.slice(cursor, index),
      });
    }
    const [full, quoted, colon, keyword, punct, space] = match;
    if (quoted !== undefined) {
      if (colon !== undefined) {
        tokens.push({ kind: "property", offset: index, text: quoted });
        tokens.push({
          kind: "punctuation",
          offset: index + quoted.length,
          text: colon,
        });
      } else {
        tokens.push({ kind: "string", offset: index, text: quoted });
      }
    } else if (keyword !== undefined) {
      tokens.push({ kind: "keyword", offset: index, text: keyword });
    } else if (punct !== undefined) {
      tokens.push({ kind: "punctuation", offset: index, text: punct });
    } else if (space !== undefined) {
      tokens.push({ kind: "plain", offset: index, text: space });
    } else {
      tokens.push({ kind: "number", offset: index, text: full });
    }
    cursor = index + full.length;
  }
  if (cursor < text.length) {
    tokens.push({
      kind: "plain",
      offset: cursor,
      text: text.slice(cursor),
    });
  }
  return tokens;
}

function parseJsonContainer(
  text: string,
): Record<string, unknown> | unknown[] | null {
  if (!text || text.length > 100_000) return null;
  const trimmed = text.trim();
  if (
    !(
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    )
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as Record<string, unknown> | unknown[];
    }
  } catch {
    /* Non-JSON or truncated text stays in the raw source view. */
  }
  return null;
}

function isExpandable(
  value: unknown,
): value is Record<string, unknown> | unknown[] {
  return typeof value === "object" && value !== null;
}

function entriesOf(
  value: Record<string, unknown> | unknown[],
): [string, unknown][] {
  if (Array.isArray(value)) {
    return value.map((item, index) => [String(index), item]);
  }
  return Object.entries(value);
}

function JsonPrimitive({ value }: { value: unknown }) {
  if (value === null) return <span className="dsh-json-keyword">null</span>;
  if (typeof value === "string") {
    return <span className="dsh-json-string">{JSON.stringify(value)}</span>;
  }
  if (typeof value === "number") {
    return <span className="dsh-json-number">{String(value)}</span>;
  }
  if (typeof value === "boolean") {
    return <span className="dsh-json-keyword">{String(value)}</span>;
  }
  return <span className="dsh-json-other">{String(value)}</span>;
}

function JsonPreview({ value, depth = 0 }: { value: unknown; depth?: number }) {
  if (!isExpandable(value)) return <JsonPrimitive value={value} />;
  const isArr = Array.isArray(value);
  const entries = entriesOf(value);
  const limit = isArr ? 5 : 4;
  const visible = entries.slice(0, limit);
  const [open, close] = isArr ? ["[", "]"] : ["{", "}"];
  return (
    <>
      <span className="dsh-json-punctuation">{open}</span>
      {depth >= 2 ? (
        <span className="dsh-json-ellipsis">…</span>
      ) : (
        visible.map(([key, item], index) => (
          <span key={key}>
            {index > 0 && <span className="dsh-json-punctuation">, </span>}
            {!isArr && (
              <>
                <span className="dsh-json-preview-key">{key}</span>
                <span className="dsh-json-punctuation">: </span>
              </>
            )}
            <JsonPreview value={item} depth={depth + 1} />
          </span>
        ))
      )}
      {depth < 2 && entries.length > limit && (
        <span className="dsh-json-ellipsis">, …</span>
      )}
      <span className="dsh-json-punctuation">{close}</span>
    </>
  );
}

function JsonTreeNode({
  name,
  value,
  isArrayItem = false,
  depth = 0,
  isLast = true,
  copyLabel,
  copiedLabel,
}: {
  name?: string;
  value: unknown;
  isArrayItem?: boolean;
  depth?: number;
  isLast?: boolean;
  copyLabel: string;
  copiedLabel: string;
}) {
  const [expanded, setExpanded] = useState(depth < 2);
  const [copiedNode, setCopiedNode] = useState(false);
  const expandable = isExpandable(value);
  const entries = expandable ? entriesOf(value) : [];
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  const comma = isLast ? null : <span className="dsh-json-punctuation">,</span>;

  function copyNode() {
    const serialized =
      typeof value === "string"
        ? value
        : (JSON.stringify(value, null, 2) ?? String(value));
    void copyText(serialized).then((ok) => {
      if (!ok) return;
      setCopiedNode(true);
      setTimeout(() => setCopiedNode(false), 1200);
    });
  }

  return (
    <li className="dsh-json-row">
      {expandable && entries.length > 0 && (
        <button
          type="button"
          className={`dsh-json-expander ${expanded ? "is-expanded" : ""}`}
          aria-expanded={expanded}
          aria-label={name ?? "root"}
          onClick={() => setExpanded((current) => !current)}
        />
      )}
      <span className="dsh-json-line">
        {name !== undefined && !isArrayItem && (
          <>
            {expandable && entries.length > 0 ? (
              <button
                type="button"
                className="dsh-json-property is-clickable"
                onClick={() => setExpanded((current) => !current)}
              >
                {JSON.stringify(name)}
              </button>
            ) : (
              <span className="dsh-json-property">{JSON.stringify(name)}</span>
            )}
            <span className="dsh-json-punctuation">: </span>
          </>
        )}
        {!expandable ? (
          <>
            <JsonPrimitive value={value} />
            {comma}
          </>
        ) : entries.length === 0 ? (
          <>
            <span className="dsh-json-punctuation">
              {open}
              {close}
            </span>
            {comma}
          </>
        ) : expanded ? (
          <>
            <span className="dsh-json-punctuation">{open}</span>
            <ul className="dsh-json-children">
              {entries.map(([key, child], idx) => (
                <JsonTreeNode
                  key={key}
                  name={key}
                  value={child}
                  isArrayItem={Array.isArray(value)}
                  depth={depth + 1}
                  isLast={idx === entries.length - 1}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                />
              ))}
            </ul>
            <span className="dsh-json-punctuation">{close}</span>
            {comma}
          </>
        ) : (
          <button
            type="button"
            className="dsh-json-collapsed"
            onClick={() => setExpanded(true)}
          >
            <JsonPreview value={value} />
            {comma}
          </button>
        )}
      </span>
      <span className="dsh-json-copy-slot">
        <button
          type="button"
          className="dsh-json-copy-btn"
          aria-label={copiedNode ? copiedLabel : copyLabel}
          title={copiedNode ? copiedLabel : copyLabel}
          onClick={copyNode}
        >
          {copiedNode ? <Check size={11} /> : <Copy size={11} />}
        </button>
      </span>
    </li>
  );
}

/** Copy preserves the recorded bytes; highlighting and wrapping are display-only. */
export function TrajectoryPayload({
  text,
  code = false,
}: {
  text: string;
  code?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [wrap, setWrap] = useState(true);
  const [treeView, setTreeView] = useState(false);
  const [copied, setCopied] = useState(false);
  const [html, setHtml] = useState("");
  const parsedJson = useMemo(
    () => (code ? null : parseJsonContainer(text)),
    [code, text],
  );
  const jsonTokens = useMemo(
    () => (code ? null : tokenizeJson(text)),
    [code, text],
  );

  useEffect(() => {
    let stopped = false;
    setHtml("");
    setCopied(false);
    setTreeView(false);
    if (code && text.length <= 100_000)
      void import("highlight.js/lib/common")
        .then(({ default: highlight }) => {
          const value = highlight.highlight(text, {
            language: "javascript",
            ignoreIllegals: true,
          }).value;
          if (!stopped)
            setHtml(
              DOMPurify.sanitize(value, {
                ALLOWED_TAGS: ["span"],
                ALLOWED_ATTR: ["class"],
              }),
            );
        })
        .catch(() => {
          /* Highlighting failure leaves exact source text visible. */
        });
    return () => {
      stopped = true;
    };
  }, [code, text]);

  const isZh = i18n.language?.toLowerCase().startsWith("zh");
  const treeLabel = isZh ? "JSON 树" : "Tree";

  return (
    <div className="trajectory-payload" data-wrap={wrap}>
      <div className="trajectory-payload-actions">
        {parsedJson !== null && (
          <button
            type="button"
            aria-pressed={treeView}
            onClick={() => setTreeView((current) => !current)}
          >
            {treeLabel}
          </button>
        )}
        {!treeView && (
          <button
            type="button"
            aria-pressed={wrap}
            onClick={() => setWrap(!wrap)}
          >
            <WrapText aria-hidden="true" />
            {t("trajectoryWrap")}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            void copyText(text).then(setCopied);
          }}
        >
          {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
          {t(copied ? "trajectoryCopied" : "trajectoryCopy")}
        </button>
      </div>
      {treeView && parsedJson !== null ? (
        <div className="dsh-json-tree">
          <ul className="dsh-json-container">
            <JsonTreeNode
              value={parsedJson}
              depth={0}
              copyLabel={t("trajectoryCopy")}
              copiedLabel={t("trajectoryCopied")}
            />
          </ul>
        </div>
      ) : (
        <pre>
          {html ? (
            // biome-ignore lint/security/noDangerouslySetInnerHtml: Source is escaped by highlight.js, then limited to sanitized spans/classes.
            <code dangerouslySetInnerHTML={{ __html: html }} />
          ) : jsonTokens ? (
            <code>
              {jsonTokens.map((token) =>
                token.kind === "plain" ? (
                  token.text
                ) : (
                  <span
                    key={`${token.kind}-${token.offset}`}
                    className={`dsh-json-${token.kind}`}
                  >
                    {token.text}
                  </span>
                ),
              )}
            </code>
          ) : (
            <code>{text}</code>
          )}
        </pre>
      )}
    </div>
  );
}
