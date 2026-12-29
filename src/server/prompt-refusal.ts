/**
 * A driver's proof that it declined a prompt before submitting any of it. Delivery treats this as
 * a positive refusal: the queued row is released with the reason, instead of being held as
 * "may have been delivered" the way an unexplained error after the acceptance boundary is.
 */
export class PromptRefusedBeforeSubmit extends Error {}
