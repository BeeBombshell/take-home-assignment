#!/usr/bin/env bash
drill="LLM failure and retry"
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

wait_for_all_terminal
worker_override=$(mktemp)
cat > "$worker_override" <<'YAML'
services:
  worker:
    environment:
      LLM_PROVIDER: openai
      LLM_MODEL: gpt-4o-mini
      LLM_TEMPERATURE: "0"
      LLM_MAX_OUTPUT_TOKENS: "8192"
      OPENAI_API_KEY: phase-4-drill
      OPENAI_BASE_URL: http://127.0.0.1:3002/v1
YAML
# The worker's own health server responds 404 to the LLM request, so no external request is needed.
restore_worker=true
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.yml}${COMPOSE_PATH_SEPARATOR:-:}$worker_override" \
  compose up -d --no-deps --force-recreate --wait --wait-timeout "$timeout" worker
upload_invoice
wait_for_status failed >/dev/null
error=$(api "/documents/$document_id" | jq -er '.currentVersion.error | select(length > 0)')
[[ $error == *404* ]] || die "Expected an HTTP 404 from the LLM endpoint, got $error"
[[ $(sql "SELECT count(*) FROM extraction_runs WHERE version_id = '$version_id' AND error IS NOT NULL AND prompt IS NOT NULL") == 1 ]] ||
  die "Expected one failed provider run with a prompt"
failed_attempt=$(sql "SELECT attempt FROM document_versions WHERE id = '$version_id'")
[[ $failed_attempt == 1 ]] || die "Expected the failed extraction to use attempt 1"
echo "Attempt $failed_attempt is visibly failed: $error"

compose up -d --no-deps --force-recreate --wait --wait-timeout "$timeout" worker
rm -f "$worker_override"
worker_override=
restore_worker=false

# Stop the worker to verify the retry CAS and queued no-op before a consumer can claim the job.
restore_worker=true
compose stop worker
retry_pids=()
for response in 1 2; do
  api "/versions/$version_id/retry" -X POST | jq -e '.version.status == "queued" and .version.error == null' >/dev/null &
  retry_pids+=("$!")
done
for pid in "${retry_pids[@]}"; do
  wait "$pid"
done
api "/versions/$version_id/retry" -X POST | jq -e '.version.status == "queued"' >/dev/null
queued_attempt=$(sql "SELECT attempt FROM document_versions WHERE id = '$version_id'")
[[ $queued_attempt == "$failed_attempt" ]] || die "Retry changed the durable attempt before claim"
job_id="extract:$version_id:$((queued_attempt + 1))"
waiting=$(compose exec -T redis redis-cli LRANGE bull:extraction:wait 0 -1)
[[ $(awk -v id="$job_id" '$0 == id { count++ } END { print count+0 }' <<<"$waiting") == 1 ]] ||
  die "Expected one waiting retry job with ID $job_id"
echo "Retry queued $job_id with the durable attempt still at $queued_attempt"
compose start worker
restore_worker=false

wait_for_status extracted >/dev/null
assert_invoice_values
api "/versions/$version_id/retry" -X POST | jq -e '.version.status == "extracted"' >/dev/null
attempts=$(sql "
  SELECT string_agg(attempt::text || ':' || CASE WHEN error IS NULL THEN 'extracted' ELSE 'failed' END, ',' ORDER BY attempt)
  FROM extraction_runs WHERE version_id = '$version_id'")
[[ $attempts == "1:failed,2:extracted" ]] || die "Unexpected extraction runs: $attempts"
echo "Extraction runs: $attempts"
