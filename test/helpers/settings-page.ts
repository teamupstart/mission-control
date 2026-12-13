import { createElement, type ComponentProps } from "react";
import { VOICE_FLAG } from "../../src/shared/voice.ts";
import { useFeatureFlag } from "../../src/web/useFeatureFlag.ts";
import { tourCatalog } from "../../src/web/tour/catalog.ts";
import { availableTourEntries } from "../../src/web/tour/entries.ts";
import { SettingsPage } from "../../src/web/components/SettingsPage.tsx";
import { useVoiceConfig } from "../../src/web/useVoiceConfig.ts";

export function SettingsPageFixture(props: Omit<ComponentProps<typeof SettingsPage>, "voiceConfig" | "tours">) {
  const tours = tourCatalog(availableTourEntries({ voice: useFeatureFlag(VOICE_FLAG) }));
  return createElement(SettingsPage, { ...props, tours, voiceConfig: useVoiceConfig(false) });
}
