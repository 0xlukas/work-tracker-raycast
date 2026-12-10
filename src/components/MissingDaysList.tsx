import { Action, ActionPanel, Color, Icon, List } from "@raycast/api";
import { useCachedPromise } from "@raycast/utils";
import { useCallback, useMemo } from "react";
import { recordAbsences } from "../lib/absences";
import { listAbsenceCategories, listDaysWithoutEntries } from "../lib/api";
import { formatDay, formatHours } from "../lib/format";
import type { AbsenceCategory, MissingDay } from "../lib/types";
import { CommonActions, ErrorEmptyView, useWorkTracker } from "../lib/ui";
import { AbsenceForm } from "./AbsenceForm";
import { DayView } from "./DayView";
import { EntryForm } from "./EntryForm";

/** Past working days without entries or absence, most recent first (WorkTracker's list). */
export function MissingDaysList() {
  const {
    data: days,
    isLoading: isDaysLoading,
    error: daysError,
    revalidate: revalidateDays,
  } = useWorkTracker(listDaysWithoutEntries, []);
  const {
    data: allCategories,
    isLoading: isCategoriesLoading,
    error: categoriesError,
    revalidate: revalidateCategories,
  } = useCachedPromise(listAbsenceCategories, [], { keepPreviousData: true, onError: () => undefined });

  const revalidate = useCallback(() => {
    revalidateDays();
    revalidateCategories();
  }, [revalidateDays, revalidateCategories]);

  const categories = useMemo(() => (allCategories ?? []).filter((c) => !c.archived), [allCategories]);
  const error = daysError ?? (days ? undefined : categoriesError);
  const isLoading = isDaysLoading || (!allCategories && isCategoriesLoading);

  return (
    <List isLoading={isLoading} navigationTitle="Days Without Entries">
      {error ? (
        <ErrorEmptyView error={error} onRetry={revalidate} />
      ) : (
        <>
          <List.Section title="Days Without Entries" subtitle={days?.length ? String(days.length) : undefined}>
            {days?.map((day) => (
              <MissingDayItem
                key={day.date}
                day={day}
                categories={categories}
                allCategories={allCategories}
                onChange={revalidateDays}
                onRefresh={revalidate}
              />
            ))}
          </List.Section>
          {days && days.length === 0 && (
            <List.EmptyView
              icon={{ source: Icon.CheckCircle, tintColor: Color.Green }}
              title="All caught up"
              description="Every past working day has entries or an absence."
            />
          )}
        </>
      )}
    </List>
  );
}

function MissingDayItem({
  day,
  categories,
  allCategories,
  onChange,
  onRefresh,
}: {
  day: MissingDay;
  categories: AbsenceCategory[];
  allCategories: AbsenceCategory[] | undefined;
  onChange: () => void;
  onRefresh: () => void;
}) {
  async function record(category: AbsenceCategory, halfDay: boolean) {
    await recordAbsences({
      from: day.date,
      to: day.date,
      category: category.category_id ?? category.category,
      categoryName: category.category_name ?? category.category,
      halfDay,
      onChange,
    });
  }

  return (
    <List.Item
      icon={{ source: Icon.Calendar, tintColor: Color.Orange }}
      title={formatDay(day.date, "short")}
      subtitle={day.date.slice(0, 4)}
      keywords={[day.weekday, day.date]}
      accessories={[{ text: `${formatHours(day.expected)} expected` }]}
      actions={
        <ActionPanel>
          <Action.Push title="Add Entry" icon={Icon.Plus} target={<EntryForm date={day.date} onSaved={onChange} />} />
          <ActionPanel.Submenu title="Record Absence" icon={Icon.Airplane} shortcut={{ modifiers: ["cmd"], key: "b" }}>
            {categories.map((category) => (
              <Action
                key={category.category_id ?? category.category}
                title={category.category_name ?? category.category}
                onAction={() => record(category, false)}
              />
            ))}
          </ActionPanel.Submenu>
          <ActionPanel.Submenu title="Record Half-Day Absence" icon={Icon.Airplane}>
            {categories.map((category) => (
              <Action
                key={category.category_id ?? category.category}
                title={category.category_name ?? category.category}
                onAction={() => record(category, true)}
              />
            ))}
          </ActionPanel.Submenu>
          <Action.Push
            title="Record Absence for Several Days…"
            icon={Icon.Calendar}
            target={<AbsenceForm from={day.date} initialCategories={allCategories} onSaved={onChange} />}
          />
          <Action.Push
            title="Show Day"
            icon={Icon.List}
            shortcut={{ modifiers: ["cmd"], key: "d" }}
            target={<DayView initialDay={day.date} />}
          />
          <CommonActions onRefresh={onRefresh} />
        </ActionPanel>
      }
    />
  );
}
