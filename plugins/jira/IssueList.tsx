import { useEffect } from "react";
import { useStore } from "../../src/lib/store";
import { siteHost } from "./api";
import { useJira } from "./state";

/** A tab whose terminal is on screen in this window. */
export function onScreen(tabId: string | null): tabId is string {
  const s = useStore.getState();
  return !!tabId && s.panes.includes(tabId) && !s.detached.includes(tabId);
}

function NotConfigured() {
  const openModal = useStore((s) => s.openModal);
  return (
    <div className="jira-side">
      <p className="hint pad">Informe o site, o e-mail e o token do Jira Cloud para ver as issues.</p>
      <button className="ghost" onClick={() => openModal({ kind: "settings", tab: "integracoes" })}>
        Abrir Configurações › Integrações
      </button>
    </div>
  );
}

/** The issues of the chosen project, in the rail panel. */
export function IssueList() {
  const { jiraSite, jiraEmail } = useStore((s) => s.integrations);
  const activeTabId = useStore((s) => s.activeTabId);
  const {
    loaded,
    load,
    project,
    mine,
    projects,
    projectsError,
    loadProjects,
    setProject,
    setMine,
    query,
    setQuery,
    search,
    issues,
    searching,
    error,
    open,
    show,
  } = useJira();
  const ready = !!jiraSite.trim() && !!jiraEmail.trim();

  useEffect(() => {
    if (!ready) return;
    void load().then(() => {
      void loadProjects();
      void useJira.getState().search();
    });
  }, [ready, jiraSite, jiraEmail, load, loadProjects]);

  if (!ready) return <NotConfigured />;

  const canOpen = onScreen(activeTabId);
  const openKey = activeTabId ? open[activeTabId] : undefined;

  return (
    <div className="jira-side">
      <div className="jira-filters">
        <select
          className="jira-select"
          value={project ?? ""}
          onChange={(e) => setProject(e.target.value || null)}
          title={siteHost(jiraSite)}
        >
          <option value="">{projects ? "Escolha um projeto" : "Carregando projetos…"}</option>
          {project && projects && !projects.some((p) => p.key === project) && <option value={project}>{project}</option>}
          {(projects ?? []).map((p) => (
            <option key={p.id} value={p.key}>
              {p.name} ({p.key})
            </option>
          ))}
        </select>
        <label className="check">
          <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /> Só as minhas
        </label>
        <input
          className="jira-search"
          placeholder="Texto, chave (VK-12) ou JQL"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void search()}
        />
      </div>
      {projectsError && <p className="error pad">{projectsError}</p>}
      {error && <p className="error pad">{error}</p>}
      {!loaded || (searching && !issues) ? (
        <p className="hint pad">Carregando…</p>
      ) : issues === null ? (
        <p className="hint pad">Escolha um projeto ou busque por chave ou JQL.</p>
      ) : issues.length === 0 ? (
        <p className="hint pad">Nenhuma issue encontrada.</p>
      ) : (
        <ul className={`jira-list${searching ? " busy" : ""}`}>
          {issues.map((i) => (
            <li key={i.key}>
              <button
                className={`jira-item${openKey === i.key ? " on" : ""}`}
                disabled={!canOpen}
                title={canOpen ? i.summary : "Abra uma aba na janela para ver a issue no lugar do terminal"}
                onClick={() => canOpen && show(activeTabId, i.key)}
              >
                <span className="jira-item-top">
                  <span className="jira-item-key">{i.key}</span>
                  <span className={`jira-chip cat-${i.category ?? "none"}`}>{i.status}</span>
                </span>
                <span className="jira-item-summary">{i.summary}</span>
                <span className="hint">
                  {[i.type, i.priority?.name, i.assignee?.displayName ?? "sem responsável"].filter(Boolean).join(" · ")}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
