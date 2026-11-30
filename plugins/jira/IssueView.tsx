import { useCallback, useEffect, useState } from "react";
import type { PaneRect } from "../../src/lib/plugins";
import { useStore } from "../../src/lib/store";
import { api as git, baseName } from "../git/api";
import { fromText } from "./adf";
import { AdfView, openLink } from "./AdfView";
import { api, errorText, type Comment, type IssueDetail, type Person, type Priority, type Transition } from "./api";
import { useJira } from "./state";
import { StartWorkDialog } from "./StartWork";

const when = (iso: string) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }) : "");

/** Priorities change rarely; one load serves every issue. */
let priorities: Promise<Priority[]> | null = null;

function AssigneePicker({ issueKey, current, onPicked }: { issueKey: string; current: Person | null; onPicked: () => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [people, setPeople] = useState<Person[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => {
      api.assignable(issueKey, query).then(setPeople, (err) => setError(errorText(err)));
    }, 250);
    return () => clearTimeout(timer);
  }, [open, query, issueKey]);

  const pick = async (accountId: string | null) => {
    setError(null);
    try {
      await api.assign(issueKey, accountId);
      setOpen(false);
      onPicked();
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <span className="jira-picker">
      <button className="ghost" onClick={() => setOpen((o) => !o)}>
        {current?.displayName ?? "Sem responsável"}
      </button>
      {open && (
        <div className="jira-pop">
          <input autoFocus placeholder="Buscar pessoa" value={query} onChange={(e) => setQuery(e.target.value)} />
          <ul>
            <li>
              <button className="jira-pop-item" onClick={() => void pick(null)}>
                Sem responsável
              </button>
            </li>
            {(people ?? []).map((p) => (
              <li key={p.accountId}>
                <button className="jira-pop-item" onClick={() => void pick(p.accountId)}>
                  {p.displayName}
                </button>
              </li>
            ))}
          </ul>
          {people === null && !error && <p className="hint">Carregando…</p>}
          {error && <p className="error">{error}</p>}
        </div>
      )}
    </span>
  );
}

function CommentBox({ issueKey, onSent }: { issueKey: string; onSent: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.addComment(issueKey, fromText(text));
      setText("");
      onSent();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="jira-comment-box">
      <textarea
        rows={3}
        placeholder="Comentar (⌘↩ envia)"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && void send()}
      />
      <div className="jira-row">
        {error && <span className="error">{error}</span>}
        <span className="jira-spacer" />
        <button className="ghost" disabled={busy || !text.trim()} onClick={() => void send()}>
          {busy ? "Enviando…" : "Comentar"}
        </button>
      </div>
    </div>
  );
}

/** Worktrees started from this issue, each with a way back to it. */
function IssueWorktrees({ issueKey, nearTabId }: { issueKey: string; nearTabId: string }) {
  const work = useJira((s) => s.work.filter((w) => w.key === issueKey));
  const [exists, setExists] = useState<Record<string, boolean>>({});
  const roots = work.flatMap((w) => w.roots);
  const rootsKey = roots.join("\n");
  useEffect(() => {
    for (const root of roots)
      void git.worktreeCheck(root).then((c) => {
        if (!c.exists) useJira.getState().dropRoot(root);
        setExists((e) => ({ ...e, [root]: c.exists }));
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootsKey]);
  const live = roots.filter((r) => exists[r] !== false);
  if (!live.length) return null;
  const openTab = (root: string) => {
    const s = useStore.getState();
    const groupId = s.tabs.find((t) => t.id === nearTabId)?.groupId ?? s.groups[0]?.id;
    if (groupId) s.addTab(groupId, { cwd: root, title: issueKey, customTitle: true });
  };
  return (
    <ul className="jira-work">
      {live.map((root) => (
        <li key={root}>
          <span className="hint">
            Worktree {baseName(root)} · {root}
          </span>
          <button className="ghost" onClick={() => openTab(root)}>
            Abrir aba
          </button>
        </li>
      ))}
    </ul>
  );
}

/** An issue in place of a tab's terminal: details, comments and edits. */
export function IssueView({ tabId, issueKey, rect }: { tabId: string; issueKey: string; rect: PaneRect | null }) {
  const hide = useJira((s) => s.hide);
  const [issue, setIssue] = useState<IssueDetail | null>(null);
  const [comments, setComments] = useState<Comment[] | null>(null);
  const [transitions, setTransitions] = useState<Transition[]>([]);
  const [prios, setPrios] = useState<Priority[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const [detail, list, moves] = await Promise.all([api.issue(issueKey), api.comments(issueKey), api.transitions(issueKey)]);
      setIssue(detail);
      setComments(list);
      setTransitions(moves);
    } catch (err) {
      setError(errorText(err));
    }
  }, [issueKey]);

  useEffect(() => {
    setIssue(null);
    setComments(null);
    void reload();
    (priorities ??= api.priorities().catch(() => ((priorities = null), []))).then(setPrios);
  }, [reload]);

  /** Runs an edit, then reloads the issue and the list behind it. */
  const act = async (edit: () => Promise<unknown>) => {
    setActionError(null);
    try {
      await edit();
    } catch (err) {
      setActionError(errorText(err));
    }
    await reload();
    void useJira.getState().search();
  };

  return (
    <div
      className="jira-view"
      tabIndex={-1}
      style={rect ? { ...rect } : { display: "none" }}
      onKeyDown={(e) => {
        const tag = (e.target as HTMLElement).tagName;
        if (e.key === "Escape" && !starting && tag !== "INPUT" && tag !== "TEXTAREA") hide(tabId);
      }}
    >
      <header className="jira-head">
        <button className="jira-key" title="Abrir no Jira" onClick={() => issue && openLink(issue.url)}>
          {issueKey}
        </button>
        <span className="jira-title">{issue?.summary ?? ""}</span>
        <button className="icon-btn" title="Recarregar" onClick={() => void reload()}>
          ↻
        </button>
        <button className="icon-btn" title="Fechar (Esc)" onClick={() => hide(tabId)}>
          ×
        </button>
      </header>
      {error && <p className="jira-banner error">{error}</p>}
      {issue && (
        <div className="jira-scroll">
          <div className="jira-meta">
            <label>
              <span>Status</span>
              <select
                className="jira-select"
                value=""
                onChange={(e) => {
                  const id = e.target.value;
                  if (id) void act(() => api.transition(issueKey, id));
                }}
              >
                <option value="">{issue.status}</option>
                {transitions
                  .filter((t) => t.to !== issue.status)
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name === t.to ? `→ ${t.to}` : `${t.name} → ${t.to}`}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              <span>Prioridade</span>
              <select
                className="jira-select"
                value={issue.priority?.id ?? ""}
                onChange={(e) => {
                  const id = e.target.value;
                  if (id) void act(() => api.setPriority(issueKey, id));
                }}
              >
                {!issue.priority && <option value="">Nenhuma</option>}
                {issue.priority && !prios.some((p) => p.id === issue.priority!.id) && (
                  <option value={issue.priority.id}>{issue.priority.name}</option>
                )}
                {prios.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Responsável</span>
              <AssigneePicker issueKey={issueKey} current={issue.assignee} onPicked={() => void act(async () => {})} />
            </label>
            <span className="hint">
              {[issue.type, issue.reporter && `aberta por ${issue.reporter.displayName}`, `atualizada ${when(issue.updated)}`]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </div>
          {actionError && <p className="error">{actionError}</p>}
          <div className="jira-row">
            <button className="primary" onClick={() => setStarting(true)}>
              Começar a trabalhar
            </button>
          </div>
          <IssueWorktrees issueKey={issueKey} nearTabId={tabId} />
          <section className="jira-section">
            <h3>Descrição</h3>
            <AdfView doc={issue.description} empty="Sem descrição." />
          </section>
          <section className="jira-section">
            <h3>Comentários {comments ? <span className="hint">{comments.length}</span> : null}</h3>
            {comments === null ? (
              <p className="hint">Carregando…</p>
            ) : (
              <ul className="jira-comments">
                {comments.map((c) => (
                  <li key={c.id}>
                    <div className="hint">
                      {c.author?.displayName ?? "?"} · {when(c.created)}
                    </div>
                    <AdfView doc={c.body} empty="(vazio)" />
                  </li>
                ))}
              </ul>
            )}
            <CommentBox issueKey={issueKey} onSent={() => void reload()} />
          </section>
        </div>
      )}
      {!issue && !error && <p className="jira-banner">Carregando {issueKey}…</p>}
      {starting && issue && <StartWorkDialog issue={issue} tabId={tabId} onClose={() => setStarting(false)} />}
    </div>
  );
}
