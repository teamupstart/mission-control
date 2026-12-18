/**
 * #2393 is a release prerequisite, not another operator setting. Setup checks only
 * presence. Until the live CLI and credential boundary are verified, no operator
 * setting or environment variable can make the managed driver run.
 */
export function factoryDispatchReleaseVerified(): boolean {
  return false;
}
