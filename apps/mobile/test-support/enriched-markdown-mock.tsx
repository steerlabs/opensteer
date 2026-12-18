import { markdownSourceTree } from "@opensteer/shared/markdownParser";
import type { Code, PhrasingContent, RootContent } from "mdast";
import { useEffect, type ReactNode } from "react";
import type {
  EnrichedMarkdownTextProps,
  MarkdownLinkOccurrence,
} from "react-native-enriched-markdown";

function plainWords(nodes: readonly PhrasingContent[]): string {
  return nodes
    .map((node) =>
      "value" in node && typeof node.value === "string"
        ? node.value
        : node.type === "image"
          ? (node.alt ?? "")
          : "children" in node
            ? plainWords(node.children as readonly PhrasingContent[])
            : "",
    )
    .join("");
}

function collectLinks(nodes: readonly RootContent[], out: MarkdownLinkOccurrence[]): void {
  const walkPhrasing = (children: readonly PhrasingContent[]): void => {
    for (const child of children) {
      if (child.type === "link") {
        out.push({ label: plainWords(child.children), title: child.title ?? "", url: child.url });
      }
      if ("children" in child) walkPhrasing(child.children as readonly PhrasingContent[]);
    }
  };
  for (const node of nodes) {
    if (node.type === "paragraph" || node.type === "heading") walkPhrasing(node.children);
    else if (node.type === "blockquote") collectLinks(node.children, out);
    else if (node.type === "list") {
      for (const item of node.children) collectLinks(item.children, out);
    } else if (node.type === "table") {
      for (const row of node.children) {
        for (const cell of row.children) walkPhrasing(cell.children);
      }
    }
  }
}

function matchVariant(
  url: string,
  variants:
    | (EnrichedMarkdownTextProps["markdownStyle"] extends infer S
        ? S extends { linkVariants?: infer V }
          ? V
          : never
        : never)
    | undefined,
) {
  if (!variants) return undefined;
  for (const [pattern, style] of Object.entries(variants)) {
    if (new RegExp(pattern).test(url)) return style;
  }
  return undefined;
}

function matchContextMenu(url: string, menus: EnrichedMarkdownTextProps["linkContextMenuItems"]) {
  if (!menus) return undefined;
  for (const [pattern, items] of Object.entries(menus)) {
    if (new RegExp(pattern).test(url)) return items;
  }
  return undefined;
}

/** Whether a fence's closing line has not streamed in yet, as the native block's `pending`. */
function fenceOpen(node: Code, markdown: string, streaming: boolean): boolean {
  return (
    streaming &&
    node.position?.end.offset === markdown.length &&
    !/\n[ \t]*(?:`{3,}|~{3,})[ \t]*$/u.test(markdown)
  );
}

/**
 * The library's own code block (`ENRMCodeBlockContainerView`, `CodeBlockContainerView.kt`): a
 * header with the language, a wrap toggle where `enableCodeBlockWrapToggle` asks for one, and a
 * copy button no prop removes, held back until the fence closes; then the code. Long-pressed, it
 * offers its copies unless `enableBlockContextMenu` is off. It writes the clipboard itself before
 * it says so through `onCopyPress`.
 */
function NativeCodeBlock(props: {
  readonly markdown: EnrichedMarkdownTextProps;
  readonly node: Code;
  readonly pending: boolean;
}): ReactNode {
  const { markdown, node, pending } = props;
  const language = node.lang ?? "";
  return (
    <div
      data-background={String(markdown.markdownStyle?.codeBlock?.backgroundColor)}
      data-language={language}
      data-menu={String(markdown.enableBlockContextMenu !== false && !pending)}
      data-native-code="true"
    >
      {markdown.enableCodeBlockWrapToggle === false ? null : (
        <button aria-label="Wrap lines" type="button" />
      )}
      <button
        aria-label="Copy"
        disabled={pending}
        onClick={() => markdown.onCopyPress?.({ code: node.value, language })}
        type="button"
      />
      <pre>{node.value}</pre>
    </div>
  );
}

/**
 * DOM stand-in for native `EnrichedMarkdownText` in Vitest happy-dom tests.
 * Uses plain CommonMark/GFM parsing (`markdownSourceTree`, without legacy
 * `repairStrong` or `personMarkdownTree` transforms) to exercise Opensteer's
 * `prepareMarkdown`, `renderers`, `onLinksChange`, `linkPillContent`,
 * `linkVariants`, `linkContextMenuItems`, `onLinkPress`, `onLinkLongPress`, `onCopyPress`,
 * and native configuration props (`streaming`, `flavor`, `md4cFlags`).
 */
export function MockEnrichedMarkdownText(props: EnrichedMarkdownTextProps): ReactNode {
  const markdown = props.markdown ?? "";
  const tree = markdownSourceTree(markdown);

  const occurrences: MarkdownLinkOccurrence[] = [];
  collectLinks(tree.children, occurrences);
  const occurrenceKey = occurrences.map((item) => `${item.url}\0${item.label}`).join("\n");

  useEffect(() => {
    props.onLinksChange?.(occurrences);
  }, [occurrenceKey]);

  const renderPhrasing = (nodes: readonly PhrasingContent[]): ReactNode =>
    nodes.map((node, index) => {
      switch (node.type) {
        case "text":
          return node.value.replaceAll("\n", " ");
        case "strong":
          return <strong key={index}>{renderPhrasing(node.children)}</strong>;
        case "emphasis":
          return <em key={index}>{renderPhrasing(node.children)}</em>;
        case "delete":
          return <del key={index}>{renderPhrasing(node.children)}</del>;
        case "inlineCode":
          return <code key={index}>{node.value}</code>;
        case "break":
          return "\n";
        case "html":
          return node.value;
        case "image": {
          const custom = props.renderers?.image?.({
            altText: node.alt ?? "",
            id: `img-${index}`,
            kind: "image",
            occurrenceId: `occ-${index}`,
            placement: "root",
            title: node.title ?? "",
            url: node.url,
          });
          return custom ?? <span key={index}>{node.alt || node.url}</span>;
        }
        case "link": {
          const pill = props.linkPillContent?.[node.url];
          const variant = matchVariant(node.url, props.markdownStyle?.linkVariants);
          const menuItems = matchContextMenu(node.url, props.linkContextMenuItems);
          const label = pill?.label ?? plainWords(node.children);
          return (
            <span
              key={index}
              aria-label={label}
              data-href={node.url}
              data-menu={menuItems?.map((item) => item.text).join(",")}
              data-pill={variant?.pill ? "true" : undefined}
              data-pill-color={typeof variant?.color === "string" ? variant.color : undefined}
              data-pill-icon={pill?.iconUri}
              data-role="link"
              onClick={() => props.onLinkPress?.({ url: node.url })}
              onContextMenu={(event) => {
                event.preventDefault();
                props.onLinkLongPress?.({ url: node.url });
              }}
            >
              {pill?.label ?? renderPhrasing(node.children)}
            </span>
          );
        }
        default:
          return null;
      }
    });

  const renderBlocks = (nodes: readonly RootContent[]): ReactNode =>
    nodes.map((node, index) => {
      switch (node.type) {
        case "paragraph":
          if (node.children.length === 1 && node.children[0]?.type === "image") {
            const img = node.children[0];
            const custom = props.renderers?.image?.({
              altText: img.alt ?? "",
              id: `img-${index}`,
              kind: "image",
              occurrenceId: `occ-${index}`,
              placement: "root",
              title: img.title ?? "",
              url: img.url,
            });
            return <div key={index}>{custom ?? (img.alt || img.url)}</div>;
          }
          return <p key={index}>{renderPhrasing(node.children)}</p>;
        case "heading":
          return (
            <div key={index} data-role="header">
              {renderPhrasing(node.children)}
            </div>
          );
        case "blockquote":
          return <blockquote key={index}>{renderBlocks(node.children)}</blockquote>;
        case "list":
          return (
            <div key={index}>
              {node.children.map((item, itemIndex) => (
                <div key={itemIndex}>
                  <span>
                    {item.checked !== null && item.checked !== undefined
                      ? item.checked
                        ? "[x]"
                        : "[ ]"
                      : node.ordered
                        ? `${(node.start ?? 1) + itemIndex}.`
                        : "•"}
                  </span>
                  {renderBlocks(item.children)}
                </div>
              ))}
            </div>
          );
        case "code": {
          const pending = fenceOpen(node, markdown, props.streaming === true);
          const custom = props.renderers?.code?.({
            code: node.value,
            id: `code-${index}`,
            isComplete: !pending,
            kind: "code",
            language: node.lang ?? "",
            placement: "root",
          });
          return (
            <div key={index}>
              {custom ?? <NativeCodeBlock markdown={props} node={node} pending={pending} />}
            </div>
          );
        }
        case "table":
          return (
            <table key={index}>
              <tbody>
                {node.children.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.children.map((cell, cellIndex) => (
                      <td key={cellIndex}>{renderPhrasing(cell.children)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          );
        case "thematicBreak":
          return <hr key={index} />;
        case "html":
          return <div key={index}>{node.value}</div>;
        default:
          return null;
      }
    });

  return (
    <div
      data-block-menu={String(props.enableBlockContextMenu !== false)}
      data-enriched-markdown="true"
      data-flavor={props.flavor}
      data-hard-soft-breaks={props.md4cFlags?.hardSoftBreaks ? "true" : "false"}
      data-markdown={markdown}
      data-paragraph-color={
        typeof props.markdownStyle?.paragraph?.color === "string"
          ? props.markdownStyle.paragraph.color
          : undefined
      }
      data-paragraph-size={
        typeof props.markdownStyle?.paragraph?.fontSize === "number"
          ? String(props.markdownStyle.paragraph.fontSize)
          : undefined
      }
      data-selectable={props.selectable === true ? "true" : undefined}
      data-selection-color={
        typeof props.selectionColor === "string" ? props.selectionColor : undefined
      }
      data-selection-handle-color={
        typeof props.selectionHandleColor === "string" ? props.selectionHandleColor : undefined
      }
      data-streaming={props.streaming === true ? "true" : "false"}
      data-streaming-config={
        props.streamingConfig ? JSON.stringify(props.streamingConfig) : undefined
      }
    >
      {renderBlocks(tree.children)}
    </div>
  );
}
