import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { SetupRowId } from "../src/shared/setup-catalog.ts";
import { SetupBanner, setupBannerHref } from "../src/web/components/SetupBanner.tsx";
import { parseMissionRoute } from "../src/web/workflows/useWorkflowRoute.ts";

const onDismiss = async (): Promise<null> => null;

test("the banner renders nothing before the shared checks read lands", () => {
  assert.equal(renderToStaticMarkup(createElement(SetupBanner, { view: null, onDismiss })), "");
});

test("first launch and broken-machine banners have distinct accessible summaries", () => {
  const firstLaunch = renderToStaticMarkup(createElement(SetupBanner, {
    onDismiss,
    view: {
      rows: [],
      home: "/home/test",
      banner: { visible: true, attentionRowIds: [], attentionCount: 0 },
    },
  }));
  assert.match(firstLaunch, /aria-label="Review machine setup"/);
  assert.match(firstLaunch, /Take a quick look/);

  const broken = renderToStaticMarkup(createElement(SetupBanner, {
    onDismiss,
    view: {
      rows: [],
      home: "/home/test",
      banner: {
        visible: true,
        attentionRowIds: [{ source: "dependency", id: "gh-cli" }],
        attentionCount: 1,
      },
    },
  }));
  assert.match(broken, /aria-label="Machine setup needs attention"/);
  assert.match(broken, /1 required setup check needs attention/);
  assert.match(broken, /href="#\/settings\/setup\?anchor=setup%2Fdependency-gh-cli"/);
  assert.match(broken, /aria-label="Dismiss setup reminder"/);
});

test("Open Setup opens the first row that needs attention, and Setup itself when none does", () => {
  const banner = (attentionRowIds: SetupRowId[]) => ({ visible: true, attentionRowIds, attentionCount: attentionRowIds.length });
  assert.equal(
    setupBannerHref(banner([{ source: "derived", id: "indexed-repositories" }])),
    "#/settings/setup?anchor=setup%2Fderived-indexed-repositories",
  );
  // In the snapshot's own order, which is the order Setup draws the rows in.
  assert.equal(
    setupBannerHref(banner([{ source: "dependency", id: "gh-cli" }, { source: "derived", id: "indexed-repositories" }])),
    "#/settings/setup?anchor=setup%2Fdependency-gh-cli",
  );
  assert.equal(setupBannerHref(banner([])), "#/settings/setup");
  // The address the link writes is one the route parser reads back with its anchor.
  assert.deepEqual(
    parseMissionRoute(setupBannerHref(banner([{ source: "derived", id: "indexed-repositories" }]))),
    { page: "settings", category: "setup", anchor: "setup/derived-indexed-repositories" },
  );
});
