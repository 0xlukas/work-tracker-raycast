import {
  Action,
  ActionPanel,
  Alert,
  Color,
  Form,
  Icon,
  Keyboard,
  List,
  confirmAlert,
  showHUD,
  popToRoot,
} from "@raycast/api";
import { useForm } from "@raycast/utils";
import { useState } from "react";
import { discardTimer, getOverview, listProjects, startTimer, stopTimer } from "../lib/api";
import { formatHours, nowRounded, parseTimeInput, relativeDay, shortMoment, zurichToday } from "../lib/format";
import type { Entry, Project } from "../lib/types";
import { CommonActions, ErrorEmptyView, perform, projectIcon, showError, useWorkTracker } from "../lib/ui";

const nameCollator = new Intl.Collator();

async function load() {
  const [overview, projects] = await Promise.all([getOverview(), listProjects()]);
  // Most recently worked on first, like the projects WorkTracker suggests.
  projects.sort((a, b) => {
    const aWorked = a.last_worked ?? "";
    const bWorked = b.last_worked ?? "";
    if (aWorked !== bWorked) return bWorked > aWorked ? 1 : -1;
    return nameCollator.compare(a.name, b.name);
  });
  return { timer: overview.timer, projects };
}

function savedMessage(saved: Entry[], note?: string): string {
  if (saved.length === 0) return note ?? "Nothing to save";
  const hours = saved.reduce((sum, entry) => sum + entry.hours, 0);
  return `Saved ${formatHours(hours)}${saved.length > 1 ? ` in ${saved.length} entries` : ""}`;
}

/** Start WorkTracker's timer for a project, or stop it. */
export function TimerList() {
  const { data, isLoading, error, revalidate } = useWorkTracker(load, []);
  const timer = data?.timer;
  const today = zurichToday();

  /** True when it worked; the HUD then closes the window. */
  async function start(project: Project, at?: string): Promise<boolean> {
    try {
      const result = await startTimer(project.name, at);
      await showHUD(`⏱ ${result.message || `Timer started for ${project.name}`}`);
      return true;
    } catch (error) {
      await showError(error);
      return false;
    }
  }

  async function stop(at?: string): Promise<boolean> {
    try {
      const result = await stopTimer(at);
      await showHUD(`Timer stopped · ${savedMessage(result.saved, result.note)}`);
      return true;
    } catch (error) {
      await showError(error);
      return false;
    }
  }

  async function discard() {
    const confirmed = await confirmAlert({
      title: "Discard the timer?",
      message: "The time since it started isn't saved.",
      primaryAction: { title: "Discard", style: Alert.ActionStyle.Destructive },
    });
    if (!confirmed) return;
    await perform(
      "Discarding timer…",
      () => discardTimer(),
      () => ({ title: "Timer discarded" }),
    );
    revalidate();
  }

  return (
    <List isLoading={isLoading} navigationTitle="Timer" searchBarPlaceholder="Start the timer for…">
      {error ? (
        <ErrorEmptyView error={error} onRetry={revalidate} />
      ) : (
        <>
          {timer?.running && (
            <List.Section title="Running">
              <List.Item
                icon={{ source: Icon.Stopwatch, tintColor: Color.Red }}
                title={timer.project ?? "No project"}
                subtitle={`since ${shortMoment(timer.started, today)}`}
                keywords={["stop", "running"]}
                accessories={[{ tag: { value: formatHours(timer.elapsed_hours), color: Color.Red } }]}
                actions={
                  <ActionPanel>
                    <Action title="Stop Timer" icon={Icon.Stop} onAction={() => stop()} />
                    <Action.Push
                      title="Stop at…"
                      icon={Icon.Clock}
                      shortcut={{ modifiers: ["cmd"], key: "t" }}
                      target={<TimeForm title="Stop Timer" onSubmit={(at) => stop(at)} />}
                    />
                    <Action
                      title="Discard Timer"
                      icon={Icon.XMarkCircle}
                      style={Action.Style.Destructive}
                      shortcut={Keyboard.Shortcut.Common.Remove}
                      onAction={discard}
                    />
                    <CommonActions onRefresh={revalidate} />
                  </ActionPanel>
                }
              />
            </List.Section>
          )}
          <List.Section title={timer?.running ? "Switch to" : "Start for"}>
            {data?.projects.map((project) => (
              <List.Item
                key={project.id}
                icon={projectIcon(project.color)}
                title={project.name}
                accessories={
                  project.timer_running
                    ? [{ tag: { value: "Running", color: Color.Red } }]
                    : project.last_worked
                      ? [{ text: relativeDay(project.last_worked, today), tooltip: "Last worked on" }]
                      : []
                }
                actions={
                  <ActionPanel>
                    <Action
                      title={timer?.running ? `Switch to ${project.name}` : "Start Timer"}
                      icon={Icon.Play}
                      onAction={() => start(project)}
                    />
                    <Action.Push
                      title="Start at…"
                      icon={Icon.Clock}
                      shortcut={{ modifiers: ["cmd"], key: "t" }}
                      target={
                        <TimeForm title={`Start Timer for ${project.name}`} onSubmit={(at) => start(project, at)} />
                      }
                    />
                    {timer?.running && <Action title="Stop Timer" icon={Icon.Stop} onAction={() => stop()} />}
                    <CommonActions onRefresh={revalidate} />
                  </ActionPanel>
                }
              />
            ))}
          </List.Section>
          {data && data.projects.length === 0 && (
            <List.EmptyView icon={Icon.Folder} title="No projects yet" description="Create one in WorkTracker." />
          )}
        </>
      )}
    </List>
  );
}

/** Ask for the time the timer started or stopped, when it wasn't now. */
function TimeForm({ title, onSubmit }: { title: string; onSubmit: (at: string) => Promise<boolean> }) {
  const [initialValues] = useState(() => ({ time: nowRounded(5) }));
  const { handleSubmit, itemProps } = useForm<{ time: string }>({
    initialValues,
    validation: { time: (value) => (value && parseTimeInput(value) ? undefined : "Use HH:MM, e.g. 08:30") },
    async onSubmit(values) {
      // On success the window closes; when WorkTracker refuses, the form stays with the typed time.
      if (await onSubmit(parseTimeInput(values.time)!)) await popToRoot({ clearSearchBar: true });
      else return false;
    },
  });
  return (
    <Form
      navigationTitle={title}
      actions={
        <ActionPanel>
          <Action.SubmitForm title={title} icon={Icon.Check} onSubmit={handleSubmit} />
        </ActionPanel>
      }
    >
      <Form.TextField title="Time Today" placeholder="08:30" info="HH:MM today, in Zurich time" {...itemProps.time} />
    </Form>
  );
}
