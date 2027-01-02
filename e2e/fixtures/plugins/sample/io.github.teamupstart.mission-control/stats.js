const { missionControl } = window;
const byId = (id) => document.getElementById(id);

function element(tag, text, set = {}) {
  const made = document.createElement(tag);
  made.textContent = text;
  return Object.assign(made, set);
}

/** Make one change and say what came of it. */
async function act(operation, input) {
  byId("result").textContent = "…";
  try {
    const result = await missionControl.act(operation, input);
    byId("result").textContent = `Done: ${operation} ${JSON.stringify(result)}`;
  } catch ({ code, message }) {
    byId("result").textContent = `${code}: ${message}`;
  }
}
const button = (text, onclick) => element("button", text, { type: "button", onclick });

/** An approval, or one button for each choice of a question with a single part. */
function answers({ id, kind, parts }) {
  if (kind === "approval") return [button("Approve", () => act("answer-question", { questionId: id, approved: true }))];
  if (kind !== "question" || parts.length !== 1) return [button("Open", () => missionControl.open({ question: id }))];
  const [part] = parts;
  return part.choices.map((choice) =>
    button(choice.label, () => act("answer-question", { questionId: id, parts: [{ id: part.id, choices: [choice.id] }] })));
}

function drawQuestions(questions) {
  byId("questions").replaceChildren(...questions.map((question) => {
    const row = element("li", question.parts[0]?.text ?? question.title);
    row.append(...answers(question));
    return row;
  }));
}

function drawSessionChoices(sessions) {
  const chosen = byId("session").value;
  byId("session").replaceChildren(...sessions.map(({ id, name }) => element("option", name, { value: id, selected: id === chosen })));
}

function draw({ sessions, tasks, questions }) {
  drawQuestions(questions);
  drawSessionChoices(sessions);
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
byId("send").addEventListener("click", () => act("send-message", { sessionId: byId("session").value, text: byId("text").value }));
byId("run").addEventListener("click", () => act(byId("operation").value, JSON.parse(byId("input").value)));

await missionControl.ready;
byId("note").value = await missionControl.storage.get("note") ?? "";
// Not a form: a sealed page cannot submit one, and gets no `submit` event either.
byId("save").addEventListener("click", async () => {
  await missionControl.storage.set("note", byId("note").value);
  byId("saved").textContent = "Saved";
});
