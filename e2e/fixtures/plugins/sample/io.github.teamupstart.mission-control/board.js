const { missionControl } = window;
const byId = (id) => document.getElementById(id);
const COLUMNS = [
  ["Needs you", ["needs-you"]],
  ["Working", ["starting", "working"]],
  ["Idle", ["idle"]],
  ["Other", ["stopping", "exited", "unknown"]],
];

function card(session) {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.session = session.id;
  button.textContent = session.name;
  const detail = document.createElement("small");
  detail.textContent = [session.stateText, session.project?.name].filter(Boolean).join(", ");
  button.append(detail);
  button.onclick = () => missionControl.open({ session: session.id });
  return button;
}

missionControl.onChange(({ sessions, view }) => {
  const words = view.search.trim().toLowerCase();
  const shown = sessions.filter(({ name }) => name.toLowerCase().includes(words));
  const focused = document.activeElement?.dataset.session;
  byId("search").textContent = words ? `Searching for "${words}"` : "";
  byId("empty").hidden = sessions.length > 0;
  byId("columns").replaceChildren(...COLUMNS.map(([title, states]) => {
    const column = document.createElement("section");
    column.setAttribute("aria-label", title);
    const heading = document.createElement("h2");
    heading.textContent = title;
    column.append(heading, ...shown.filter(({ state }) => states.includes(state)).map(card));
    return column;
  }));
  // Drawing again made new cards, so the one that had the keyboard gets it back.
  if (focused) document.querySelector(`[data-session="${CSS.escape(focused)}"]`)?.focus();
});

// The arrow keys walk the cards. Every other key goes on to Mission Control.
document.addEventListener("keydown", (event) => {
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
  if (!step) return;
  const cards = [...document.querySelectorAll("[data-session]")];
  const at = cards.indexOf(document.activeElement);
  cards[at < 0 ? 0 : (at + step + cards.length) % cards.length]?.focus();
  event.preventDefault();
});
