import { Tooltip } from "@astryxdesign/core/Tooltip";
import DOMPurify from "dompurify";
import { WrapText } from "lucide-react";
import { useContext, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ArtifactPreview } from "../../../../protocol/artifacts.ts";
import { Markdown, WorkbarLinkContext } from "../../components/Markdown.tsx";
import type { WebClient } from "../../protocol/client.ts";
import DocumentPreview, { DataTable, HtmlFrame } from "./DocumentPreview.tsx";
import { MarkdownOutline } from "./MarkdownOutline.tsx";
import { parseDelimited } from "./preview-data.ts";

// Rich Markdown creates several DOM nodes per source line. Match the source
// highlighter's existing work budget while keeping all loaded text readable.
const RICH_MARKDOWN_MAX_CHARS = 100_000;

function splitHighlightedLines(html: string) {
  const rawLines = html.split("\n");
  const openTags: string[] = [];
  return rawLines.map((rawLine) => {
    const prefix = openTags.join("");
    const tokenRe = /<span\b[^>]*>|<\/span>/gu;
    for (const match of rawLine.matchAll(tokenRe)) {
      if (match[0] === "</span>") openTags.pop();
      else openTags.push(match[0]);
    }
    const suffix = "</span>".repeat(openTags.length);
    return `${prefix}${rawLine}${suffix}`;
  });
}

function SourcePreview({ text, name }: { text: string; name: string }) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? "en")
    .toLowerCase()
    .startsWith("zh");
  const [html, setHtml] = useState("");
  const [wrap, setWrap] = useState(false);
  useEffect(() => {
    let stopped = false;
    setHtml("");
    void import("highlight.js/lib/common")
      .then(({ default: highlight }) => {
        const extension = name.split(".").at(-1)?.toLowerCase() ?? "";
        const language =
          (
            {
              tsx: "typescript",
              jsx: "javascript",
              mjs: "javascript",
              cjs: "javascript",
              svg: "xml",
              html: "xml",
              yml: "yaml",
              md: "markdown",
              sh: "bash",
            } as Record<string, string>
          )[extension] ?? extension;
        // Highlighting is optional; avoid auto-detection and quadratic work on large inputs.
        if (
          stopped ||
          text.length > 100_000 ||
          !highlight.getLanguage(language)
        )
          return;
        const result = highlight.highlight(text, {
          language,
          ignoreIllegals: true,
        });
        setHtml(
          DOMPurify.sanitize(result.value, {
            ALLOWED_TAGS: ["span"],
            ALLOWED_ATTR: ["class"],
          }),
        );
      })
      .catch(() => undefined);
    return () => {
      stopped = true;
    };
  }, [text, name]);
  const lines = useMemo(
    () =>
      (html ? splitHighlightedLines(html) : text.split("\n")).map(
        (content, offset) => ({ lineNumber: offset + 1, content }),
      ),
    [html, text],
  );
  const wrapLabel = wrap
    ? isZh
      ? "取消自动换行"
      : "Unwrap lines"
    : t("wrapCode");
  return (
    <section
      className="file-code"
      data-wrap={wrap || undefined}
      aria-label="File preview content"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: Source text needs keyboard scrolling.
      tabIndex={0}
    >
      <div className="file-code-toolbar">
        <span className="file-code-lines-count">
          {lines.length} {isZh ? "行" : lines.length === 1 ? "line" : "lines"}
        </span>
        <Tooltip content={wrapLabel} placement="above">
          <button
            type="button"
            className="file-code-wrap-toggle"
            aria-label={wrapLabel}
            aria-pressed={wrap}
            onClick={() => setWrap((current) => !current)}
          >
            <WrapText aria-hidden="true" />
          </button>
        </Tooltip>
      </div>
      <pre className="file-code-pre">
        <code>
          {lines.map((entry) => (
            <span className="file-code-line" key={entry.lineNumber}>
              <span className="file-code-ln" aria-hidden="true">
                {entry.lineNumber}
              </span>
              {html ? (
                <span
                  className="file-code-text"
                  // biome-ignore lint/security/noDangerouslySetInnerHtml: Only sanitized highlighter spans/classes are admitted; source text is escaped by highlight.js.
                  dangerouslySetInnerHTML={{ __html: entry.content }}
                />
              ) : (
                <span className="file-code-text">{entry.content}</span>
              )}
            </span>
          ))}
        </code>
      </pre>
    </section>
  );
}

// An embedded preview releases its handle as soon as another tab is active.
// Anchor relative links to the host-provided directory before switching tabs.
// Keep the link's URI escaping intact for the host's normal access checks.
function workbarReference(
  { path, name }: ArtifactPreview["artifact"],
  reference: string,
) {
  try {
    if (/^(?:[a-z]:)?[\\/]/iu.test(decodeURIComponent(reference)))
      return reference;
  } catch {
    return reference;
  }
  return (
    encodeURI(path.slice(0, -name.length)) + reference.replace(/^\.\//u, "")
  );
}

export function FileContent({
  preview,
  client,
  source = false,
  embedded = false,
}: {
  preview: ArtifactPreview;
  client: WebClient;
  source?: boolean;
  embedded?: boolean;
}) {
  const openInWorkbar = useContext(WorkbarLinkContext);
  const { t } = useTranslation();
  const { name } = preview.artifact;
  const extension = name.split(".").at(-1)?.toLowerCase() ?? "";
  const text = preview.text;
  const visualText = hasVisualFilePreview(name);
  const markdown = ["md", "markdown"].includes(extension);
  const largeMarkdown =
    markdown && (text?.length ?? 0) > RICH_MARKDOWN_MAX_CHARS;
  const table = useMemo(
    () =>
      ["csv", "tsv"].includes(extension)
        ? parseDelimited(text ?? "", extension === "tsv" ? "\t" : ",")
        : null,
    [text, extension],
  );
  if (["pdf", "docx", "xlsx", "pptx"].includes(extension))
    return <DocumentPreview artifact={preview.artifact} client={client} />;
  if (text === undefined) return <p>{t("artifactUnsupported")}</p>;
  return (
    <>
      {largeMarkdown && !source && (
        <p role="status">{t("filesLargeMarkdownSource")}</p>
      )}
      {source || !visualText || largeMarkdown ? (
        <SourcePreview text={text} name={name} />
      ) : markdown ? (
        <MarkdownOutline text={text}>
          <Markdown
            filePreview
            onOpenInWorkbar={
              embedded && openInWorkbar
                ? (reference) =>
                    openInWorkbar(workbarReference(preview.artifact, reference))
                : undefined
            }
          >
            {text}
          </Markdown>
        </MarkdownOutline>
      ) : table ? (
        <DataTable table={table} />
      ) : (
        <HtmlFrame html={text} name={name} />
      )}
    </>
  );
}

export function hasVisualFilePreview(name: string) {
  return /\.(?:md|markdown|html?|svg|csv|tsv)$/iu.test(name);
}
