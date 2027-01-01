const { missionControl } = window;
const byId = (id) => document.getElementById(id);

function element(tag, text, set = {}) {
  const made = document.createElement(tag);
  made.textContent = text;
  return Object.assign(made, set);
}

function draw({ sessions, tasks, questions }) {
  const counts = [
    ["Sessions", sessions.length],
    ["Working", sessions.filter(({ state }) => state === "working").length],
    ["Tasks to do", tasks.filter(({ status }) => status === "backlog").length],
    ["Questions", questions.length],
  ];
  byId("counts").replaceChildren(...counts.map(([label, count]) => {
    const card = element("li", label, { className: "mc-card mc-muted" });
    card.prepend(element("strong", String(count)));
    return card;
  }));
  byId("empty").hidden = sessions.length > 0;
  byId("sessions").replaceChildren(...sessions.map((session) => {
    const row = document.createElement("tr");
    const name = document.createElement("td");
    name.append(element("button", session.name, {
      type: "button",
      onclick: () => missionControl.open({ session: session.id }),
    }));
    const state = element("td", session.stateText);
    state.dataset.state = session.state;
    const task = tasks.find(({ id }) => id === session.taskId);
    row.append(name, state, element("td", session.project?.name ?? ""), element("td", task?.title ?? ""));
    return row;
  }));
}

missionControl.onChange(draw);

await missionControl.ready;
byId("note").value = await missionControl.storage.get("note") ?? "";
// Not a form: a sealed page cannot submit one, and gets no `submit` event either.
byId("save").addEventListener("click", async () => {
  await missionControl.storage.set("note", byId("note").value);
  byId("saved").textContent = "Saved";
});
