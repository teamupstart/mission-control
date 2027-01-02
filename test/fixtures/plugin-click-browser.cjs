// The desktop app's side of `ui-plugin-click-electron.test.ts`. It prints what happened. The test judges it.
const { ipcMain } = require("electron");
const { input, until, openWindow, driveDashboard, forgetClicks, report } = require("./plugin-electron-driver.cjs");
const clicks = require(input.clicks);

report(async () => {
  const window = await openWindow(input.origin);
  const grants = [];
  for (const [channel, arm] of Object.entries({
    "mission:session-control-click": clicks.armSessionControlAuthorization,
    "mission:session-settings-click": clicks.armSessionSettingsAuthorization,
    "mission:resident-launch-click": clicks.armResidentLaunchAuthorization,
    "mission:workflow-decision-click": clicks.armWorkflowDecisionAuthorization,
    "mission:product-issue-report-click": clicks.armProductIssueAuthorization,
  })) {
    clicks.serveDashboardClick(ipcMain, channel, () => window.webContents, (asked) => {
      const granted = arm(asked);
      grants.push({ channel, input: asked, granted });
      return granted;
    });
  }
  const { dashboard, pluginFrame, show, click, clickPage, press, activeElement } = await driveDashboard(window);
  const frame = await show(input.plugin, "page");
  const background = await until("the background page is there", () => pluginFrame("background"));
  await until("the background page has data", () => background.executeJavaScript("missionControl.data !== null"));

  const ask = (where, name, asked) => where.executeJavaScript(`act(${JSON.stringify(name)}, ${JSON.stringify(asked)})`);
  const control = { sessionId: "s1", enabled: true };
  const issue = { type: "bug", title: "A title", details: "Some details" };
  const answers = {};
  const afterInput = async (calls, touch) => {
    await forgetClicks();
    await frame.executeJavaScript(`onNext(...${JSON.stringify(calls)})`);
    await touch();
    return until("the page has its answers", () => frame.executeJavaScript("window.answers"));
  };
  const afterClick = (...calls) => afterInput(calls, () => clickPage(frame));

  await forgetClicks();
  answers.withoutClick = await ask(frame, "set-session-control", control);
  answers.issueWithoutClick = await ask(frame, "report-issue", issue);
  answers.message = await ask(frame, "send-message", { sessionId: "s1", text: "from the page" });
  answers.backgroundMessage = await ask(background, "send-message", { sessionId: "s1", text: "from the background" });

  for (const [name, asked] of [
    ["set-session-control", control],
    ["set-session-settings", { enabled: true }],
    ["launch-resident", { resident: "night watch" }],
    ["record-decision", { runId: "r1", decision: "Ship it" }],
    ["report-issue", issue],
  ]) {
    [answers[name]] = await afterClick([name, asked]);
    // At once, while the browser still counts that click.
    if (name === "set-session-control") answers.sameClickAgain = await ask(frame, name, { ...control, enabled: false });
  }
  const both = await afterClick(["set-session-control", control], ["set-session-settings", { enabled: false }]);
  // The click was in this plugin's own visible page, and its background page asks.
  await forgetClicks();
  await clickPage(frame);
  answers.background = await ask(background, "set-session-control", control);
  [answers.keyPress] = await afterInput([["set-session-control", { ...control, sessionId: "s2" }]], () => press("a"));

  // The dashboard is used, and then the frame takes the focus by itself.
  const takeFocus = async () => {
    await frame.executeJavaScript("takeFocus()");
    await until("the frame has taken focus", async () => await activeElement() === "IFRAME");
  };
  await forgetClicks();
  await click(50, 20);
  await takeFocus();
  answers.afterDashboardClick = await ask(frame, "set-session-control", control);
  await forgetClicks();
  await dashboard("document.querySelector('button').focus()");
  await press("a");
  await takeFocus();
  answers.afterDashboardKey = await ask(frame, "set-session-control", control);
  return { answers, both, grants };
});
