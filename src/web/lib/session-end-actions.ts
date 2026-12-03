import type { Session } from "@shared/types.ts";

/** The action bar, shortcuts and confirmation dialogs share the same ownership decision. */
export function sessionEndActions(session: Session, preview: boolean) {
  const episode = session.managedEpisode;
  const enrolled = !!episode && !episode.refusal;
  const task = episode
    ? session.task?.id === episode.taskId ? session.task : null
    : preview && !session.task?.boundToSession ? null : session.task;
  return {
    enrolled, task,
    showComplete: enrolled || !!task || (!preview && !episode),
    showKill: !enrolled,
  };
}

export function episodeDeliveryLabel(episode: NonNullable<Session["managedEpisode"]>): string {
  if (episode.deliveryOutcome) return episode.deliveryOutcome;
  if (!episode.observedPrState) return "No observed pull request";
  return `Pull request ${episode.observedPrState}`;
}
