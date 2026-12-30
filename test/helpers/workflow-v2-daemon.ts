import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createV2Fixture } from "./workflow-v2.ts";

// A V2 engine in a process of its own, with a Command in the middle of its work, for a test to kill.
// Arguments: its MISSION_HOME and the Command as JSON. It prints what another engine resumes from.

const [home, argv] = process.argv.slice(2);
process.env.MISSION_HOME = home;

const f = await createV2Fixture({ stages: [[{ id: "test", kind: "check", slot: "test" }], ["Ann"]] });
f.setCommand("test", JSON.parse(argv!) as string[], { maxRuns: 1 });
writeFileSync(join(f.repo, "app.txt"), "two\n");
f.bind();
await f.submit();
console.log(JSON.stringify({ id: f.id, repo: f.repo }));
setInterval(() => {}, 60_000);
