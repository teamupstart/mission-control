/**
 * Headers that make a spec's direct HTTP call stand in for the dashboard's own fetch.
 *
 * `POST /api/reviews/:id/resolve` records an answer as the operator only for a request the browser
 * marks same-origin (`isOperatorDashboardRequest`; docs/security.md, "Inbox card answers"). A spec
 * that settles a card over HTTP instead of clicking, to set up or tear down the state it tests, is
 * acting as the dashboard and says so here. A spec that tests the refusal posts without these.
 */
export const DASHBOARD_REQUEST_HEADERS = { "sec-fetch-site": "same-origin" } as const;
