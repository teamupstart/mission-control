// SQLite matches expression indexes syntactically. Keep the expressions and
// partial predicates identical on upgrade and at each lookup.
export const rejectedOperation = "json_extract(review_input_json, '$.operationId')";
export const hasRejection = "review_rejections_json IS NOT NULL AND json_valid(review_input_json)";
export const lastRejectionSql = `SELECT id FROM workflow_node_attempts
  WHERE ${hasRejection} AND ${rejectedOperation} = ?
  ORDER BY attempt DESC, created_at DESC, id DESC LIMIT 1`;

export const retainedImageSql = `SELECT 1 FROM workflow_submission_images
  WHERE storage_relative_path = ? AND availability = 'retained' LIMIT 1`;

export const retainedCommandSql = `SELECT 1 FROM workflow_command_artifacts
  WHERE storage_key = ? AND availability = 'retained' LIMIT 1`;

export const actionPullRequestKey = `CASE WHEN json_valid(output_json)
  THEN CASE WHEN json_extract(output_json, '$.expectation.kind') = 'pull_request'
    THEN json_extract(output_json, '$.expectation.pullRequestKey') END END`;
