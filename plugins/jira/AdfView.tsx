import type { ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Adf } from "./adf";

export const openLink = (url: string) => void invoke("link_open", { target: url }).catch(() => {});

function marked(text: string, marks: Adf["marks"], key: number): ReactNode {
  let out: ReactNode = text;
  for (const m of marks ?? []) {
    if (m.type === "strong") out = <strong>{out}</strong>;
    else if (m.type === "em") out = <em>{out}</em>;
    else if (m.type === "code") out = <code>{out}</code>;
    else if (m.type === "strike") out = <s>{out}</s>;
    else if (m.type === "link" && typeof m.attrs?.href === "string") {
      const href = m.attrs.href;
      out = (
        <a href={href} onClick={(e) => (e.preventDefault(), openLink(href))}>
          {out}
        </a>
      );
    }
  }
  return <span key={key}>{out}</span>;
}

function nodes(list: Adf[] | undefined): ReactNode[] {
  return (list ?? []).map((n, i) => node(n, i));
}

function node(n: Adf, key: number): ReactNode {
  switch (n.type) {
    case "doc":
      return <div key={key}>{nodes(n.content)}</div>;
    case "text":
      return marked(n.text ?? "", n.marks, key);
    case "hardBreak":
      return <br key={key} />;
    case "paragraph":
      return <p key={key}>{nodes(n.content)}</p>;
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(n.attrs?.level ?? 3)));
      const Tag = `h${Math.min(6, level + 2)}` as "h3";
      return <Tag key={key}>{nodes(n.content)}</Tag>;
    }
    case "bulletList":
      return <ul key={key}>{nodes(n.content)}</ul>;
    case "orderedList":
      return <ol key={key}>{nodes(n.content)}</ol>;
    case "taskList":
      return <ul key={key}>{nodes(n.content)}</ul>;
    case "listItem":
      return <li key={key}>{nodes(n.content)}</li>;
    case "taskItem":
      return (
        <li key={key}>
          {n.attrs?.state === "DONE" ? "☑ " : "☐ "}
          {nodes(n.content)}
        </li>
      );
    case "codeBlock":
      return (
        <pre key={key}>
          <code>{(n.content ?? []).map((c) => c.text ?? "").join("")}</code>
        </pre>
      );
    case "blockquote":
      return <blockquote key={key}>{nodes(n.content)}</blockquote>;
    case "panel":
      return (
        <div key={key} className="jira-adf-panel">
          {nodes(n.content)}
        </div>
      );
    case "rule":
      return <hr key={key} />;
    case "mention":
      return (
        <span key={key} className="jira-mention">
          {String(n.attrs?.text ?? "@?")}
        </span>
      );
    case "emoji":
      return <span key={key}>{String(n.attrs?.text ?? n.attrs?.shortName ?? "")}</span>;
    case "inlineCard":
    case "blockCard":
    case "embedCard": {
      const url = String(n.attrs?.url ?? "");
      return url ? (
        <a key={key} href={url} onClick={(e) => (e.preventDefault(), openLink(url))}>
          {url}
        </a>
      ) : null;
    }
    case "status":
      return (
        <span key={key} className="jira-chip">
          {String(n.attrs?.text ?? "")}
        </span>
      );
    case "date":
      return <span key={key}>{n.attrs?.timestamp ? new Date(Number(n.attrs.timestamp)).toLocaleDateString() : ""}</span>;
    case "mediaSingle":
    case "mediaGroup":
    case "media":
      return (
        <p key={key} className="hint">
          [anexo: abra a issue no Jira para ver]
        </p>
      );
    case "table":
      return (
        <table key={key} className="jira-table">
          <tbody>{nodes(n.content)}</tbody>
        </table>
      );
    case "tableRow":
      return <tr key={key}>{nodes(n.content)}</tr>;
    case "tableHeader":
      return <th key={key}>{nodes(n.content)}</th>;
    case "tableCell":
      return <td key={key}>{nodes(n.content)}</td>;
    default:
      return n.content ? <span key={key}>{nodes(n.content)}</span> : n.text ? <span key={key}>{n.text}</span> : null;
  }
}

/** Jira rich text, drawn with the app's styles. Images and attachments stay in Jira. */
export function AdfView({ doc, empty }: { doc: Adf | null; empty: string }) {
  if (!doc?.content?.length) return <p className="hint">{empty}</p>;
  return <div className="jira-adf">{nodes(doc.content)}</div>;
}
