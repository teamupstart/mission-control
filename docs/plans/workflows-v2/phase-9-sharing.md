# Phase 9. Sharing

Builds section 8 of [the plan](plan.md). [All phases and the contracts they share](phased-plan.md).

## 1. Outcome

Export saves a V2 workflow as one JSON file with everything it needs. Import shows what is in a file, then adds it as a published workflow, ready to use. Importing the same file twice adds nothing the second time except the workflow itself.

## 2. Before you start

**Needs:** phase 7. Phases 4, 5, 6 and 8 can be built at the same time.

**Nothing to settle first.**

## 3. Scope

**In:** the file format, matching, three routes, the two Library buttons, the preview, and warnings.

**Out:** V1 workflows, which have Copy to V2 instead. V1's version download, which stays as it is. A gallery or website.

## 4. What the code looks like today

- Nothing imports a workflow. V1's version download is one published version, without the workflow's name.
- These can be used as they are: `canonicalJson` (`src/shared/shaping.ts`), `validateDraft`, `workflowGraphWarnings`, `WorkflowLayoutNodeSchema`, `holdingEffects`, `inTransaction` and `trialWrite`. `runWrite` in `library-mcp.ts` shows how they fit together.
- Archived Personas, Session Actions and workflows keep their names.
- Today's create schemas drop unknown fields without saying so. The file needs strict ones.
- A Persona's `provenance` holds a path on this machine, and re-import reads that path. A file must never set it.
- Publishing embeds each Persona's full text once per judge that uses it. A draft that fits can become too large to publish.

## 5. Steps

1. **Format** (`src/shared/workflow-v2/share.ts`), as in the plan's section 8. Strict schemas, every list bounded, and at most `WORKFLOW_BODY_MAX_BYTES`. The graph is an ordinary draft graph, except that its Persona and Session Action ids are keys inside the file.
2. **Hashes.** SHA-256 of `canonicalJson`. For a Persona: guidance, provider, model and effort. For a Session Action: its text, required skill and how it ends. Names, descriptions and file access are not part of it.
3. **Export.** `GET /api/workflows/:id/share`, with an optional version. The default is the saved draft. Every Persona and Session Action goes in once, built-in ones too, with `builtinId` as a hint. It lists the slots it uses, but no command lines, paths or trusted repositories.
4. **Preview.** `POST /api/workflows/import/preview`, saving nothing.
   - Check the header first: wrong format, newer format, a V1 file and the flag being off each get their own sentence. An unknown field or step type is refused by name.
   - Recalculate the hashes. A difference is shown as "edited after export", and doesn't stop the import.
   - Clear a provider, model or effort you don't have, then reuse something you have with the same hash, preferring the same built-in id, then the same name, then the oldest. Otherwise it will be created.
   - A taken name becomes "Name (imported)", then "Name (imported) 2". Move `nextWorkflowName` to shared code for this.
   - Run `validateDraft` and `workflowGraphWarnings`, and work out the published size.
   - Return the decisions, the full text of every Persona and Session Action, the warnings, and a fingerprint of the whole plan.
5. **Confirm.** `POST /api/workflows/import` with the fingerprint and the boxes you ticked. It works the plan out again inside the transaction. If anything changed it answers 409 and shows the preview again. Otherwise it creates everything through the managers' own `create` methods and publishes the workflow.
6. **File access.** A Persona that asks for it is created without it unless its box is ticked. A reused Persona keeps the access it has and gets no box, and the preview says which that is.
7. **Warnings:** a missing skill, a slot with no command, a provider, model or effort you don't have (cleared to the default), live delivery in a repository that isn't trusted, something renamed, a built-in whose text differs from yours, and a file that would be too large to publish. Only the last one stops the import, and so does anything publishing refuses, such as a Command before phase 4 has merged.
8. **Screens.** **Export** on a V2 workflow, with a choice between the draft and a published version. **Import** in the Library opens the preview, with full texts, boxes and warnings, then **Add workflow**.
9. Add the routes to the lists that check route files, and write the format down in `docs/workflows-v2.md`.

## 6. Data

No schema change. Imported rows get new ids and are ordinary rows afterwards. A later format gets the next `formatVersion`, and a daemon refuses a version it doesn't know.

## 7. Tests and checks

- `test/workflow-v2-share.test.ts`: export and import between two empty homes gives the same graph, settings and hashes. A second import creates only the workflow, also when the first cleared a model. One test per warning, per refusal and per naming rule, and one where a Persona changes between preview and confirm.
- `test/workflow-v2-share-safety.test.ts`: a file that asks for access, sets `provenance`, adds a command line, a path, or an unknown field. None of them reaches the database.
- Browser spec `workflows-v2-sharing.spec.ts`: export, delete, import, bind and run. Then the access box on and off, and an edited file. The dialog calls `expectContentClearsBorder`.
- Then typecheck, lint, konsistent, build and smoke.

## 8. Done when

- A workflow exported from one Mission Control home imports into an empty one and runs.
- A second import creates no second copy of any Persona or Session Action.
- Every warning and refusal has a test, and an import never gives file access by itself.

## 9. What later phases rely on

The file format and the hashes. Phase 12 uses neither for V1's old runs, which are saved in their own format.

## 10. Audit

- An import ends in a published workflow because you chose that. The preview is therefore the only look you get, so it shows every text in full.
- Phase 8 works beside this one. Both add a button to the Library's row, in different files.
