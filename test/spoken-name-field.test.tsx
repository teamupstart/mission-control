import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { SpokenNameField, spokenNameVerdict } from "../src/web/components/SpokenNameField.tsx";
import { WakeWordHintContext } from "../src/web/lib/agent-names.ts";

// The spoken-name field's verdict is announced through a polite status region that stays mounted,
// so a screen reader hears a change of warnings while the operator types, without moving focus.

test("the verdict is the meter's: Distinctive, every warning's label, or nothing while blank", () => {
  assert.equal(spokenNameVerdict("Atlas Prime", []), "Distinctive");
  assert.equal(spokenNameVerdict("  Stevie ", [{ name: "Steve" }]), "Sounds like Steve");
  assert.equal(spokenNameVerdict("Stop", [{ name: "Stopp" }]), "Voice command, Sounds like Stopp, Everyday word, Very short");
  assert.equal(spokenNameVerdict("   ", [{ name: "Steve" }]), "");
});

test("the field carries its verdict in a polite status region, mounted even while blank", () => {
  const field = (value: string) => renderToStaticMarkup(
    <SpokenNameField label="Call sign" value={value} onChange={() => {}} roster={[{ name: "Steve" }]} placeholder="e.g. Atlas" />,
  );
  assert.match(field("Stevie"), /<span role="status" aria-live="polite" class="sr-only">Sounds like Steve<\/span>/);
  assert.match(field(""), /<span role="status" aria-live="polite" class="sr-only"><\/span>/);
});

test("the preview shows how the name is said, with the wake word while it is needed", () => {
  const preview = (wakeWord?: string) => renderToStaticMarkup(
    <WakeWordHintContext.Provider value={wakeWord}>
      <SpokenNameField label="Call sign" value="Stevie" onChange={() => {}} roster={[]} placeholder="e.g. Atlas" />
    </WakeWordHintContext.Provider>,
  );
  assert.match(preview("Houston"), /<span>Houston, <b>Stevie,<\/b> check the build<\/span>/);
  assert.match(preview(), /<span><b>Stevie,<\/b> check the build<\/span>/);
});

test("a name the daemon will refuse for the wake word is never called distinctive", () => {
  const field = (wakeWord?: string, referenceName = false) => renderToStaticMarkup(
    <WakeWordHintContext.Provider value={wakeWord}>
      <SpokenNameField label="Call sign" value="Hueston" onChange={() => {}} roster={[]} placeholder="e.g. Atlas" referenceName={referenceName} />
    </WakeWordHintContext.Provider>,
  );
  const clash = field("Houston");
  assert.match(clash, /aria-valuenow="0" aria-valuetext="0 of 4: Sounds like the wake word"/);
  assert.match(clash, /class="sr-only">Sounds like the wake word<\/span>/);
  assert.match(clash, /“Hueston” sounds the same as the wake word “Houston”\. Choose another call sign, or change the wake word in Settings &gt; Voice &gt; Listening\./);
  assert.match(field("Houston", true), /Choose another reference name/);
  assert.match(field("Jupiter"), /class="sr-only">Distinctive<\/span>/);
  assert.match(field(), /class="sr-only">Distinctive<\/span>/);
});
