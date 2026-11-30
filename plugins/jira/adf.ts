/** A node of the Atlassian Document Format, Jira's rich text. */
export interface Adf {
  type: string;
  text?: string;
  attrs?: Record<string, any>;
  marks?: { type: string; attrs?: Record<string, any> }[];
  content?: Adf[];
  /** Only on the root `doc`. */
  version?: number;
}

const BLOCKS = new Set(["paragraph", "heading", "codeBlock", "blockquote", "panel", "rule", "mediaSingle", "mediaGroup", "table", "tableRow"]);

/** Plain text of a document, one line per block, for the agent's prompt. */
export function toText(node: Adf | null | undefined, depth = 0): string {
  if (!node) return "";
  switch (node.type) {
    case "text":
      return node.text ?? "";
    case "hardBreak":
      return "\n";
    case "mention":
      return String(node.attrs?.text ?? "@?");
    case "emoji":
      return String(node.attrs?.text ?? node.attrs?.shortName ?? "");
    case "inlineCard":
    case "blockCard":
      return String(node.attrs?.url ?? "");
    case "rule":
      return "---";
    case "media":
    case "mediaSingle":
    case "mediaGroup":
      return "[anexo]";
    case "bulletList":
    case "orderedList":
      return (node.content ?? [])
        .map((item, i) => `${"  ".repeat(depth)}${node.type === "bulletList" ? "-" : `${i + 1}.`} ${toText(item, depth + 1).trim()}`)
        .join("\n");
    case "listItem":
      return (node.content ?? []).map((c) => toText(c, depth)).join("\n");
    case "codeBlock":
      return `\`\`\`\n${(node.content ?? []).map((c) => toText(c)).join("")}\n\`\`\``;
    case "heading":
      return `${"#".repeat(Number(node.attrs?.level ?? 1))} ${(node.content ?? []).map((c) => toText(c)).join("")}`;
    case "tableRow":
      return (node.content ?? []).map((c) => toText(c).replace(/\n+/g, " ").trim()).join(" | ");
    default: {
      const parts = (node.content ?? []).map((c) => toText(c, depth));
      const block = (node.content ?? []).some((c) => BLOCKS.has(c.type) || c.type.endsWith("List"));
      return parts.join(block ? "\n\n" : "").replace(/\n{3,}/g, "\n\n");
    }
  }
}

/** A document from plain text: one paragraph per blank-line block, line breaks kept. */
export function fromText(text: string): Adf {
  const paragraphs = text
    .trim()
    .split(/\n\s*\n/)
    .map((block) => {
      const lines = block.split("\n");
      const content: Adf[] = [];
      lines.forEach((line, i) => {
        if (i > 0) content.push({ type: "hardBreak" });
        if (line) content.push({ type: "text", text: line });
      });
      return { type: "paragraph", content };
    });
  return { type: "doc", version: 1, content: paragraphs };
}
