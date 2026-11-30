import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { fileStorage } from "./persist";
import { PROVIDER_NAMES, type Provider } from "./providers";
import { markPendingFork, markPendingLaunch, markPendingPrompt, markPendingResume } from "./restored";
import { sameRule } from "./permRules";
import { mergeRateLimits } from "./rateLimits";
import { beesToFlows } from "./flowMigrate";
import type { MiniBounds } from "./mini";
import { THEME_FONT, THEMES, themeOr, type TerminalFont, type ThemeId } from "./theme";
import { isView, viewOf, type LocalPlugin, type PluginPanel } from "./localPlugins";
import { closeDetachedWindow, focusDetachedWindow, openDetachedWindow } from "./detach";
import {
  DEFAULT_TAB_TITLE,
  UNGROUPED_COLOR,
  UNGROUPED_ID,
  UNGROUPED_NAME,
  type Folder,
  type Bee,
  type Flow,
  BEE_GROUP_ID,
  COLONY_GROUP_ID,
  type Colony,
  type Topic,
  type ColonyMessage,
  type Drone,
  type Subagent,
  type CommandSuggestion,
  type Group,
  type GroupLaunch,
  type ArchivedGroup,
  type HookEvent,
  type HookSetup,
  type PermissionRequest,
  type PermissionRule,
  paneCount,
  type BarPosition,
  type Layout,
  type QuestionItem,
  type RateLimits,
  type SplitMode,
  type TitleWrap,
  type CloseAction,
  type StatusEnvelope,
  type StatusPayload,
  type SessionKind,
  type Tab,
  type TabState,
  type UpdateChannel,
} from "./types";

/** A tab whose terminal reopens its session when it wakes: Claude, or Codex or Antigravity in terminal mode. */
function resumable(t: Tab): boolean {
  return !!t.claudeSessionId || ((t.provider === "codex" || t.provider === "antigravity") && t.view !== "chat");
}

const newId = () => crypto.randomUUID();

const CLOSED_TABS_MAX = 20;
const SESSION_GROUPS_MAX = 2000;
/** Recent folders kept besides the groups' own. */
const RECENT_FOLDERS = 8;

/** What is needed to bring a closed tab back. */
interface ClosedTab {
  groupId: string;
  cwd: string | null;
  claudeSessionId: string | null;
  title: string;
  customTitle: boolean;
}

/** The tab a pane holds, or null for an empty pane or a plugin view. */
function tabIn(id: string | null | undefined): string | null {
  return id && !isView(id) ? id : null;
}

/** First visible pane with nothing running in it, if the split has one. */
function freePane(s: Pick<Store, "panes" | "tabs" | "splitMode">): number | null {
  for (let i = 0; i < paneCount(s.splitMode); i++) {
    const id = s.panes[i];
    // A plugin view holds its pane like a running terminal.
    if (isView(id)) continue;
    const tab = id ? s.tabs.find((t) => t.id === id) : undefined;
    if (!tab || tab.state === "dormant") return i;
  }
  return null;
}

/** Whether a tab's terminal is in a visible pane of the main window. */
export function onScreen(s: Pick<Store, "panes" | "splitMode" | "detached">, id: string | null | undefined): boolean {
  if (!id || s.detached.includes(id)) return false;
  const at = s.panes.indexOf(id);
  return at !== -1 && at < paneCount(s.splitMode);
}

function rememberClosed(list: ClosedTab[], tabs: Tab[]): ClosedTab[] {
  const added = tabs.map(({ groupId, cwd, claudeSessionId, title, customTitle }) => ({
    groupId,
    cwd,
    claudeSessionId,
    title,
    customTitle,
  }));
  return [...list, ...added].slice(-CLOSED_TABS_MAX);
}

export type SettingsTab = "aparencia" | "sessoes" | "avisos" | "conexoes" | "integracoes" | "sobre";

/** What the integrations need besides their tokens, which live in the system's credential store. */
export interface IntegrationSettings {
  jiraSite: string;
  jiraEmail: string;
}

export type Modal =
  | null
  | { kind: "settings"; tab?: SettingsTab }
  | { kind: "newGroup" }
  | { kind: "switcher" }
  | { kind: "searchAll" }
  | { kind: "groupLaunch"; groupId: string }
  | { kind: "pluginCreator" }
  /** A new topic, attached to `tabId` when one is given. */
  | { kind: "newTopic"; tabId?: string }
  /** `once` opens this session elsewhere without changing the group; `change` only sets the group's folder. */
  | { kind: "pickFolder"; groupId: string; open?: SessionKind; once?: boolean; change?: boolean };

export type CacheStyle = "expressive" | "minimal";

export interface BeeQuota {
  /** The 5-hour window. */
  session: number | null;
  /** The 7-day window. */
  weekly: number | null;
}

/** What the Worker bee shows in place of the terminals: a bee, its editor, or a new one. */
/** What the Colony screen shows: a colony's drone, its messages, or the form for a new colony. */
/** Messages between drones kept across restarts, newest last. */
const MAX_COLONY_MESSAGES = 1000;

export type ColonyView = { colonyId: string; show: string | "messages" } | { mode: "new" } | null;

/** What the Worker bee shows in the center: a bee, its editor, every run, or one run. */
/** What the Fluxos screen shows: a flow's canvas, or one of its runs. */
export type FlowView = { flowId: string; runId?: string } | null;

export type BeeView =
  | { mode: "detail" | "edit"; id: string }
  | { mode: "new" }
  | { mode: "activity" }
  | { mode: "run"; runId: string }
  | null;

/** A plugin's band on one terminal. */
export interface PluginBand {
  data: unknown;
  /** In pixels, as its page last asked. */
  height: number;
}

/** Space between a band and its terminal, part of the band's height. */
export const BAND_GAP = 4;
/** A band starts one line tall. */
export const BAND_HEIGHT = 28 + BAND_GAP;

interface Store {
  groups: Group[];
  tabs: Tab[];
  activeTabId: string | null;
  /** Whether the side panel is open next to the rail. */
  panelOpen: boolean;
  /** Widths the user dragged the side columns to; null is the default. */
  columnWidths: { sidebar: number | null; events: number | null };
  setColumnWidth: (column: "sidebar" | "events", width: number | null) => void;
  events: HookEvent[];
  setup: HookSetup | null;
  /** Latest statusline payload per tab: model, context, cost. */
  statusByTab: Record<string, StatusPayload>;
  /** Account-wide limits; whichever session reported last wins. */
  rateLimits: RateLimits | null;
  /** Permission requests waiting for a decision, oldest first. */
  permissions: PermissionRequest[];
  /** Tabs already announced by the watchdog, so it notifies once per episode. */
  alerted: string[];
  /** Claude session ids pinned to the top of the session list. */
  pinned: string[];
  /** Groups' folders and the recent ones, offered when opening a session. */
  folders: Folder[];
  bees: Bee[];
  flows: Flow[];
  integrations: IntegrationSettings;
  setIntegrations: (patch: Partial<IntegrationSettings>) => void;
  /** Keeps the computer from sleeping while a flow waits on a schedule or a service. */
  keepAwake: boolean;
  setKeepAwake: (on: boolean) => void;
  /** What each flow's service trigger already saw, so only new items start it. */
  triggerSeen: Record<string, string[]>;
  setTriggerSeen: (flowId: string, seen: string[] | null) => void;
  /** Null shows the first flow. */
  flowView: FlowView;
  setFlowView: (view: FlowView) => void;
  addFlow: (flow: Flow) => void;
  updateFlow: (id: string, patch: Partial<Flow>) => void;
  removeFlow: (id: string) => void;
  /** Null shows the first bee. */
  beeView: BeeView;
  setBeeView: (view: BeeView) => void;
  /** How the prompt cache shows over a waiting session: a card, or a line with a badge. */
  cacheStyle: CacheStyle;
  setCacheStyle: (style: CacheStyle) => void;
  /** Usage ceilings, in percent, above which a scheduled bee run waits; null is off. */
  beeQuota: BeeQuota;
  setBeeQuota: (patch: Partial<BeeQuota>) => void;
  colonies: Colony[];
  topics: Topic[];
  /** The topics each session had, by its id, so it gets them back when reopened. */
  sessionTopics: Record<string, string[]>;
  setSessionTopics: (sessionId: string, topicIds: string[]) => void;
  addTopic: (topic: Topic) => void;
  /** Archives a topic, or brings it back, taking it off every tab when archived. */
  setTopicArchived: (id: string, archived: boolean) => void;
  /** Attaches a topic to a tab, or takes it off. */
  setTabTopic: (tabId: string, topicId: string, on: boolean) => void;
  drones: Drone[];
  colonyMessages: ColonyMessage[];
  colonyView: ColonyView;
  setColonyView: (view: ColonyView) => void;
  /** Colonies expanded in the side panel. */
  openColonies: string[];
  toggleColony: (id: string, open?: boolean) => void;
  updateColony: (id: string, patch: Partial<Colony>) => void;
  addColony: (colony: Colony, queen: Drone) => void;
  removeColony: (id: string) => void;
  addDrone: (drone: Drone) => void;
  updateDrone: (id: string, patch: Partial<Drone>) => void;
  removeDrone: (id: string) => void;
  /** Adds a message or replaces the one with its id. */
  putColonyMessage: (message: ColonyMessage) => void;
  /** Most bee runs at once; the rest wait their turn. Null is no limit. */
  beeMaxRunning: number | null;
  setBeeMaxRunning: (n: number | null) => void;
  /** The plugin shown on the plugins screen; null shows the first. */
  pluginView: string | null;
  setPluginView: (id: string | null) => void;
  /** Which dialog is open, if any. */
  modal: Modal;
  /** Open group context menu, with the cursor position that opened it. */
  groupMenu: { x: number; y: number; groupId: string } | null;
  /** The + menu of a group, to pick what a new tab opens as. */
  newSessionMenu: { x: number; y: number; groupId: string } | null;
  /** Open tab context menu. */
  tabMenu: { x: number; y: number; tabId: string } | null;
  /** Tab waiting to be dropped into a pane, while the slot overlay is up. */
  paneAssign: string | null;
  /** Where the tab list is drawn. */
  layout: Layout;
  /** Edge of the window holding the limits bar. */
  barPosition: BarPosition;
  /** Thickness in pixels of the terminal frame in the group's colour. */
  terminalBorder: number;
  /** Whether long tab names in the sidebar wrap or get cut with an ellipsis. */
  tabTitleWrap: TitleWrap;
  /** What the × on a tab does. */
  closeAction: CloseAction;
  /** Colours, fonts and backdrop of the whole app. */
  theme: ThemeId;
  /** Terminal font overrides; null fields follow the theme. */
  terminalFont: TerminalFont;
  /** Plugins found in the plugins folder, as the backend last reported. */
  localPlugins: LocalPlugin[];
  /** Approval cards the user put off, by plugin id and the hash they saw. */
  deferredApprovals: Record<string, string>;
  /** Indicators plugins show in the top bar, by plugin id. */
  pluginStatus: Record<string, { text: string; title?: string }>;
  /** Data handed to each plugin view, by plugin id. */
  viewData: Record<string, unknown>;
  /** The rail icon whose panel is shown. */
  panelTab: string;
  /** Order the user dragged the rail icons into; icons not listed follow. */
  panelTabOrder: string[];
  /** Badges plugins put under tab names: tab id -> plugin id -> text. */
  pluginBadges: Record<string, Record<string, string>>;
  /** Bands plugins attach to terminals: tab id -> plugin id -> data and height. */
  pluginBands: Record<string, Record<string, PluginBand>>;
  /** The local plugin panel on screen. */
  pluginPanel: PluginPanel | null;
  /** Where updates come from: regular versions only, or also betas, or also alphas. */
  updateChannel: UpdateChannel;
  /** Official plugins the user turned on; all start off, and the choice
   *  is kept across updates. */
  enabledPlugins: string[];
  /** Ids of the Novidades removed from the list for good. */
  dismissedAnnouncements: string[];
  /** Ids of the Novidades already shown. */
  seenAnnouncements: string[];
  /** The v2 tour was shown once; it opens again only from Sobre. */
  tourSeen: boolean;
  tourOpen: boolean;
  /** The one-time question about sending error reports was answered. */
  errorReportsAsked: boolean;
  /** Whether the raw hook events tab is shown in the right panel. */
  showEvents: boolean;
  /** Codex and OpenCode the user hid from the choices of agent. */
  agentsOff: Provider[];
  /** Codex and OpenCode found installed and signed in at the last check; null before the first. */
  agentsFound: Provider[] | null;
  /** Whether the floating mini panel is shown. */
  miniPanel: boolean;
  /** Where the mini panel was last left, in logical pixels. */
  miniBounds: MiniBounds | null;
  /** How the terminal area is divided. */
  splitMode: SplitMode;
  /** Tab shown in each pane, by slot. */
  panes: Array<string | null>;
  /** Slot that receives the next activated tab. */
  focusedPane: number;
  /** Questions Claude is waiting on, shown next to the permissions. */
  questions: QuestionItem[];
  /** Commands Claude asked the user to run, waiting in the queue. */
  commands: CommandSuggestion[];
  /** Tabs whose terminal is shown in a window of its own. */
  detached: string[];
  /** Subagents running in each tab, not persisted. */
  subagentsByTab: Record<string, Subagent[]>;
  /** Tab whose Cmd+F bar is open. */
  searchTabId: string | null;
  /** Text the Cmd+F bar opens with, from a search across tabs. */
  searchSeed: string;
  /** Last group each Claude session sat in, so reopening it lands there. */
  sessionGroups: Record<string, string>;
  /** Recently closed tabs, newest last, for Cmd+Shift+T. */
  closedTabs: ClosedTab[];

  addGroup: (name?: string, folderId?: string | null) => string;
  setGroupFolder: (id: string, folderId: string | null) => void;
  setGroupLaunch: (id: string, patch: Partial<GroupLaunch>) => void;
  /** Groups closed with their sessions kept, newest first. */
  archivedGroups: ArchivedGroup[];
  /** Closes a group's tabs and keeps its sessions to reopen together. */
  archiveGroup: (id: string) => void;
  /** Brings an archived group back with its sessions resumed. */
  restoreGroup: (id: string) => void;
  dropArchivedGroup: (id: string) => void;
  /** The subagent whose conversation is shown in place of its tab's terminal. */
  subagentView: { tabId: string; toolUseId: string; description: string; type: string | null } | null;
  setSubagentView: (view: Store["subagentView"]) => void;
  renameGroup: (id: string, name: string) => void;
  cycleGroupColor: (id: string) => void;
  toggleGroupCollapsed: (id: string) => void;
  setGroupHidden: (id: string, hidden: boolean) => void;
  addGroupRule: (id: string, rule: PermissionRule) => void;
  removeGroupRule: (id: string, rule: PermissionRule) => void;
  removeGroup: (id: string) => void;

  addTab: (
    groupId: string,
    opts?: {
      cwd?: string | null;
      claudeSessionId?: string;
      title?: string;
      customTitle?: boolean;
      background?: boolean;
      beeCreator?: boolean;
      provider?: Tab["provider"];
      /** With a provider: false opens its terminal interface instead of the chat. */
      chat?: boolean;
    },
  ) => string;
  closeTab: (id: string) => void;
  /** Frees the pane showing a tab; the tab and its shell keep running in the list. */
  closePane: (id: string) => void;
  /** Ends a tab's terminal and keeps the tab, dormant, to resume its session later. */
  sleepTab: (id: string) => void;
  activateTab: (id: string) => void;
  /** The last tab brought up, a new object each time, even for the tab already active. */
  pickedTab: { id: string } | null;
  renameTab: (id: string, title: string) => void;
  /** Shows a tab as a chat or back as its terminal. */
  setTabView: (id: string, view: Tab["view"]) => void;
  moveTab: (id: string, groupId: string) => void;
  detachTab: (id: string, at?: { x: number; y: number }) => void;
  reattachTab: (id: string) => void;
  /** Wakes tabs saved in their own windows and opens those windows again. */
  restoreDetached: (ids: string[]) => void;
  reopenClosedTab: () => void;
  openSearch: (tabId: string | null, query?: string) => void;
  setSubagents: (tabId: string, list: Subagent[]) => void;
  rememberSessionGroups: () => void;
  patchTab: (id: string, patch: Partial<Tab>) => void;

  togglePanel: () => void;
  pushEvent: (e: HookEvent) => void;
  clearEvents: () => void;
  setSetup: (s: HookSetup) => void;
  applyStatus: (e: StatusEnvelope) => void;
  addPermission: (p: PermissionRequest) => void;
  dropPermission: (id: string) => void;
  markAlerted: (tabId: string) => void;
  clearAlerted: (tabId: string) => void;
  togglePinned: (sessionId: string) => void;
  /** Records a folder as just used, adding it if new; returns its id. */
  addFolder: (name: string, path: string) => string;
  /** Sets a repository's folder, adding it if new. */
  addBee: (bee: Bee) => void;
  updateBee: (id: string, patch: Partial<Bee>) => void;
  removeBee: (id: string) => void;
  openModal: (m: Modal) => void;
  setLayout: (l: Layout) => void;
  setBarPosition: (p: BarPosition) => void;
  openGroupMenu: (m: { x: number; y: number; groupId: string } | null) => void;
  openNewSessionMenu: (m: { x: number; y: number; groupId: string } | null) => void;
  setGroupColor: (id: string, color: string) => void;
  setGroupEmoji: (id: string, emoji: string | null) => void;
  ungroupTabs: (id: string) => void;
  closeGroup: (id: string) => void;
  setTerminalBorder: (px: number) => void;
  setTabTitleWrap: (w: TitleWrap) => void;
  setCloseAction: (a: CloseAction) => void;
  setTheme: (t: ThemeId) => void;
  setTerminalFont: (f: Partial<TerminalFont>) => void;
  resetTerminalFont: () => void;
  markAnnouncementsSeen: (ids: string[]) => void;
  setTourOpen: (open: boolean) => void;
  dismissAnnouncement: (id: string) => void;
  setPluginEnabled: (id: string, on: boolean) => void;
  setUpdateChannel: (channel: UpdateChannel) => void;
  setLocalPlugins: (list: LocalPlugin[]) => void;
  deferApproval: (id: string, hash: string) => void;
  openPluginPanel: (panel: PluginPanel | null) => void;
  setPluginBadge: (tabId: string, pluginId: string, text: string | null) => void;
  setPluginStatus: (pluginId: string, status: { text: string; title?: string } | null) => void;
  /** Shows a plugin's band on a tab's terminal with this data; null removes it. */
  setPluginBand: (tabId: string, pluginId: string, data: unknown) => void;
  setPluginBandHeight: (tabId: string, pluginId: string, height: number) => void;
  setPanelTab: (tab: string) => void;
  setPanelTabOrder: (order: string[]) => void;
  /** Shows a plugin's view in a pane: its own if open, else a free one, else the focused one. */
  openPluginView: (pluginId: string, data: unknown) => void;
  closePluginView: (pluginId: string) => void;
  setMiniPanel: (on: boolean) => void;
  setShowEvents: (on: boolean) => void;
  setAgentOff: (agent: Provider, off: boolean) => void;
  setAgentsFound: (found: Provider[]) => void;
  setErrorReportsAsked: (asked: boolean) => void;
  setMiniBounds: (b: MiniBounds) => void;
  setSplitMode: (m: SplitMode) => void;
  focusPane: (index: number) => void;
  openTabMenu: (m: { x: number; y: number; tabId: string } | null) => void;
  startPaneAssign: (tabId: string | null) => void;
  assignToPane: (tabId: string, index: number) => void;
  addQuestion: (q: QuestionItem) => void;
  /** Ties a question to the request through which the chat can answer it. */
  setQuestionRequest: (tabId: string, requestId: string | null, questions?: QuestionItem["questions"]) => void;
  addCommand: (c: CommandSuggestion) => void;
  dropCommand: (id: string) => void;
  setCommandQueued: (id: string, queued: boolean) => void;
  dropQuestion: (match: { id?: string; toolUseId?: string; tabId?: string }) => void;
}

export const useStore = create<Store>()(
  persist(
    (set, get) => ({
      groups: [],
      tabs: [],
      activeTabId: null,
      panelOpen: true,
      columnWidths: { sidebar: null, events: null },
      setColumnWidth: (column, width) => set((s) => ({ columnWidths: { ...s.columnWidths, [column]: width } })),
      events: [],
      setup: null,
      statusByTab: {},
      rateLimits: null,
      permissions: [],
      alerted: [],
      pinned: [],
      folders: [],
      bees: [],
      flows: [],
      integrations: { jiraSite: "", jiraEmail: "" },
      setIntegrations: (patch) => set((s) => ({ integrations: { ...s.integrations, ...patch } })),
      keepAwake: false,
      setKeepAwake: (keepAwake) => set({ keepAwake }),
      triggerSeen: {},
      setTriggerSeen: (flowId, seen) =>
        set((s) => {
          const next = { ...s.triggerSeen };
          if (seen) next[flowId] = seen;
          else delete next[flowId];
          return { triggerSeen: next };
        }),
      flowView: null,
      setFlowView: (flowView) => set({ flowView, panelTab: "flows", panelOpen: true }),
      addFlow: (flow) => set((s) => ({ flows: [...s.flows, flow] })),
      updateFlow: (id, patch) => set((s) => ({ flows: s.flows.map((f) => (f.id === id ? { ...f, ...patch } : f)) })),
      removeFlow: (id) =>
        set((s) => ({
          flows: s.flows.filter((f) => f.id !== id),
          flowView: s.flowView?.flowId === id ? null : s.flowView,
        })),
      beeView: null,
      setBeeView: (beeView) => set({ beeView, panelTab: "bees", panelOpen: true }),
      cacheStyle: "expressive",
      setCacheStyle: (cacheStyle) => set({ cacheStyle }),
      beeQuota: { session: null, weekly: null },
      setBeeQuota: (patch) => set((s) => ({ beeQuota: { ...s.beeQuota, ...patch } })),
      colonies: [],
      topics: [],
      sessionTopics: {},
      setSessionTopics: (sessionId, topicIds) => set((s) => ({ sessionTopics: { ...s.sessionTopics, [sessionId]: topicIds } })),
      addTopic: (topic) => set((s) => ({ topics: [...s.topics, topic] })),
      setTopicArchived: (id, archived) =>
        set((s) => ({
          topics: s.topics.map((t) => (t.id === id ? { ...t, archived } : t)),
          tabs: archived
            ? s.tabs.map((t) => (t.topicIds?.includes(id) ? { ...t, topicIds: t.topicIds.filter((x) => x !== id) } : t))
            : s.tabs,
        })),
      setTabTopic: (tabId, topicId, on) =>
        set((s) => ({
          tabs: s.tabs.map((t) => {
            if (t.id !== tabId) return t;
            const ids = (t.topicIds ?? []).filter((x) => x !== topicId);
            return { ...t, topicIds: on ? [...ids, topicId] : ids };
          }),
        })),
      drones: [],
      colonyMessages: [],
      colonyView: null,
      openColonies: [],
      toggleColony: (id, open) =>
        set((s) => {
          const now = open ?? !s.openColonies.includes(id);
          return { openColonies: now ? [...new Set([...s.openColonies, id])] : s.openColonies.filter((c) => c !== id) };
        }),
      updateColony: (id, patch) => set((s) => ({ colonies: s.colonies.map((c) => (c.id === id ? { ...c, ...patch } : c)) })),
      setColonyView: (colonyView) => set({ colonyView, panelTab: "colony", panelOpen: true }),
      addColony: (colony, queen) =>
        set((s) => ({
          colonies: [...s.colonies, colony],
          openColonies: [...s.openColonies, colony.id],
          drones: [...s.drones, queen],
          colonyView: { colonyId: colony.id, show: queen.id },
        })),
      removeColony: (id) =>
        set((s) => ({
          colonies: s.colonies.filter((c) => c.id !== id),
          drones: s.drones.filter((d) => d.colonyId !== id),
          colonyMessages: s.colonyMessages.filter((m) => m.colonyId !== id),
          colonyView: s.colonyView && "colonyId" in s.colonyView && s.colonyView.colonyId === id ? null : s.colonyView,
        })),
      addDrone: (drone) => set((s) => ({ drones: [...s.drones, drone] })),
      updateDrone: (id, patch) => set((s) => ({ drones: s.drones.map((d) => (d.id === id ? { ...d, ...patch } : d)) })),
      removeDrone: (id) => set((s) => ({ drones: s.drones.filter((d) => d.id !== id) })),
      putColonyMessage: (message) =>
        set((s) => {
          const others = s.colonyMessages.filter((m) => m.id !== message.id);
          // The newest messages are kept; the rest of a long colony's history goes.
          return { colonyMessages: [...others, message].sort((a, b) => a.createdAt - b.createdAt).slice(-MAX_COLONY_MESSAGES) };
        }),
      beeMaxRunning: 2,
      setBeeMaxRunning: (beeMaxRunning) => set({ beeMaxRunning }),
      pluginView: null,
      setPluginView: (pluginView) => set({ pluginView, panelTab: "plugins", panelOpen: true }),
      modal: null,
      groupMenu: null,
      newSessionMenu: null,
      tabMenu: null,
      paneAssign: null,
      layout: "sidebar",
      barPosition: "top",
      terminalBorder: 1,
      tabTitleWrap: "wrap",
      closeAction: "archive",
      theme: "glow",
      terminalFont: THEME_FONT,
      seenAnnouncements: [],
      tourSeen: false,
      tourOpen: false,
      dismissedAnnouncements: [],
      enabledPlugins: [],
      updateChannel: "regular",
      localPlugins: [],
      deferredApprovals: {},
      pluginPanel: null,
      pluginBadges: {},
      pluginBands: {},
      pluginStatus: {},
      viewData: {},
      panelTab: "tabs",
      panelTabOrder: [],
      miniPanel: false,
      showEvents: false,
      agentsOff: [],
      agentsFound: null,
      errorReportsAsked: false,
      miniBounds: null,
      splitMode: "single",
      panes: [null, null, null, null],
      focusedPane: 0,
      questions: [],
      commands: [],
      detached: [],
      closedTabs: [],
      sessionGroups: {},
      searchTabId: null,
      searchSeed: "",
      subagentsByTab: {},

      addGroup: (name, folderId = null) => {
        const id = newId();
        const palette = THEMES[get().theme].groupColors;
        const color = palette[get().groups.length % palette.length];
        set((s) => {
          const created: Group = {
            id,
            name: name ?? `Grupo ${s.groups.filter((g) => !g.fixed).length + 1}`,
            color,
            collapsed: false,
            folderId,
          };
          const at = s.groups.findIndex((g) => g.id === UNGROUPED_ID);
          const groups = [...s.groups];
          groups.splice(at === -1 ? groups.length : at, 0, created);
          return { groups };
        });
        return id;
      },
      setGroupLaunch: (id, patch) =>
        set((s) => ({ groups: s.groups.map((g) => (g.id === id ? { ...g, launch: { ...g.launch, ...patch } } : g)) })),
      archivedGroups: [],
      archiveGroup: (id) => {
        const s = get();
        const group = s.groups.find((g) => g.id === id);
        if (!group || group.fixed) return;
        const tabs = s.tabs.filter((t) => t.groupId === id);
        const sessions = tabs
          .filter((t) => t.claudeSessionId)
          .map((t) => ({ id: t.claudeSessionId!, cwd: t.cwd, title: t.title }));
        for (const t of tabs) void invoke("pty_kill", { id: t.id }).catch(() => {});
        const archived: ArchivedGroup = {
          id: group.id,
          name: group.name,
          color: group.color,
          emoji: group.emoji,
          folderId: group.folderId,
          launch: group.launch,
          allowRules: group.allowRules,
          archivedAt: Date.now(),
          sessions,
        };
        get().closeGroup(id);
        set((st) => ({ archivedGroups: [archived, ...st.archivedGroups.filter((a) => a.id !== id)] }));
      },
      restoreGroup: (id) => {
        const archived = get().archivedGroups.find((a) => a.id === id);
        if (!archived) return;
        const groupId = get().addGroup(archived.name, archived.folderId);
        set((st) => ({
          groups: st.groups.map((g) =>
            g.id === groupId
              ? { ...g, color: archived.color, emoji: archived.emoji, launch: archived.launch, allowRules: archived.allowRules }
              : g,
          ),
          archivedGroups: st.archivedGroups.filter((a) => a.id !== id),
        }));
        for (const session of archived.sessions) openSession(session, { groupId });
      },
      dropArchivedGroup: (id) => set((st) => ({ archivedGroups: st.archivedGroups.filter((a) => a.id !== id) })),
      subagentView: null,
      setSubagentView: (subagentView) => set({ subagentView }),
      setGroupFolder: (id, folderId) =>
        set((s) => ({ groups: s.groups.map((g) => (g.id === id ? { ...g, folderId } : g)) })),
      renameGroup: (id, name) =>
        set((s) => ({ groups: s.groups.map((g) => (g.id === id ? { ...g, name } : g)) })),
      cycleGroupColor: (id) =>
        set((s) => ({
          groups: s.groups.map((g) => {
            if (g.id !== id) return g;
            const palette = THEMES[s.theme].groupColors;
            const next = (palette.indexOf(g.color) + 1) % palette.length;
            return { ...g, color: palette[next] };
          }),
        })),
      toggleGroupCollapsed: (id) =>
        set((s) => ({ groups: s.groups.map((g) => (g.id === id ? { ...g, collapsed: !g.collapsed } : g)) })),
      setGroupHidden: (id, hidden) =>
        set((s) => {
          if (id === UNGROUPED_ID) return s;
          const groups = s.groups.map((g) => (g.id === id ? { ...g, hidden } : g));
          if (!hidden) return { groups };
          // Hidden tabs leave the panes, and focus moves to a tab still in view.
          const gone = new Set(s.tabs.filter((t) => t.groupId === id).map((t) => t.id));
          const panes = s.panes.map((p) => (p && gone.has(p) ? null : p));
          const activeTabId =
            s.activeTabId && gone.has(s.activeTabId) ? (panes.map(tabIn).find((p) => p != null) ?? null) : s.activeTabId;
          return { groups, panes, activeTabId };
        }),
      addGroupRule: (id, rule) =>
        set((s) => ({
          groups: s.groups.map((g) => {
            if (g.id !== id || g.allowRules?.some((r) => sameRule(r, rule))) return g;
            return { ...g, allowRules: [...(g.allowRules ?? []), rule] };
          }),
        })),
      removeGroupRule: (id, rule) =>
        set((s) => ({
          groups: s.groups.map((g) =>
            g.id === id ? { ...g, allowRules: (g.allowRules ?? []).filter((r) => !sameRule(r, rule)) } : g,
          ),
        })),
      removeGroup: (id) =>
        set((s) => {
          if (id === UNGROUPED_ID) return s;
          if (s.tabs.some((t) => t.groupId === id)) return s;
          return { groups: s.groups.filter((g) => g.id !== id) };
        }),

      addTab: (groupId, opts = {}) => {
        const id = newId();
        const tab: Tab = {
          id,
          groupId,
          title: opts.title ?? DEFAULT_TAB_TITLE,
          customTitle: opts.customTitle ?? false,
          cwd: opts.cwd ?? null,
          claudeSessionId: opts.claudeSessionId ?? null,
          state: "shell",
          lastEventAt: null,
          pendingMessage: null,
          transcriptPath: null,
          claudeTitle: null,
          ...(opts.beeCreator ? { beeCreator: true } : {}),
          // Another agent opens in chat unless asked for its terminal.
          ...(opts.provider ? { provider: opts.provider, ...(opts.chat === false ? {} : { view: "chat" as const }) } : {}),
        };
        // A background tab runs without taking a pane or the focus.
        if (opts.background) {
          set((s) => ({ tabs: [...s.tabs, tab] }));
          return id;
        }
        set((s) => {
          const panes = [...s.panes];
          // An empty pane takes the new tab before the focused one is replaced.
          const target = freePane(s) ?? s.focusedPane;
          panes[target] = id;
          return { tabs: [...s.tabs, tab], activeTabId: id, panes, focusedPane: target };
        });
        return id;
      },
      closeTab: (id) =>
        set((s) => {
          const tabs = s.tabs.filter((t) => t.id !== id);
          const panes = s.panes.map((p) => (p === id ? null : p));
          const { [id]: _dropped, ...statusByTab } = s.statusByTab;
          const permissions = s.permissions.filter((p) => p.tab_id !== id);
          const questions = s.questions.filter((q) => q.tab_id !== id);
          const commands = s.commands.filter((c) => c.bee || c.tab_id !== id);
          const alerted = s.alerted.filter((a) => a !== id);
          const { [id]: _agents, ...subagentsByTab } = s.subagentsByTab;
          if (s.detached.includes(id)) closeDetachedWindow(id);
          const detached = s.detached.filter((d) => d !== id);
          const activeTabId =
            s.activeTabId === id ? (tabs.find((t) => t.state !== "dormant") ?? tabs[0])?.id ?? null : s.activeTabId;
          const closed = s.tabs.find((t) => t.id === id);
          const closedTabs = closed ? rememberClosed(s.closedTabs, [closed]) : s.closedTabs;
          return {
            tabs,
            activeTabId,
            panes,
            statusByTab,
            permissions,
            questions,
            commands,
            alerted,
            detached,
            closedTabs,
            subagentsByTab,
          };
        }),
      closePane: (id) =>
        set((s) => {
          const slot = s.panes.indexOf(id);
          if (slot === -1) return {};
          const panes = [...s.panes];
          panes[slot] = null;
          return { panes, activeTabId: s.activeTabId === id ? tabIn(panes[s.focusedPane]) : s.activeTabId };
        }),
      // The terminal ends when the tab leaves the live list; the shell's own
      // exit marks a tab dormant the same way.
      sleepTab: (id) =>
        set((s) => {
          if (s.detached.includes(id)) closeDetachedWindow(id);
          const tabs = s.tabs.map((t) =>
            t.id === id ? { ...t, state: "dormant" as TabState, pendingMessage: null } : t,
          );
          const { [id]: _agents, ...subagentsByTab } = s.subagentsByTab;
          return {
            tabs,
            panes: s.panes.map((p) => (p === id ? null : p)),
            activeTabId:
              s.activeTabId === id ? (tabs.find((t) => t.state !== "dormant")?.id ?? null) : s.activeTabId,
            detached: s.detached.filter((d) => d !== id),
            permissions: s.permissions.filter((p) => p.tab_id !== id),
            questions: s.questions.filter((q) => q.tab_id !== id),
            commands: s.commands.filter((c) => c.bee || c.tab_id !== id),
            alerted: s.alerted.filter((a) => a !== id),
            subagentsByTab,
          };
        }),
      pickedTab: null,
      activateTab: (id) => {
        if (get().detached.includes(id)) return focusDetachedWindow(id);
        // Reopening a closed tab continues the session it was running.
        const previous = get().tabs.find((t) => t.id === id);
        if (previous?.state === "dormant" && resumable(previous)) markPendingResume([id]);
        set((s) => {
          const panes = [...s.panes];
          // A tab already on screen keeps its pane and takes focus there;
          // otherwise an empty pane is used before the focused one is replaced.
          const existing = panes.indexOf(id);
          const target =
            existing !== -1 && existing < paneCount(s.splitMode) ? existing : (freePane(s) ?? s.focusedPane);
          panes[target] = id;
          return {
            activeTabId: id,
            pickedTab: { id },
            focusedPane: target,
            panes,
            tabs: s.tabs.map((t) => (t.id === id && t.state === "dormant" ? { ...t, state: "shell" as TabState } : t)),
          };
        });
      },
      setTabView: (id, view) =>
        set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, view } : t)) })),
      renameTab: (id, title) => {
        set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, title, customTitle: true } : t)) }));
        // Mirror the rename into Claude Code, but only with a session sitting
        // idle at its prompt: typing into a busy session would queue the line,
        // and into a plain shell would just print an error.
        const tab = get().tabs.find((t) => t.id === id);
        if (!tab?.claudeSessionId || tab.state !== "waiting") return;
        const safe = title.replace(/[\r\n]+/g, " ").trim().slice(0, 80);
        if (!safe) return;
        void invoke("pty_write", { id, data: `/rename ${safe}\r` }).catch(() => {});
      },
      moveTab: (id, groupId) =>
        set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, groupId } : t)) })),
      detachTab: (id, at) => {
        const s = get();
        const tab = s.tabs.find((t) => t.id === id);
        if (!tab || tab.state === "dormant" || s.detached.includes(id)) return;
        openDetachedWindow(id, tab.title, at);
        set((s) => {
          const panes = s.panes.map((p) => (p === id ? null : p));
          const activeTabId = s.activeTabId === id ? (panes.find((p) => p != null) ?? null) : s.activeTabId;
          return { detached: [...s.detached, id], panes, activeTabId };
        });
      },
      restoreDetached: (ids) => {
        // Woken off the panes, so they do not push out the tabs restored there.
        const dormant = get().tabs.filter((t) => ids.includes(t.id) && t.state === "dormant");
        markPendingResume(dormant.filter(resumable).map((t) => t.id));
        set((s) => ({ tabs: s.tabs.map((t) => (dormant.includes(t) ? { ...t, state: "shell" as TabState } : t)) }));
        ids.forEach((id) => get().detachTab(id));
      },
      reattachTab: (id) => {
        if (!get().detached.includes(id)) return;
        set((s) => ({ detached: s.detached.filter((d) => d !== id) }));
        const tab = get().tabs.find((t) => t.id === id);
        if (tab && tab.state !== "dormant") get().activateTab(id);
      },
      rememberSessionGroups: () => {
        const s = get();
        let next: Record<string, string> | null = null;
        for (const t of s.tabs) {
          if (!t.claudeSessionId || s.sessionGroups[t.claudeSessionId] === t.groupId) continue;
          next ??= { ...s.sessionGroups };
          next[t.claudeSessionId] = t.groupId;
        }
        if (!next) return;
        // Keep the newest entries only; object keys keep insertion order.
        const keys = Object.keys(next);
        if (keys.length > SESSION_GROUPS_MAX) {
          for (const k of keys.slice(0, keys.length - SESSION_GROUPS_MAX)) delete next[k];
        }
        set({ sessionGroups: next });
      },
      openSearch: (searchTabId, query = "") => set({ searchTabId, searchSeed: query }),
      setSubagents: (tabId, list) =>
        set((s) => {
          const prev = s.subagentsByTab[tabId] ?? [];
          if (prev === list || (prev.length === 0 && list.length === 0)) return s;
          const { [tabId]: _dropped, ...rest } = s.subagentsByTab;
          return { subagentsByTab: list.length ? { ...rest, [tabId]: list } : rest };
        }),
      reopenClosedTab: () => {
        const s = get();
        const last = s.closedTabs[s.closedTabs.length - 1];
        if (!last) return;
        set({ closedTabs: s.closedTabs.slice(0, -1) });
        // The group may have been removed since; the tab then lands ungrouped.
        const kept = s.groups.some((g) => g.id === last.groupId);
        if (!kept) ensureUngrouped();
        const groupId = kept ? last.groupId : UNGROUPED_ID;
        const id = get().addTab(groupId, {
          cwd: last.cwd,
          claudeSessionId: last.claudeSessionId ?? undefined,
          title: last.title,
          customTitle: last.customTitle,
        });
        if (last.claudeSessionId) markPendingResume([id]);
      },
      patchTab: (id, patch) =>
        set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)) })),

      togglePanel: () => set((s) => ({ panelOpen: !s.panelOpen })),
      pushEvent: (e) => set((s) => ({ events: [e, ...s.events].slice(0, 500) })),
      clearEvents: () => set({ events: [] }),
      setSetup: (setup) => set({ setup }),
      applyStatus: (e) =>
        set((s) => {
          const next: Partial<Store> = {};
          if (e.tab_id) next.statusByTab = { ...s.statusByTab, [e.tab_id]: e.payload };
          const rl = e.payload.rate_limits;
          if (rl) next.rateLimits = mergeRateLimits(s.rateLimits, rl, e.received_at, e.tab_id);
          return next;
        }),
      addPermission: (p) => set((s) => ({ permissions: [...s.permissions, p] })),
      dropPermission: (id) => set((s) => ({ permissions: s.permissions.filter((p) => p.id !== id) })),
      markAlerted: (tabId) =>
        set((s) => (s.alerted.includes(tabId) ? s : { alerted: [...s.alerted, tabId] })),
      clearAlerted: (tabId) => set((s) => ({ alerted: s.alerted.filter((a) => a !== tabId) })),
      addFolder: (name, path) => {
        const id = get().folders.find((f) => f.path === path)?.id ?? newId();
        set((s) => {
          const used = { id, name: s.folders.find((f) => f.id === id)?.name ?? name, path, usedAt: Date.now() };
          const list = [used, ...s.folders.filter((f) => f.id !== id)];
          // Keep every group's folder, and only the most recent of the rest.
          const inGroups = new Set(s.groups.map((g) => g.folderId));
          let recent = 0;
          return { folders: list.filter((f) => inGroups.has(f.id) || recent++ < RECENT_FOLDERS) };
        });
        return id;
      },
      addBee: (bee) => set((s) => ({ bees: [...s.bees, bee] })),
      updateBee: (id, patch) => set((s) => ({ bees: s.bees.map((b) => (b.id === id ? { ...b, ...patch } : b)) })),
      removeBee: (id) => set((s) => ({ bees: s.bees.filter((b) => b.id !== id) })),
      openModal: (modal) => set({ modal }),
      setLayout: (layout) => set({ layout }),
      setBarPosition: (barPosition) => set({ barPosition }),
      openGroupMenu: (groupMenu) => set({ groupMenu }),
      openNewSessionMenu: (newSessionMenu) => set({ newSessionMenu }),
      setGroupColor: (id, color) =>
        set((s) => ({ groups: s.groups.map((g) => (g.id === id ? { ...g, color } : g)) })),
      setGroupEmoji: (id, emoji) =>
        set((s) => ({ groups: s.groups.map((g) => (g.id === id ? { ...g, emoji: emoji || null } : g)) })),
      ungroupTabs: (id) =>
        set((s) => {
          if (id === UNGROUPED_ID) return s;
          return {
            tabs: s.tabs.map((t) => (t.groupId === id ? { ...t, groupId: UNGROUPED_ID } : t)),
            groups: s.groups.filter((g) => g.id !== id),
          };
        }),
      closeGroup: (id) =>
        set((s) => {
          if (id === UNGROUPED_ID) return s;
          const doomed = new Set(s.tabs.filter((t) => t.groupId === id).map((t) => t.id));
          const tabs = s.tabs.filter((t) => !doomed.has(t.id));
          s.detached.filter((d) => doomed.has(d)).forEach(closeDetachedWindow);
          const statusByTab = Object.fromEntries(
            Object.entries(s.statusByTab).filter(([k]) => !doomed.has(k)),
          );
          return {
            tabs,
            groups: s.groups.filter((g) => g.id !== id),
            statusByTab,
            permissions: s.permissions.filter((p) => !p.tab_id || !doomed.has(p.tab_id)),
            questions: s.questions.filter((q) => !q.tab_id || !doomed.has(q.tab_id)),
            commands: s.commands.filter((c) => c.bee || !c.tab_id || !doomed.has(c.tab_id)),
            alerted: s.alerted.filter((a) => !doomed.has(a)),
            detached: s.detached.filter((d) => !doomed.has(d)),
            closedTabs: rememberClosed(s.closedTabs, s.tabs.filter((t) => doomed.has(t.id))),
            activeTabId: doomed.has(s.activeTabId ?? "") ? (tabs[0]?.id ?? null) : s.activeTabId,
          };
        }),
      setTerminalBorder: (terminalBorder) => set({ terminalBorder }),
      setTabTitleWrap: (tabTitleWrap) => set({ tabTitleWrap }),
      setCloseAction: (closeAction) => set({ closeAction }),
      setTheme: (theme) => set({ theme }),
      setTerminalFont: (f) => set((s) => ({ terminalFont: { ...s.terminalFont, ...f } })),
      resetTerminalFont: () => set({ terminalFont: THEME_FONT }),
      setUpdateChannel: (updateChannel) => set({ updateChannel }),
      setLocalPlugins: (localPlugins) =>
        set((s) => {
          // A removed plugin is forgotten; a changed one keeps its switch and
          // works again once re-approved, since the backend only offers
          // approved plugins. Its panel closes meanwhile.
          const present = new Set(localPlugins.map((p) => p.id));
          const gone = new Set(s.localPlugins.map((p) => p.id).filter((id) => !present.has(id)));
          const usable = new Set(localPlugins.filter((p) => p.status === "approved").map((p) => p.id));
          const panel = s.pluginPanel;
          return {
            localPlugins,
            enabledPlugins: s.enabledPlugins.filter((id) => !gone.has(id)),
            pluginPanel: panel && present.has(panel.plugin) && !usable.has(panel.plugin) ? null : panel,
          };
        }),
      deferApproval: (id, hash) => set((s) => ({ deferredApprovals: { ...s.deferredApprovals, [id]: hash } })),
      openPluginPanel: (pluginPanel) => set({ pluginPanel }),
      setPluginBand: (tabId, pluginId, data) =>
        set((s) => {
          const { [pluginId]: old, ...rest } = s.pluginBands[tabId] ?? {};
          const next = data == null ? rest : { ...rest, [pluginId]: { data, height: old?.height ?? BAND_HEIGHT } };
          return { pluginBands: { ...s.pluginBands, [tabId]: next } };
        }),
      setPluginBandHeight: (tabId, pluginId, height) =>
        set((s) => {
          const band = s.pluginBands[tabId]?.[pluginId];
          if (!band || band.height === height) return {};
          return { pluginBands: { ...s.pluginBands, [tabId]: { ...s.pluginBands[tabId], [pluginId]: { ...band, height } } } };
        }),
      setPluginStatus: (pluginId, status) =>
        set((s) => {
          const { [pluginId]: _old, ...rest } = s.pluginStatus;
          return { pluginStatus: status ? { ...rest, [pluginId]: status } : rest };
        }),
      setPanelTab: (panelTab) => set({ panelTab, panelOpen: true }),
      setPanelTabOrder: (panelTabOrder) => set({ panelTabOrder }),
      openPluginView: (pluginId, data) =>
        set((s) => {
          const id = viewOf(pluginId);
          const panes = [...s.panes];
          const at = panes.indexOf(id);
          const target = at !== -1 && at < paneCount(s.splitMode) ? at : (freePane(s) ?? s.focusedPane);
          if (at !== -1) panes[at] = null;
          panes[target] = id;
          return { panes, focusedPane: target, viewData: { ...s.viewData, [pluginId]: data } };
        }),
      closePluginView: (pluginId) =>
        set((s) => ({ panes: s.panes.map((p) => (p === viewOf(pluginId) ? null : p)) })),
      setPluginBadge: (tabId, pluginId, text) =>
        set((s) => {
          const { [pluginId]: _old, ...rest } = s.pluginBadges[tabId] ?? {};
          const next = text ? { ...rest, [pluginId]: text } : rest;
          return { pluginBadges: { ...s.pluginBadges, [tabId]: next } };
        }),
      setPluginEnabled: (id, on) =>
        set((s) => ({
          enabledPlugins: on ? [...new Set([...s.enabledPlugins, id])] : s.enabledPlugins.filter((p) => p !== id),
          // A plugin turned off takes its badges and panel with it.
          pluginBadges: on
            ? s.pluginBadges
            : Object.fromEntries(
                Object.entries(s.pluginBadges).map(([tab, b]) => [
                  tab,
                  Object.fromEntries(Object.entries(b).filter(([p]) => p !== id)),
                ]),
              ),
          pluginPanel: !on && s.pluginPanel?.plugin === id ? null : s.pluginPanel,
          pluginStatus: on ? s.pluginStatus : Object.fromEntries(Object.entries(s.pluginStatus).filter(([p]) => p !== id)),
          pluginBands: on
            ? s.pluginBands
            : Object.fromEntries(
                Object.entries(s.pluginBands).map(([tab, b]) => [
                  tab,
                  Object.fromEntries(Object.entries(b).filter(([p]) => p !== id)),
                ]),
              ),
          panes: on ? s.panes : s.panes.map((p) => (p === viewOf(id) ? null : p)),
        })),
      dismissAnnouncement: (id) =>
        set((s) => ({ dismissedAnnouncements: [...new Set([...s.dismissedAnnouncements, id])] })),
      markAnnouncementsSeen: (ids) =>
        set((s) => ({ seenAnnouncements: [...new Set([...s.seenAnnouncements, ...ids])] })),
      setMiniPanel: (miniPanel) => set({ miniPanel }),
      setTourOpen: (tourOpen) => set({ tourOpen, tourSeen: true }),
      setShowEvents: (showEvents) => set({ showEvents }),
      setAgentOff: (agent, off) =>
        set((s) => ({ agentsOff: off ? [...new Set([...s.agentsOff, agent])] : s.agentsOff.filter((a) => a !== agent) })),
      setAgentsFound: (agentsFound) => set({ agentsFound }),
      setErrorReportsAsked: (errorReportsAsked) => set({ errorReportsAsked }),
      setMiniBounds: (miniBounds) => set({ miniBounds }),
      setSplitMode: (splitMode) =>
        set((s) => {
          // Fill any pane the new layout exposes with a tab not already shown.
          const panes = [...s.panes];
          const shown = new Set(panes.filter(Boolean) as string[]);
          const spare = s.tabs.filter((t) => t.state !== "dormant" && !shown.has(t.id));
          for (let i = 0; i < paneCount(splitMode); i++) {
            if (!panes[i] || (!isView(panes[i]) && !s.tabs.some((t) => t.id === panes[i]))) {
              const next = spare.shift();
              panes[i] = next ? next.id : null;
              if (next) shown.add(next.id);
            }
          }
          const focusedPane = Math.min(s.focusedPane, paneCount(splitMode) - 1);
          return { splitMode, panes, focusedPane, activeTabId: tabIn(panes[focusedPane]) ?? s.activeTabId };
        }),
      focusPane: (index) =>
        set((s) => ({ focusedPane: index, activeTabId: tabIn(s.panes[index]) ?? s.activeTabId })),
      openTabMenu: (tabMenu) => set({ tabMenu }),
      startPaneAssign: (paneAssign) => set({ paneAssign, tabMenu: null }),
      assignToPane: (tabId, index) => {
        const previous = get().tabs.find((t) => t.id === tabId);
        if (previous?.state === "dormant" && resumable(previous)) markPendingResume([tabId]);
        // Placing a tab that lives in its own window brings it back first.
        if (get().detached.includes(tabId)) closeDetachedWindow(tabId);
        set((s) => {
          const panes = [...s.panes];
          // A tab can only be in one pane; free the one it came from.
          const from = panes.indexOf(tabId);
          if (from !== -1) panes[from] = null;
          panes[index] = tabId;
          return {
            panes,
            paneAssign: null,
            detached: s.detached.filter((d) => d !== tabId),
            focusedPane: index,
            activeTabId: tabId,
            tabs: s.tabs.map((t) => (t.id === tabId && t.state === "dormant" ? { ...t, state: "shell" as TabState } : t)),
          };
        });
      },
      addQuestion: (q) => set((s) => ({ questions: [...s.questions, q] })),
      setQuestionRequest: (tabId, requestId, questions) =>
        set((s) => {
          const has = s.questions.some((q) => q.tab_id === tabId);
          if (!has && requestId && questions)
            return {
              questions: [
                ...s.questions,
                { id: `q-${requestId}`, tab_id: tabId, received_at: Date.now(), tool_use_id: null, questions, request_id: requestId },
              ],
            };
          return {
            questions: s.questions.map((q) => (q.tab_id === tabId ? { ...q, request_id: requestId ?? undefined } : q)),
          };
        }),
      addCommand: (c) => set((s) => ({ commands: [...s.commands, c] })),
      dropCommand: (id) => set((s) => ({ commands: s.commands.filter((c) => c.id !== id) })),
      setCommandQueued: (id, queued) =>
        set((s) => ({ commands: s.commands.map((c) => (c.id === id ? { ...c, queued } : c)) })),
      dropQuestion: ({ id, toolUseId, tabId }) =>
        set((s) => ({
          questions: s.questions.filter(
            (q) =>
              !(
                (id !== undefined && q.id === id) ||
                (toolUseId !== undefined && q.tool_use_id === toolUseId) ||
                (tabId !== undefined && q.tab_id === tabId)
              ),
          ),
        })),
      togglePinned: (sessionId) =>
        set((s) => ({
          pinned: s.pinned.includes(sessionId)
            ? s.pinned.filter((p) => p !== sessionId)
            : [sessionId, ...s.pinned],
        })),
    }),
    {
      name: "claude-terminal-layout",
      version: 5,
      storage: createJSONStorage(() => fileStorage),
      // main.tsx rehydrates before the first render; see persist.ts.
      skipHydration: true,
      // v1 layouts predate pinned sessions, v2 the alpha channel (a beta
      // switch then), v4 flows; everything else carries over.
      migrate: (persisted) => {
        const prev = (persisted ?? {}) as Record<string, unknown>;
        const { betaChannel, ...rest } = prev;
        return {
          ...rest,
          // Clássico, Glass and Glow Âmbar were removed.
          theme: themeOr(prev.theme),
          updateChannel: ["regular", "beta", "alpha"].includes(prev.updateChannel as string)
            ? prev.updateChannel
            : betaChannel === true
              ? "beta"
              : "regular",
          pinned: Array.isArray(prev.pinned) ? prev.pinned : [],
          // v4 bees ran on their own triggers; each becomes a flow.
          ...beesToFlows(Array.isArray(prev.bees) ? (prev.bees as Bee[]) : [], Array.isArray(prev.flows) ? (prev.flows as Flow[]) : []),
          folders: Array.isArray(prev.folders) ? prev.folders : [],
          groups: (Array.isArray(prev.groups) ? prev.groups : []).map((g: Record<string, unknown>) => ({
            ...g,
            folderId: typeof g.folderId === "string" ? g.folderId : null,
          })),
        } as never;
      },
      // Ptys do not survive a restart, so every tab comes back dormant.
      partialize: (s) => ({
        groups: s.groups,
        // A bee's run ends with the app; its tab is not brought back.
        tabs: s.tabs
          .filter((t) => t.groupId !== BEE_GROUP_ID && t.groupId !== COLONY_GROUP_ID)
          .map((t) => ({ ...t, state: "dormant" as TabState, pendingMessage: null })),
        activeTabId: s.activeTabId,
        panelOpen: s.panelOpen,
        panelTab: s.panelTab,
        columnWidths: s.columnWidths,
        panelTabOrder: s.panelTabOrder,
        pinned: s.pinned,
        folders: s.folders,
        bees: s.bees,
        flows: s.flows,
        integrations: s.integrations,
        keepAwake: s.keepAwake,
        triggerSeen: s.triggerSeen,
        beeQuota: s.beeQuota,
        beeMaxRunning: s.beeMaxRunning,
        colonies: s.colonies,
        topics: s.topics,
        sessionTopics: s.sessionTopics,
        drones: s.drones,
        colonyMessages: s.colonyMessages,
        openColonies: s.openColonies,
        cacheStyle: s.cacheStyle,
        archivedGroups: s.archivedGroups,
        layout: s.layout,
        barPosition: s.barPosition,
        terminalBorder: s.terminalBorder,
        tabTitleWrap: s.tabTitleWrap,
        closeAction: s.closeAction,
        theme: s.theme,
        terminalFont: s.terminalFont,
        seenAnnouncements: s.seenAnnouncements,
        tourSeen: s.tourSeen,
        dismissedAnnouncements: s.dismissedAnnouncements,
        enabledPlugins: s.enabledPlugins,
        updateChannel: s.updateChannel,
        miniPanel: s.miniPanel,
        showEvents: s.showEvents,
        agentsOff: s.agentsOff,
        agentsFound: s.agentsFound,
        errorReportsAsked: s.errorReportsAsked,
        miniBounds: s.miniBounds,
        sessionGroups: s.sessionGroups,
        splitMode: s.splitMode,
        panes: s.panes,
        detached: s.detached,
      }),
    },
  ),
);

/**
 * What the × on a tab would do, as its tooltip, or null when it would do
 * nothing there: freeing a pane needs the tab on screen, and sleeping needs it
 * running. Takes the state so a component can select it.
 */
export function closeButtonTitle(s: Pick<Store, "closeAction" | "panes" | "splitMode" | "detached">, tab: Tab): string | null {
  switch (s.closeAction) {
    case "pane": {
      const shown = s.panes.slice(0, paneCount(s.splitMode)).includes(tab.id) && !s.detached.includes(tab.id);
      return shown ? "Fechar terminal · a sessão continua na lista" : null;
    }
    case "sleep":
      return tab.state === "dormant" ? null : "Suspender · encerra o terminal; a conversa volta ao clicar na aba";
    default:
      return "Arquivar sessão · encerra e manda para o Histórico";
  }
}

/** Runs the × on a tab, as chosen in Configurações. */
export function closeWithButton(id: string): void {
  const s = useStore.getState();
  if (s.closeAction === "pane") return s.closePane(id);
  if (s.closeAction === "sleep") return s.sleepTab(id);
  s.closeTab(id);
}

/** Adds the catch-all group when missing and keeps it last in the list. */
export function ensureUngrouped(): void {
  const s = useStore.getState();
  const existing = s.groups.find((g) => g.id === UNGROUPED_ID);
  const rest = s.groups.filter((g) => g.id !== UNGROUPED_ID);
  const catchAll: Group = existing ?? {
    id: UNGROUPED_ID,
    name: UNGROUPED_NAME,
    color: UNGROUPED_COLOR,
    collapsed: false,
    folderId: null,
    fixed: true,
  };
  if (existing && rest.length === s.groups.length - 1 && s.groups[s.groups.length - 1]?.id === UNGROUPED_ID) {
    return;
  }
  useStore.setState({ groups: [...rest, catchAll] });
}

/**
 * Opens a session in a group: straight into the group's base folder when it has
 * one, otherwise through the folder picker.
 */
export function openSessionInGroup(groupId: string, open?: SessionKind): void {
  const s = useStore.getState();
  const group = s.groups.find((g) => g.id === groupId);
  const kind = open ?? group?.launch?.open ?? "terminal";
  // The catch-all group has no folder of its own and asks every time.
  const folder = group?.fixed ? undefined : s.folders.find((f) => f.id === group?.folderId);
  if (folder) {
    startSession(groupId, folder.path, folder.name, kind);
    return;
  }
  s.openModal({ kind: "pickFolder", groupId, open: kind });
}

/** A new tab in a group and folder, opened as `open` asks. */
export function startSession(groupId: string, cwd: string, title: string, open: SessionKind = "terminal"): string {
  const s = useStore.getState();
  s.addFolder(cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd, cwd);
  const provider = open.startsWith("codex") ? "codex" : open.startsWith("opencode") ? "opencode" : open.startsWith("antigravity") ? "antigravity" : null;
  if (provider) {
    const chat = !open.endsWith("-terminal");
    const id = s.addTab(groupId, { cwd, title: PROVIDER_NAMES[provider], provider, chat });
    if (!chat) markPendingLaunch(id);
    return id;
  }
  const id = newTabInGroup(groupId, cwd, title);
  if (open !== "terminal") markPendingLaunch(id);
  if (open === "claude-chat") s.setTabView(id, "chat");
  return id;
}

/** A new tab in a group, started with the group's first prompt when it has one. */
export function newTabInGroup(groupId: string, cwd: string, title: string): string {
  const s = useStore.getState();
  const id = s.addTab(groupId, { cwd, title });
  const prompt = s.groups.find((g) => g.id === groupId)?.launch?.prompt?.trim();
  if (prompt) markPendingPrompt(id, prompt);
  return id;
}

/**
 * Opens a copy of a tab's Claude session in a new tab next to it, in the same
 * group and folder. The copy gets its own id; the original keeps running.
 * Returns the new tab's id, or null when the tab has no session.
 */
export function duplicateSession(tabId: string): string | null {
  const s = useStore.getState();
  const tab = s.tabs.find((t) => t.id === tabId);
  if (!tab?.claudeSessionId) return null;
  const id = s.addTab(tab.groupId, { cwd: tab.cwd, title: `${tab.title} (cópia)`, customTitle: true });
  markPendingFork(id, tab.claudeSessionId);
  return id;
}

/** Ensures at least one group exists and returns the group for new tabs. */
export function defaultGroupId(): string {
  const s = useStore.getState();
  const active = s.tabs.find((t) => t.id === s.activeTabId);
  if (active) return active.groupId;
  if (s.groups.some((g) => g.id === UNGROUPED_ID)) return UNGROUPED_ID;
  if (s.groups[0]) return s.groups[0].id;
  ensureUngrouped();
  return UNGROUPED_ID;
}

/** A Claude session to open, as the sessions list and a drag describe it. */
export interface SessionRef {
  id: string;
  cwd: string | null;
  title: string;
  /** A Codex or OpenCode session; none for Claude. */
  provider?: Tab["provider"] | null;
}

/**
 * Opens a saved Claude session. A session already in a tab goes to that tab.
 * Otherwise it lands in the group given, else the last group it sat in, else
 * the group whose base folder is its folder, else the catch-all group. With a
 * pane index, it opens in that pane.
 */
export function openSession(ref: SessionRef, opts: { groupId?: string; pane?: number } = {}): void {
  const s = useStore.getState();
  const existing = s.tabs.find((t) => (ref.provider ? t.agentSessionId : t.claudeSessionId) === ref.id);
  if (existing) {
    if (opts.groupId && opts.groupId !== existing.groupId) s.moveTab(existing.id, opts.groupId);
    if (opts.pane !== undefined) s.assignToPane(existing.id, opts.pane);
    else s.activateTab(existing.id);
    return;
  }
  const exists = (id: string | undefined) => !!id && s.groups.some((g) => g.id === id);
  const remembered = s.sessionGroups[ref.id];
  const byFolder = s.groups.find(
    (g) => !g.fixed && g.folderId && s.folders.find((f) => f.id === g.folderId)?.path === ref.cwd,
  )?.id;
  let groupId = [opts.groupId, remembered, byFolder].find(exists);
  if (!groupId) {
    ensureUngrouped();
    groupId = UNGROUPED_ID;
  }
  if (ref.provider) {
    // Another agent's session opens in its chat, which resumes it.
    const tabId = s.addTab(groupId, { cwd: ref.cwd, title: ref.title, customTitle: true, provider: ref.provider });
    useStore.getState().patchTab(tabId, { agentSessionId: ref.id });
    if (opts.pane !== undefined) useStore.getState().assignToPane(tabId, opts.pane);
    return;
  }
  const tabId = s.addTab(groupId, { cwd: ref.cwd, claudeSessionId: ref.id, title: ref.title, customTitle: true });
  markPendingResume([tabId]);
  if (opts.pane !== undefined) useStore.getState().assignToPane(tabId, opts.pane);
}

/** Drag payload type for a session from the sessions list. */
export const SESSION_DRAG = "application/x-claude-session";

export function sessionFromDrag(data: DataTransfer): SessionRef | null {
  const raw = data.getData(SESSION_DRAG);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SessionRef;
  } catch {
    return null;
  }
}
