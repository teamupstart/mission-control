import { CommandsSection } from "./CommandsSection.tsx";
import { EvidenceSection } from "./EvidenceSection.tsx";
import { FindingsSection } from "./FindingsSection.tsx";
import { HappenedSection } from "./HappenedSection.tsx";
import { MessagesSection } from "./MessagesSection.tsx";
import { NotesSection } from "./NotesSection.tsx";
import { PullRequestsSection } from "./PullRequestsSection.tsx";
import { RoundsSection } from "./RoundsSection.tsx";
import type { V2SectionProps } from "./section.ts";
import { SentSection } from "./SentSection.tsx";
import { StagesSection } from "./StagesSection.tsx";
import { StateSection } from "./StateSection.tsx";

/** The run page from top to bottom, one file each. Add a section here. */
export const V2_RUN_SECTIONS: ReadonlyArray<{
  id: string;
  Section: (props: V2SectionProps) => React.JSX.Element | null;
}> = [
  { id: "state", Section: StateSection },
  { id: "messages", Section: MessagesSection },
  { id: "pull-requests", Section: PullRequestsSection },
  { id: "findings", Section: FindingsSection },
  { id: "stages", Section: StagesSection },
  { id: "commands", Section: CommandsSection },
  { id: "notes", Section: NotesSection },
  { id: "rounds", Section: RoundsSection },
  { id: "evidence", Section: EvidenceSection },
  { id: "sent", Section: SentSection },
  { id: "happened", Section: HappenedSection },
];
