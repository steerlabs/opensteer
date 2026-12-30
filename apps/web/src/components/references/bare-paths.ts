import { barePaths, inlineCodePath } from "@opensteer/shared/barePaths";
import type { repairStrong } from "@opensteer/shared/markdown";

type MarkdownTree = Parameters<typeof repairStrong>[0];
type MarkdownNode = MarkdownTree | MarkdownTree["children"][number];

/**
 * Makes a link of a file's whole path that an agent left in its words or in inline code, so it opens
 * like one the agent linked. A block of code keeps every word. While words still arrive, the last
 * one may be half a name, so it waits.
 */
export function remarkBarePaths({ streaming = false }: { readonly streaming?: boolean } = {}) {
  return (tree: MarkdownTree) => {
    const end = streaming ? tree.position?.end.offset : undefined;
    visit(tree, end);
  };
}

function visit(node: MarkdownNode, end: number | undefined): void {
  if (!("children" in node) || node.type === "link" || node.type === "linkReference") return;
  node.children = node.children.flatMap((child): MarkdownNode[] => {
    if (child.type === "inlineCode") {
      const path =
        child.position?.start.line === child.position?.end.line
          ? inlineCodePath(child.value)
          : null;
      return path ? [{ type: "link", url: path.href, children: [child] }] : [child];
    }
    if (child.type !== "text") {
      visit(child, end);
      return [child];
    }
    const { value } = child;
    const arriving = end !== undefined && child.position?.end.offset === end;
    const parts: MarkdownNode[] = [];
    let from = 0;
    for (const path of barePaths(value)) {
      if (arriving && path.end === value.length) continue;
      if (path.start > from) parts.push({ type: "text", value: value.slice(from, path.start) });
      const words = value.slice(path.start, path.end);
      parts.push({ type: "link", url: path.href, children: [{ type: "text", value: words }] });
      from = path.end;
    }
    if (from === 0) return [child];
    if (from < value.length) parts.push({ type: "text", value: value.slice(from) });
    return parts;
  }) as typeof node.children;
}
