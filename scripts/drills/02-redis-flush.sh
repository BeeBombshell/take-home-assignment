#!/usr/bin/env bash
drill="Redis FLUSHALL and stack restart"
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

# The review API belongs to Phase 5. Insert a representative review into the same durable tables.
upload_invoice
wait_for_status extracted >/dev/null
assert_invoice_values
review_id=$(sql "
  WITH reviewed AS (
    UPDATE extracted_values SET review_state = 'corrected'
    WHERE version_id = '$version_id' AND field_key = 'vendor_name'
    RETURNING id
  )
  INSERT INTO reviews (value_id, action, corrected_value, note)
  SELECT id, 'correct', 'Drill correction', 'Phase 4 durability drill' FROM reviewed
  RETURNING id")
[[ -n $review_id ]] || die "Could not create the sample review"
wait_for_all_terminal

restore_worker=true
compose stop worker
upload_invoice
[[ $(invoice_status) == queued ]] || die "Expected pending work before the flush"

snapshot() {
  sql "
    SELECT jsonb_build_object(
      'versions', (SELECT jsonb_agg(jsonb_build_array(id, status, error, attempt) ORDER BY id)
        FROM document_versions WHERE id <> '$version_id'),
      'values', (SELECT jsonb_agg(to_jsonb(v) ORDER BY id)
        FROM extracted_values v WHERE version_id <> '$version_id'),
      'reviews', (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id)
        FROM reviews r JOIN extracted_values v ON r.value_id = v.id WHERE v.version_id <> '$version_id'),
      'outcomes', (SELECT jsonb_agg(to_jsonb(r) - 'prompt' - 'raw_response' ORDER BY id)
        FROM extraction_runs r WHERE version_id <> '$version_id'))"
}
before=$(snapshot)
[[ $(compose exec -T redis redis-cli FLUSHALL) == OK ]] || die "Redis did not acknowledge FLUSHALL"
echo "Redis acknowledged FLUSHALL"
compose stop api
compose restart postgres redis
compose up -d --wait --wait-timeout "$timeout" api worker
restore_worker=false

wait_for_status terminal >/dev/null
wait_for_all_terminal
[[ $(snapshot) == "$before" ]] || die "Existing values, reviews, statuses, or outcomes changed"
if [[ $(invoice_status) == failed ]]; then
  api "/documents/$document_id" | jq -e '.currentVersion.error | strings | length > 0' >/dev/null
fi
echo "Existing values, review $review_id, statuses, and extraction outcomes survived"
echo "Previously queued version reached $(invoice_status); no versions remain queued or extracting"
