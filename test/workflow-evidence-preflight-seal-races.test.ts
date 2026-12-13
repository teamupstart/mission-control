// Evidence refinement against sealing races from the first receipt through the first transcript open.
import { test } from "node:test";
import { SEAL_RACE_ACTIVITIES, sealsDuringActivity } from "./helpers/evidence-preflight-harness.ts";

for (const activity of SEAL_RACE_ACTIVITIES) {
  test(`evidence refinement seals the frozen transcript and checkout during ${activity}`, t => sealsDuringActivity(t, activity));
}
