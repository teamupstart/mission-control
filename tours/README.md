# Guided tour copy

Each guided tour has one authored Markdown file in this directory. Edit that file to change
the tour name, a stage title, or a stage description:

- `see-work.md`
- `library.md`
- `workflows.md`
- `setup.md`
- `residents.md`
- `voice-practice.md`

The H1 is the tour name. Each H2 is a stage title, and the prose below it is that stage's
description. The `stage` comment under an H2 is a stable code identifier; do not change or
remove it when editing copy. A final list in this form becomes the stage's term and definition
list:

```md
- **Label:** Description
```

An entry about an optional integration ends with a `requires` comment naming it. The entry is
shown only while that integration is offered, so the copy stays authored when the integration
is switched off. The ids are listed in `TOUR_REQUIREMENTS` in `src/web/tour/content.ts`; an
unknown id is refused.

```md
- **Pipeline:** Start an ai-conductor engineering workflow <!-- requires: ai-conductor -->
```

After editing, run `npm run tours` and commit the regenerated module. The generated TypeScript
file is build output and must not be edited by hand.

`voice-practice.md` is the copy for voice practice, a page tour rather than a guided one: each H2
is one step of the practice page, and its list is what to say. `{agent}`, `{absent}` and
`{separator}` are filled in on the page with the practice agents' call signs and the separator
word from Settings > Voice, so the copy stays right when Echo or Nova is already a real agent's
name. See [Voice practice](../docs/voice.md#voice-practice).
