/**
 * The Inbox mod: every request that needs the person, answered in the panel. It reads the tree
 * the Status mod keeps in Herdr's shared state for the selected daemon; it polls nothing itself
 * except that shared state, on a short timer, because a view can only create its text fields
 * outside render.
 * Plain JavaScript in a raw string; no backticks and no template placeholders.
 */

export const INBOX_IMPORTS =
  'import { View, div } from "gpui-kit";\nimport { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";';

export const INBOX_JS = String.raw`
const SYNC_MS = 400;

// ---- Pure decisions

// A Needs you row's key: a new request, or a new revision of one, is a new row.
const needKey = (need) => need.taskId + ":" + need.revision;

// The daemon's order is oldest waiting first: its needsYou sorts what waits on an answer, then
// what is blocked, each by when it last changed (needsYouOrder). The tree rows carry no
// timestamp of their own, so this keeps that order as it is and only moves the rows of the
// space's own repository to the front, each group still oldest first.
function orderNeeds(needs, cwd) {
  return homeFirst(needs, (need) => need.repoRoot, cwd);
}

// The card shown open: the person's pick while it is still there and unanswered, else the first
// one that is not answered yet.
function effectiveOpen(keys, answered, picked) {
  if (picked && keys.indexOf(picked) >= 0 && !answered.has(picked)) return picked;
  return keys.find((key) => !answered.has(key)) || null;
}

// The card delta places away from the current one, among the unanswered, staying inside the list.
function stepOpen(keys, answered, current, delta) {
  const live = keys.filter((key) => !answered.has(key));
  if (live.length === 0) return null;
  const at = live.indexOf(current);
  if (at < 0) return live[0];
  return live[Math.max(0, Math.min(live.length - 1, at + delta))];
}

// Whether a text field holds the keyboard: the set holds the keys of the fields that do.
const isTyping = (focusedFields) => focusedFields.size > 0;

const canApprove = (request) => Boolean(request) && (request.kind === "plan" || request.kind === "review") && Boolean(request.revisionHash);

// What typed text settles, by the request's kind: an answer, or the changes a plan or review needs.
const TEXT_ACTIONS = { question: "answer", plan: "request_changes", review: "reject_review" };
const APPROVE_ACTIONS = { plan: "approve_plan", review: "approve_review" };

// What a key does. stroke is the event's keystroke ("1", "a", "up", "enter"); need is the open
// card's row, or null. While a text field has the keyboard a key is the field's, never a
// shortcut: nothing here fires, so a digit typed into an answer stays an answer.
function keyAction(stroke, typing, need) {
  if (typing) return null;
  if (stroke === "up") return { type: "move", delta: -1 };
  if (stroke === "down") return { type: "move", delta: 1 };
  const request = need ? need.request : null;
  if (!request) return null;
  if (/^[1-9]$/.test(stroke)) {
    const index = Number(stroke) - 1;
    if (request.kind === "question" && index < request.options.length) return { type: "option", option: request.options[index] };
    return null;
  }
  if (stroke === "a") return canApprove(request) ? { type: "approve" } : null;
  if (stroke === "enter") return TEXT_ACTIONS[request.kind] ? { type: "send" } : null;
  return null;
}

// The daemon answer carries the separate board key alongside the selected action.
function answerBody(boardKey, need, action, fields) {
  const answer = { taskId: need.taskId, reviewId: need.request.reviewId, action: action };
  if (typeof fields.option === "string") answer.option = fields.option;
  if (typeof fields.text === "string") answer.text = fields.text;
  if (typeof fields.revision === "string") answer.revisionHash = fields.revision;
  return { key: boardKey, answer: answer };
}

// The line under an open card that says which keys work on it.
function keyHint(request) {
  if (!request) return "";
  if (request.kind === "question") return request.options.length > 0 ? "1-9 pick an option · ↑↓ move" : "↑↓ move";
  if (canApprove(request)) return "a approves · ↑↓ move";
  return "↑↓ move";
}

// ---- The view

export default class MissionControlInbox extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.profiles = [];
    this.daemonSeen = undefined;
    this.seenAt = null;
    this.ticks = 0;
    // The card the person opened, the text fields (and which hold the keyboard), and each card's state.
    this.open = null;
    this.inputs = new Map();
    this.typing = new Set();
    this.sending = new Set();
    this.answered = new Set();
    this.errors = new Map();
    this.reads = new Map();
    if (checking()) return;
    cx.spawn(async (cx) => {
      this.profiles = await loadProfiles();
      cx.notify();
    });
    cx.timer.every(SYNC_MS, (cx) => this.sync(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus") this.handle.focus();
        cx.notify();
      }
    });
  }

  profile() {
    return resolveDaemon(this.profiles, shared(KEYS.daemon));
  }

  // The selected daemon's requests, in the order drawn.
  needs() {
    const profile = this.profile();
    const state = profile ? treeStateFor(profile.id) : null;
    if (!state || !state.tree) return [];
    const here = focused();
    return orderNeeds(state.tree.needsYou, here ? here.cwd : null);
  }

  // Everything that must happen outside render: fields made for the open card, a plan fetched,
  // a toast's request opened, what left the inbox forgotten.
  sync(cx) {
    this.ticks += 1;
    const profile = this.profile();
    const daemon = shared(KEYS.daemon);
    if (daemon !== this.daemonSeen) {
      this.daemonSeen = daemon;
      this.prune(new Set());
      this.open = null;
      if (!profile || profile.id !== daemon) cx.spawn(async (cx) => { this.profiles = await loadProfiles(); cx.notify(); });
    } else if (!profile && this.ticks % 12 === 0) {
      cx.spawn(async (cx) => { this.profiles = await loadProfiles(); cx.notify(); });
    }
    const state = profile ? treeStateFor(profile.id) : null;
    const needs = this.needs();
    this.prune(new Set(needs.map(needKey)));

    const wanted = shared(KEYS.focusRequest);
    if (wanted && state && state.tree) {
      const hit = needs.find((need) => need.request && need.request.reviewId === wanted);
      if (hit) this.open = needKey(hit);
      setShared(KEYS.focusRequest, null);
    }

    const keys = needs.map(needKey);
    const openKey = effectiveOpen(keys, this.answered, this.open);
    const need = needs.find((n) => needKey(n) === openKey);
    if (need) this.prepare(cx, need);

    const at = state ? state.at : null;
    if (at !== this.seenAt || wanted) {
      this.seenAt = at;
      cx.notify();
    }
  }

  // A card that left the inbox takes its field and its state with it.
  prune(keep) {
    for (const key of Array.from(this.inputs.keys())) {
      if (keep.has(key)) continue;
      this.inputs.get(key).release();
      this.inputs.delete(key);
    }
    for (const set of [this.typing, this.sending, this.answered]) {
      for (const key of Array.from(set)) if (!keep.has(key)) set.delete(key);
    }
    for (const map of [this.errors, this.reads]) {
      for (const key of Array.from(map.keys())) if (!keep.has(key)) map.delete(key);
    }
  }

  // What an open card needs ready: its text field, and a plan's or review's full text.
  prepare(cx, need) {
    this.ensureField(need);
    const request = need.request;
    if (request && (request.kind === "plan" || request.kind === "review")) this.loadRead(cx, need);
  }

  ensureField(need) {
    const key = needKey(need);
    const request = need.request;
    if (!request || this.inputs.has(key)) return;
    const takesText = request.kind === "plan" || request.kind === "review" || (request.kind === "question" && request.allowsText);
    if (!takesText) return;
    const input = InputState.new({ placeholder: request.kind === "question" ? "Type an answer" : "What should change?" });
    input.on("submit", (_e, cx) => this.sendText(cx, need));
    input.on("focus", () => void this.typing.add(key));
    input.on("blur", () => void this.typing.delete(key));
    this.inputs.set(key, input);
  }

  loadRead(cx, need) {
    const key = needKey(need);
    if (this.reads.has(key)) return;
    this.reads.set(key, { state: "loading" });
    const profile = this.profile();
    cx.spawn(async (cx) => {
      const got = await daemonCall(profile, "/dispatch/herdr/requests/" + encodeURIComponent(need.request.reviewId), CALL_TIMEOUT_MS);
      if (got.ok && typeof got.value.text === "string") this.reads.set(key, { state: "ready", text: got.value.text });
      else this.reads.set(key, { state: "error", error: got.error || troubleFor(got).title });
      cx.notify();
    });
  }

  setOpen(cx, key) {
    if (!key) return;
    this.open = key;
    const need = this.needs().find((n) => needKey(n) === key);
    if (need) this.prepare(cx, need);
    this.handle.focus();
    cx.notify();
  }

  // Send one answer with the install's key; the daemon settles it as the Claude Code
  // pane's would. The card shows as answered at once and comes back with the daemon's words if
  // the daemon refuses.
  answer(cx, need, action, fields) {
    const key = needKey(need);
    if (this.sending.has(key)) return;
    const profile = this.profile();
    if (!profile || !profile.key) {
      this.errors.set(key, "These panels can't answer yet. Run Setup in Mission Control again.");
      cx.notify();
      return;
    }
    this.sending.add(key);
    this.errors.delete(key);
    this.answered.add(key);
    cx.notify();
    cx.spawn(async (cx) => {
      const got = await daemonCall(profile, "/dispatch/herdr/answers", ANSWER_TIMEOUT_MS, answerBody(profile.key, need, action, fields));
      this.sending.delete(key);
      if (!got.ok) {
        this.answered.delete(key);
        this.open = key;
        this.errors.set(key, got.error || "The answer wasn't sent. Try again.");
      }
      cx.notify();
    });
  }

  // The field's Send, or Enter in it: an answer to a question, or the changes a plan or review needs.
  sendText(cx, need) {
    const input = this.inputs.get(needKey(need));
    const typed = input ? input.value().trim() : "";
    const action = need.request ? TEXT_ACTIONS[need.request.kind] : null;
    if (!typed || !action) return;
    this.answer(cx, need, action, { text: typed });
  }

  approve(cx, need) {
    if (!canApprove(need.request)) return;
    this.answer(cx, need, APPROVE_ACTIONS[need.request.kind], { revision: need.request.revisionHash });
  }

  dashboard(need) {
    const state = shared(KEYS.tree);
    exec("open", [dashboardLink(state && state.tree, need.link)]).catch(() => null);
  }

  onKey(event, cx) {
    const needs = this.needs();
    const keys = needs.map(needKey);
    const openKey = effectiveOpen(keys, this.answered, this.open);
    const need = needs.find((n) => needKey(n) === openKey) || null;
    const action = keyAction(event.keystroke, isTyping(this.typing), need);
    if (!action) return;
    if (action.type === "option") this.answer(cx, need, "answer", { option: action.option });
    else if (action.type === "approve") this.approve(cx, need);
    else if (action.type === "send") this.sendText(cx, need);
    else if (action.type === "move") this.setOpen(cx, stepOpen(keys, this.answered, openKey, action.delta));
  }

  field(t, need, label, primary) {
    const key = needKey(need);
    const input = this.inputs.get(key);
    if (!input) return null;
    return h_flex().gap(6).items_center()
      .child(div().flex_1().min_w(0).child(Input.new(input).h(28).px(8).rounded(7).border_1()
        .border_color(t.input || t.border).bg(t.background).text_size(12).text_color(t.foreground)))
      .child(button(t, "send-" + key, label, primary, (cx) => this.sendText(cx, need)));
  }

  // A plan's or review's text, rendered as Markdown in a reading area of its own.
  reading(t, need) {
    const key = needKey(need);
    const read = this.reads.get(key);
    if (!read || read.state === "loading") return note(t, "Loading…");
    if (read.state === "error") {
      return v_flex().gap(2)
        .child(div().whitespace_normal().text_size(11.5).text_color(t.blocked).child(read.error))
        .when(Boolean(need.request.summary), (el) => el.child(div().whitespace_normal().text_size(11.5).text_color(t.dim).child(need.request.summary)));
    }
    return v_flex().id("read-" + key).max_h(300).p(8).rounded(7).border_1().border_color(t.border).bg(t.background)
      .overflow_y_scrollbar()
      .child(TextView.markdown("md-" + key, read.text).selectable(true).text_size(12.5).text_color(t.foreground));
  }

  // What an open request offers: its question and options, or the plan to read with Approve and
  // Request changes, or the dashboard for what only the dashboard settles.
  controls(t, need) {
    const key = needKey(need);
    const request = need.request;
    const body = v_flex().pl(27).pr(8).pb(10).gap(8);
    if (!request) {
      return body.child(h_flex().gap(6).child(button(t, "dash-" + key, "Open in dashboard", true, () => this.dashboard(need))));
    }
    const isText = request.kind === "plan" || request.kind === "review";
    if (request.question && !isText) body.child(div().whitespace_normal().text_size(12.5).text_color(t.foreground).child(request.question));
    if (request.kind === "dashboard") {
      if (request.summary) body.child(div().whitespace_normal().text_size(11.5).text_color(t.dim).child(request.summary));
      body.child(h_flex().gap(6).child(button(t, "dash-" + key, "Open in dashboard", true, () => this.dashboard(need))));
    } else if (request.kind === "question") {
      if (request.options.length > 0) {
        body.child(h_flex().flex_wrap().gap(6).children(request.options.map((option, i) =>
          button(t, "opt-" + key + "-" + i, i < 9 ? String(i + 1) + "  " + option : option, false, (cx) => this.answer(cx, need, "answer", { option: option })))));
      }
      const field = request.allowsText ? this.field(t, need, "Send", true) : null;
      if (field) body.child(field);
    } else {
      body.child(this.reading(t, need));
      const approve = canApprove(request) ? button(t, "approve-" + key, "Approve", true, (cx) => this.approve(cx, need)) : null;
      if (approve) body.child(h_flex().gap(6).child(approve));
      const field = this.field(t, need, "Request changes", false);
      if (field) body.child(field);
    }
    if (this.sending.has(key)) body.child(div().text_size(11.5).text_color(t.dim).child("Sending…"));
    const error = this.errors.get(key);
    if (error) body.child(div().whitespace_normal().text_size(11.5).text_color(t.blocked).child(error));
    const hint = keyHint(request);
    if (hint) body.child(div().text_size(11).text_color(t.dim).child(hint));
    return body;
  }

  // One line: what it is, and what it is waiting for.
  header(t, need, open) {
    const key = needKey(need);
    return h_flex().id("need-" + key).px(8).py(5).gap(8).flex_none().rounded(8).items_center()
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.setOpen(cx, key))
      .child(dot(t, t.blocked))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(13).text_color(t.foreground).child(need.title))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(need.line)))
      .child(div().flex_none().text_color(t.dim).child(open ? "▾" : "▸"));
  }

  rows(t, needs) {
    const keys = needs.map(needKey);
    const openKey = effectiveOpen(keys, this.answered, this.open);
    const rows = [];
    for (const need of needs) {
      const key = needKey(need);
      if (this.answered.has(key)) {
        rows.push(h_flex().id("answered-" + key).px(8).py(5).gap(8).flex_none().items_center()
          .child(div().text_color(t.done).child("✓"))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.dim).child("Answered · " + need.title)));
        continue;
      }
      const open = key === openKey;
      rows.push(this.header(t, need, open));
      if (open) rows.push(this.controls(t, need));
    }
    return rows;
  }

  render(cx) {
    const t = theme();
    const profile = this.profile();
    const state = profile ? treeStateFor(profile.id) : null;
    const tree = state && state.tree ? state.tree : null;
    const needs = this.needs();
    const waiting = needs.filter((need) => !this.answered.has(needKey(need))).length;
    return v_flex()
      .id("root")
      .size_full()
      .min_h(0)
      .bg(t.surface)
      .track_focus(this.handle)
      .on_key_down((event, cx) => this.onKey(event, cx))
      .child(heading(t, "Inbox", tree ? waiting : null, waiting > 0 ? t.blocked : null))
      .when(!tree, (el) => el.child(treeProblem(t, this.profiles, profile, state)))
      .when(Boolean(tree) && needs.length === 0, (el) => el.child(note(t, "Nothing needs you.")))
      .child(v_flex().id("inbox-list").flex_1().min_h(0).px(8).overflow_y_scrollbar().children(this.rows(t, needs)));
  }
}
`;
