// Evidence refinement against prefix proof, terminal receipt, transcript rewrite and checkout edit races.
import { test } from "node:test";
import { PREFIX_AND_CHECKOUT_ACTIVITIES, sealsDuringActivity } from "./helpers/evidence-preflight-harness.ts";

for (const activity of PREFIX_AND_CHECKOUT_ACTIVITIES) {
  test(`evidence refinement seals the frozen transcript and checkout during ${activity}`, t => sealsDuringActivity(t, activity));
}
