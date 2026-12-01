import { expect, test } from "../fixtures/test.ts";

/** The `hello-world` preview greets the operator under the top bar; off, nothing is drawn. */
test("the dashboard shows Hello world only while the hello-world preview is on", async ({ dashboard, daemon }) => {
  const setFlag = async (enabled: boolean) => {
    const res = await fetch(daemon.baseURL + "/api/feature-flags", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "flag", id: "hello-world", enabled }),
    });
    expect(res.ok).toBe(true);
  };
  const greeting = dashboard.getByText("Hello world", { exact: true });

  await dashboard.goto(daemon.baseURL);
  await expect(greeting).toHaveCount(0);

  await setFlag(true);
  await expect(greeting).toBeVisible();

  await setFlag(false);
  await expect(greeting).toHaveCount(0);
});
