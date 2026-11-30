import { invoke } from "@tauri-apps/api/core";
import { useStore } from "../../src/lib/store";
import type { Adf } from "./adf";

export interface Project {
  id: string;
  key: string;
  name: string;
}

export interface Person {
  accountId: string;
  displayName: string;
  avatar: string | null;
}

export interface Priority {
  id: string;
  name: string;
  iconUrl: string | null;
}

export interface Issue {
  key: string;
  summary: string;
  status: string;
  /** Jira's status category: `new`, `indeterminate` or `done`. */
  category: string | null;
  type: string | null;
  priority: Priority | null;
  assignee: Person | null;
}

export interface IssueDetail extends Issue {
  description: Adf | null;
  reporter: Person | null;
  created: string;
  updated: string;
  url: string;
}

export interface Comment {
  id: string;
  author: Person | null;
  body: Adf | null;
  created: string;
}

export interface Transition {
  id: string;
  name: string;
  to: string;
}

type Raw = Record<string, any>;

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The site as a bare host, as the settings may hold a full link. */
export const siteHost = (site: string) => site.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");

/** Whether site and e-mail are filled; the token is checked by the backend. */
export function configured(): boolean {
  const { jiraSite, jiraEmail } = useStore.getState().integrations;
  return !!jiraSite.trim() && !!jiraEmail.trim();
}

function call<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
  const { jiraSite, jiraEmail } = useStore.getState().integrations;
  return invoke<T>("jira_call", { method, path, body: body ?? null, site: jiraSite, email: jiraEmail });
}

const person = (u: Raw | null | undefined): Person | null =>
  u?.accountId ? { accountId: u.accountId, displayName: u.displayName ?? "?", avatar: u.avatarUrls?.["24x24"] ?? null } : null;

const priority = (p: Raw | null | undefined): Priority | null => (p?.id ? { id: p.id, name: p.name ?? "", iconUrl: p.iconUrl ?? null } : null);

function issue(raw: Raw): Issue {
  const f = raw.fields ?? {};
  return {
    key: raw.key,
    summary: f.summary ?? "",
    status: f.status?.name ?? "",
    category: f.status?.statusCategory?.key ?? null,
    type: f.issuetype?.name ?? null,
    priority: priority(f.priority),
    assignee: person(f.assignee),
  };
}

const LIST_FIELDS = ["summary", "status", "issuetype", "priority", "assignee"];

/** Escapes a value for a quoted JQL string. */
export const jqlString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export const api = {
  /** Every project the user can browse, by name. */
  projects: async (): Promise<Project[]> => {
    const out: Project[] = [];
    for (let start = 0; start < 1000; start += 50) {
      const page = await call<Raw>("GET", `/rest/api/3/project/search?orderBy=name&maxResults=50&startAt=${start}`);
      for (const p of page.values ?? []) out.push({ id: p.id, key: p.key, name: p.name });
      if (page.isLast !== false || !(page.values ?? []).length) break;
    }
    return out;
  },

  search: async (jql: string): Promise<Issue[]> => {
    const answer = await call<Raw>("POST", "/rest/api/3/search/jql", { jql, maxResults: 50, fields: LIST_FIELDS });
    return (answer.issues ?? []).map(issue);
  },

  issue: async (key: string): Promise<IssueDetail> => {
    const fields = [...LIST_FIELDS, "description", "reporter", "created", "updated"].join(",");
    const raw = await call<Raw>("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=${fields}`);
    const f = raw.fields ?? {};
    const host = siteHost(useStore.getState().integrations.jiraSite);
    return {
      ...issue(raw),
      description: f.description ?? null,
      reporter: person(f.reporter),
      created: f.created ?? "",
      updated: f.updated ?? "",
      url: `https://${host}/browse/${raw.key}`,
    };
  },

  comments: async (key: string): Promise<Comment[]> => {
    const answer = await call<Raw>("GET", `/rest/api/3/issue/${encodeURIComponent(key)}/comment?orderBy=created&maxResults=100`);
    return (answer.comments ?? []).map((c: Raw) => ({ id: c.id, author: person(c.author), body: c.body ?? null, created: c.created ?? "" }));
  },

  addComment: (key: string, body: Adf) => call<Raw>("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body }),

  transitions: async (key: string): Promise<Transition[]> => {
    const answer = await call<Raw>("GET", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`);
    return (answer.transitions ?? []).map((t: Raw) => ({ id: t.id, name: t.name, to: t.to?.name ?? t.name }));
  },

  transition: (key: string, id: string) =>
    call<null>("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { transition: { id } }),

  priorities: async (): Promise<Priority[]> => {
    const answer = await call<Raw>("GET", "/rest/api/3/priority/search?maxResults=100");
    return (answer.values ?? []).map(priority).filter((p: Priority | null): p is Priority => !!p);
  },

  setPriority: (key: string, id: string) =>
    call<null>("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}`, { fields: { priority: { id } } }),

  assignable: async (key: string, query: string): Promise<Person[]> => {
    const q = encodeURIComponent(query);
    const list = await call<Raw[]>("GET", `/rest/api/3/user/assignable/search?issueKey=${encodeURIComponent(key)}&query=${q}&maxResults=20`);
    return (list ?? []).map(person).filter((p): p is Person => !!p);
  },

  /** Null leaves the issue unassigned. */
  assign: (key: string, accountId: string | null) =>
    call<null>("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}/assignee`, { accountId }),
};
