import { expect, test } from "../fixtures/test.ts";

/** Opening the dashboard greets the operator with "Hello world". */
test("the dashboard shows Hello world on open", async ({ dashboard, daemon }) => {
  await dashboard.goto(daemon.baseURL);
  await expect(dashboard.getByText("Hello world", { exact: true })).toBeVisible();
});
