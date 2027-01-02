// Starts every task in the backlog that has the label "acme-start", whether or not a page is open.
const { missionControl } = window;
const asked = new Set();

missionControl.onChange(({ tasks }) => {
  for (const { id, status, labels } of tasks) {
    if (status !== "backlog" || !labels.includes("acme-start") || asked.has(id)) continue;
    asked.add(id);
    // Refused or not, it is asked for once. Recent activity in Settings says what came of it.
    missionControl.act("start-task", { taskId: id }).catch(() => {});
  }
});
