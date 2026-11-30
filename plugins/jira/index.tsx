import { useEffect } from "react";
import type { PluginHost, ShellhivePlugin } from "../../src/lib/plugins";
import { useStore } from "../../src/lib/store";
import { RailIcon } from "../../src/components/RailIcon";
import { IssueList } from "./IssueList";
import { IssueView } from "./IssueView";
import { useJira } from "./state";
import manifest from "./plugin.json";
import "./jira.css";

function JiraOverlay({ host }: { host: PluginHost }) {
  const open = useJira((s) => s.open);
  // An issue open over a tab goes away with the tab.
  useEffect(
    () =>
      useStore.subscribe((s, prev) => {
        if (s.tabs === prev.tabs) return;
        const ids = new Set(s.tabs.map((t) => t.id));
        for (const tabId of Object.keys(useJira.getState().open)) if (!ids.has(tabId)) useJira.getState().hide(tabId);
      }),
    [],
  );
  return (
    <>
      {Object.entries(open).map(([tabId, key]) => (
        <IssueView key={tabId} tabId={tabId} issueKey={key} rect={host.paneRect(tabId)} />
      ))}
    </>
  );
}

const plugin: ShellhivePlugin = {
  manifest,
  Overlay: JiraOverlay,
  SideTab: {
    title: "Jira",
    Component: IssueList,
    icon: (
      <RailIcon>
        <path d="M12 3l9 9-9 9-9-9z" />
        <path d="M12 8l4 4-4 4-4-4z" />
      </RailIcon>
    ),
  },
};

export default plugin;
