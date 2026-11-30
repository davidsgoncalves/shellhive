import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Modal } from "../../src/components/Modal";
import { useStore } from "../../src/lib/store";
import { markPendingPrompt } from "../../src/lib/restored";
import { agentCommand, type Provider } from "../../src/lib/providers";
import { useAvailableAgents } from "../../src/lib/availability";
import type { DroneAgent } from "../../src/lib/types";
import { api as git, baseName } from "../git/api";
import { useGit } from "../git/state";
import { toText } from "./adf";
import { errorText, type IssueDetail } from "./api";
import { useJira } from "./state";

const AGENT_NAMES: Record<DroneAgent, string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode" };

/** `VK25-123 Ajusta o saque` becomes `vk25-123-ajusta-o-saque`. */
export function branchName(key: string, summary: string): string {
  const words = summary
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const name = `${key.toLowerCase()}-${words}`.slice(0, 50).replace(/-+$/, "");
  return words ? name : key.toLowerCase();
}

/** The agent's first message: the issue and where to work on it. */
export function issuePrompt(issue: IssueDetail, roots: string[]): string {
  const description = toText(issue.description).trim();
  const where =
    roots.length > 1
      ? `\n\nWorktrees criadas para esta issue, uma por repositório:\n${roots.map((r) => `- ${r}`).join("\n")}`
      : "";
  return `Trabalhe na issue ${issue.key} do Jira: ${issue.summary}\n\n${issue.url}\n\n${description || "A issue não tem descrição."}${where}`;
}

/** Codex and OpenCode take their first message once their session is up. */
function sendWhenReady(tabId: string, provider: Provider, text: string) {
  const trySend = (): boolean => {
    const tab = useStore.getState().tabs.find((t) => t.id === tabId);
    if (!tab) return true;
    if (!tab.agentSessionId || tab.state === "working" || tab.state === "dormant") return false;
    useStore.getState().patchTab(tabId, { state: "working" });
    void invoke(agentCommand(provider, "send"), { tabId, text, model: tab.agentModel ?? null, images: [] }).catch((err) =>
      console.error("jira first prompt failed", err),
    );
    return true;
  };
  if (trySend()) return;
  const stop = useStore.subscribe((s, prev) => {
    if (s.tabs !== prev.tabs && trySend()) stop();
  });
}

/** Repositories of the tab: the main worktree of each one it touched. */
async function tabRepos(tabId: string | null): Promise<string[]> {
  const tab = useStore.getState().tabs.find((t) => t.id === tabId);
  if (!tab) return [];
  const roots = await git.tabWorktrees(tab.id, tab.cwd ? [tab.cwd] : []).catch(() => []);
  const repos: string[] = [];
  for (const { root } of roots) {
    const info = await git.worktree(root).catch(() => null);
    if (info && !repos.includes(info.repo)) repos.push(info.repo);
  }
  return repos;
}

/** Creates a worktree named after the issue and opens a tab in it with the chosen agent. */
export function StartWorkDialog({ issue, tabId, onClose }: { issue: IssueDetail; tabId: string; onClose: () => void }) {
  const agents = useAvailableAgents();
  const [name, setName] = useState(branchName(issue.key, issue.summary));
  const [base, setBase] = useState("");
  const [repos, setRepos] = useState<string[] | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [extra, setExtra] = useState("");
  const [agent, setAgent] = useState<DroneAgent>("claude");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void tabRepos(tabId).then((list) => {
      setRepos(list);
      setPicked(list.slice(0, 1));
    });
  }, [tabId]);

  const list = [...new Set([...(repos ?? []), ...picked])];
  const addExtra = () => {
    const p = extra.trim();
    if (!p) return;
    setPicked((s) => [...new Set([...s, p])]);
    setExtra("");
  };

  const start = async () => {
    setBusy(true);
    setError(null);
    const branch = name.trim();
    const made: { root: string; repo: string }[] = [];
    try {
      for (const repo of picked) made.push({ root: await git.worktreeAdd(repo, branch, base.trim() || null), repo });
    } catch (err) {
      setError(`${made.length ? `Criadas: ${made.map((m) => baseName(m.root)).join(", ")}. ` : ""}${errorText(err)}`);
      setBusy(false);
      return;
    }
    const roots = made.map((m) => m.root);
    const s = useStore.getState();
    const near = s.tabs.find((t) => t.id === tabId);
    const groupId = near?.groupId ?? s.groups[0]?.id;
    let newTab: string | null = null;
    if (groupId) {
      const prompt = issuePrompt(issue, roots);
      const opts = { cwd: roots[0], title: issue.key, customTitle: true };
      if (agent === "claude") {
        newTab = s.addTab(groupId, opts);
        markPendingPrompt(newTab, prompt);
        if (s.groups.find((g) => g.id === groupId)?.launch?.open === "claude-chat") s.setTabView(newTab, "chat");
      } else {
        newTab = s.addTab(groupId, { ...opts, provider: agent });
        sendWhenReady(newTab, agent, prompt);
      }
    }
    // The git plugin offers to remove them when the work tab closes.
    for (const m of made) {
      await useGit.getState().addCreated({
        root: m.root,
        repo: m.repo,
        branch,
        base: base.trim() || null,
        tabId: newTab,
        tabTitle: issue.key,
        at: Date.now(),
      });
    }
    useJira.getState().addWork({ key: issue.key, branch, roots, at: Date.now() });
    onClose();
  };

  return (
    <Modal
      title={`Começar ${issue.key}`}
      onClose={onClose}
      footer={
        <>
          <button className="ghost auto" onClick={onClose}>
            Cancelar
          </button>
          <button className="primary" disabled={busy || !name.trim() || picked.length === 0} onClick={() => void start()}>
            {busy ? "Criando…" : "Criar worktree e abrir aba"}
          </button>
        </>
      }
    >
      <div className="git-form">
        <label className="field">
          <span>Nome (vira a branch e a pasta em .worktrees/)</span>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="field">
          <span>Sair de (vazio = HEAD de cada repositório)</span>
          <input value={base} onChange={(e) => setBase(e.target.value)} placeholder="origin/main" />
        </label>
        <div className="field">
          <span>Repositórios</span>
          {repos === null ? (
            <p className="hint">Procurando os repositórios da aba…</p>
          ) : (
            <ul className="git-repo-pick">
              {list.map((r) => (
                <li key={r}>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={picked.includes(r)}
                      onChange={(e) => setPicked((s) => (e.target.checked ? [...s, r] : s.filter((x) => x !== r)))}
                    />
                    <span>{baseName(r)}</span>
                    <span className="hint">{r}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          <div className="git-row">
            <input
              value={extra}
              onChange={(e) => setExtra(e.target.value)}
              placeholder="Outro repositório: /caminho/da/pasta"
              onKeyDown={(e) => e.key === "Enter" && addExtra()}
            />
            <button className="ghost auto" onClick={addExtra}>
              Adicionar
            </button>
          </div>
        </div>
        <div className="field">
          <span>Agente da aba (começa com a issue no prompt)</span>
          <div className="jira-agents">
            {agents.map((a) => (
              <label key={a} className="check">
                <input type="radio" name="jira-agent" checked={agent === a} onChange={() => setAgent(a)} /> {AGENT_NAMES[a]}
              </label>
            ))}
          </div>
        </div>
        {error && <p className="error">{error}</p>}
      </div>
    </Modal>
  );
}
