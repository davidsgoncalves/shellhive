import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { api, errorText, jqlString, type Issue, type Project } from "./api";

const PLUGIN_ID = "jira";

/** A worktree started from an issue, so the issue can point back to it. */
export interface IssueWork {
  key: string;
  branch: string;
  roots: string[];
  at: number;
}

interface Stored {
  project?: string | null;
  mine?: boolean;
  work?: IssueWork[];
}

const KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/i;
const JQL_RE = /[=~]|\border\s+by\b/i;

/** The JQL the list runs for what is typed in the search. */
export function listQuery(query: string, project: string | null, mine: boolean): string | null {
  const q = query.trim();
  // A key or a JQL is explicit and runs across every project.
  if (KEY_RE.test(q)) return `key = ${q.toUpperCase()}`;
  if (JQL_RE.test(q)) return q;
  if (!project) return null;
  const parts = [`project = ${jqlString(project)}`];
  if (mine) parts.push("assignee = currentUser()");
  if (q) parts.push(`text ~ ${jqlString(q)}`);
  else parts.push("statusCategory != Done");
  return `${parts.join(" AND ")} ORDER BY updated DESC`;
}

interface JiraStore {
  loaded: boolean;
  project: string | null;
  mine: boolean;
  work: IssueWork[];
  projects: Project[] | null;
  projectsError: string | null;
  query: string;
  issues: Issue[] | null;
  searching: boolean;
  error: string | null;
  /** The issue open over each tab's terminal. */
  open: Record<string, string>;
  load: () => Promise<void>;
  loadProjects: () => Promise<void>;
  setProject: (key: string | null) => void;
  setMine: (mine: boolean) => void;
  setQuery: (q: string) => void;
  search: () => Promise<void>;
  show: (tabId: string, key: string) => void;
  hide: (tabId: string) => void;
  addWork: (w: IssueWork) => void;
  /** Forgets a worktree that no longer exists. */
  dropRoot: (root: string) => void;
}

export const useJira = create<JiraStore>()((set, get) => {
  let loading: Promise<void> | null = null;
  let searchId = 0;
  const save = () => {
    const { project, mine, work } = get();
    void invoke("plugin_storage_set", { id: PLUGIN_ID, value: { project, mine, work } }).catch((err) =>
      console.error("jira plugin save failed", err),
    );
  };
  return {
    loaded: false,
    project: null,
    mine: true,
    work: [],
    projects: null,
    projectsError: null,
    query: "",
    issues: null,
    searching: false,
    error: null,
    open: {},
    load: () =>
      (loading ??= invoke<Stored | null>("plugin_storage_get", { id: PLUGIN_ID })
        .then((s) =>
          set({
            project: typeof s?.project === "string" ? s.project : null,
            mine: s?.mine !== false,
            work: Array.isArray(s?.work) ? s.work : [],
            loaded: true,
          }),
        )
        .catch(() => set({ loaded: true }))),
    loadProjects: async () => {
      set({ projectsError: null });
      try {
        set({ projects: await api.projects() });
      } catch (err) {
        set({ projectsError: errorText(err) });
      }
    },
    setProject: (project) => {
      set({ project, issues: null });
      save();
      void get().search();
    },
    setMine: (mine) => {
      set({ mine });
      save();
      void get().search();
    },
    setQuery: (query) => set({ query }),
    search: async () => {
      const { query, project, mine } = get();
      const jql = listQuery(query, project, mine);
      if (!jql) return set({ issues: null, error: null });
      const id = ++searchId;
      set({ searching: true, error: null });
      try {
        const issues = await api.search(jql);
        if (id === searchId) set({ issues, searching: false });
      } catch (err) {
        if (id === searchId) set({ error: errorText(err), searching: false });
      }
    },
    show: (tabId, key) => set((s) => ({ open: { ...s.open, [tabId]: key } })),
    hide: (tabId) =>
      set((s) => {
        const { [tabId]: _gone, ...open } = s.open;
        return { open };
      }),
    addWork: (w) => {
      set((s) => ({ work: [w, ...s.work.filter((x) => !(x.key === w.key && x.branch === w.branch))] }));
      save();
    },
    dropRoot: (root) => {
      set((s) => ({
        work: s.work.map((w) => ({ ...w, roots: w.roots.filter((r) => r !== root) })).filter((w) => w.roots.length > 0),
      }));
      save();
    },
  };
});
