const { missionControl } = window;
const byId = (id) => document.getElementById(id);

const { view } = await missionControl.ready;
const { session: sessionId } = view;
missionControl.onChange(({ sessions }) => {
  byId("name").textContent = sessions.find(({ id }) => id === sessionId)?.name ?? "This session is gone";
});

function row(turn, writing = false) {
  const item = document.createElement("li");
  item.className = "mc-card";
  if (writing) item.dataset.writing = "";
  const author = document.createElement("strong");
  author.textContent = turn.author === "you" ? "You" : turn.author;
  item.append(author);
  for (const text of [turn.text, ...turn.tools.map(({ name, target }) => [name, target].filter(Boolean).join(" "))]) {
    if (!text) continue;
    const line = document.createElement("p");
    line.textContent = text;
    item.append(line);
  }
  return item;
}

missionControl.followConversation(sessionId, ({ state, reason, turns, writing, older }) => {
  byId("state").textContent = reason ?? state;
  byId("older").hidden = !older;
  byId("turns").replaceChildren(...turns.map((turn) => row(turn)), ...(writing ? [row(writing, true)] : []));
});
byId("older").addEventListener("click", async () => {
  try {
    await missionControl.loadOlder(sessionId);
  } catch (error) {
    byId("state").textContent = error.message;
  }
});
