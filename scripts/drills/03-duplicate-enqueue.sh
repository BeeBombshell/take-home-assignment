#!/usr/bin/env bash
drill="duplicate enqueue"
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

restore_worker=true
compose stop worker
upload_invoice
attempt=$(sql "SELECT attempt FROM document_versions WHERE id = '$version_id'")

# Use the actual API producer twice while the original upload job is still waiting.
compose exec -T -e "DRILL_VERSION_ID=$version_id" -e "DRILL_ATTEMPT=$attempt" api \
  node --input-type=module --eval '
  import { createExtractionQueue } from "./apps/api/src/extraction-queue.ts"
  const queue = createExtractionQueue(process.env.REDIS_URL)
  const { DRILL_VERSION_ID: id, DRILL_ATTEMPT: attempt } = process.env
  try {
    await Promise.all([queue.enqueue(id, Number(attempt)), queue.enqueue(id, Number(attempt))])
  } finally {
    await queue.close()
  }
'
job_id="extract:$version_id:$((attempt + 1))"
waiting=$(compose exec -T redis redis-cli LRANGE bull:extraction:wait 0 -1)
[[ $(awk -v id="$job_id" '$0 == id { count++ } END { print count+0 }' <<<"$waiting") == 1 ]] || die "Expected one waiting job for $job_id"
echo "Both re-adds resolved to the same waiting job $job_id"
compose start worker
restore_worker=false
wait_for_status extracted >/dev/null
assert_invoice_values
assert_no_duplicate_values "$version_id"
[[ $(sql "SELECT count(*) FROM extraction_runs WHERE version_id = '$version_id'") == 1 ]] || die "Expected one extraction run"
echo "Postgres recorded one extraction run"
