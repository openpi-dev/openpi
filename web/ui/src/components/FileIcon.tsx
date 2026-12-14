import {
  CodeXml,
  File,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  Image,
  Link,
  Sheet,
} from "lucide-react";
import type { WorkspaceFileEntry } from "../../../protocol/artifacts.ts";

function fileCategory(name: string) {
  if (/\.(?:md|markdown)$/iu.test(name)) return "markdown";
  if (/\.(?:csv|tsv|xlsx?)$/iu.test(name)) return "sheet";
  if (/\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/iu.test(name)) return "image";
  if (/\.(?:pdf|docx?|pptx?)$/iu.test(name)) return "document";
  if (
    /\.(?:[cm]?[jt]sx?|json[5cl]?|html?|s?css|sass|less|vue|svelte|pyi?|rs|go|sh|bash|zsh|ya?ml|toml|xml|java|kt|c|cpp|cc|h|hpp|cs|rb|php|swift|sql)$/iu.test(
      name,
    )
  )
    return "code";
  return "file";
}

const treeIcons = {
  code: FileCode2,
  document: FileText,
  file: File,
  image: FileImage,
  markdown: FileText,
  sheet: Sheet,
  folder: Folder,
  link: Link,
};

export function FileIcon({
  name,
  kind = "file",
  expanded = false,
}: {
  name: string;
  kind?: WorkspaceFileEntry["kind"];
  expanded?: boolean;
}) {
  const category =
    kind === "directory"
      ? "folder"
      : kind === "symlink"
        ? "link"
        : fileCategory(name);
  const Icon =
    category === "folder" && expanded ? FolderOpen : treeIcons[category];
  return (
    <Icon className={`file-icon file-icon-${category}`} aria-hidden="true" />
  );
}

const linkIcons = {
  code: CodeXml,
  document: FileText,
  file: File,
  image: Image,
  markdown: File,
  sheet: FileText,
};

export function FileLinkIcon({
  path,
  className,
}: {
  path: string;
  className?: string;
}) {
  const Icon =
    linkIcons[fileCategory(path.replace(/(?:[?#].*|:\d+(?::\d+)?)$/u, ""))];
  return <Icon className={className} aria-hidden="true" strokeWidth={1.6} />;
}
