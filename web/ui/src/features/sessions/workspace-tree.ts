interface Workspace {
  path: string;
}

export interface WorkspaceTreeNode<T extends Workspace> {
  path: string;
  group: T;
  children: WorkspaceTreeNode<T>[];
}

function folder(path: string) {
  // A backslash in a POSIX name is a literal character.
  const windows = /^(?:[A-Za-z]:[/\\]|\\\\)/u.test(path);
  return (windows ? path.replaceAll("\\", "/") : path).replace(/\/+$/u, "");
}

export function isWorkspaceAncestor(parent: string, child: string) {
  return folder(child).startsWith(`${folder(parent)}/`);
}

/** Keep the sidebar's ordering, nesting only underneath registered workspaces. */
export function buildWorkspaceTree<T extends Workspace>(groups: readonly T[]) {
  const nodes: WorkspaceTreeNode<T>[] = groups.map((group) => ({
    path: group.path,
    group,
    children: [],
  }));
  const registered = new Map(nodes.map((node) => [folder(node.path), node]));
  const roots: WorkspaceTreeNode<T>[] = [];
  for (const node of nodes) {
    const path = folder(node.path);
    let parent: WorkspaceTreeNode<T> | undefined;
    for (
      let i = path.lastIndexOf("/");
      i >= 0;
      i = path.lastIndexOf("/", i - 1)
    ) {
      parent = registered.get(path.slice(0, i));
      if (parent || i === 0) break;
    }
    (parent?.children ?? roots).push(node);
  }
  return roots;
}
