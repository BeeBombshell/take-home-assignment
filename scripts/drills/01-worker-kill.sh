#!/usr/bin/env bash
drill="worker kill"
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

upload_invoice
wait_for_status extracting 0.05 >/dev/null
restore_worker=true
compose kill -s SIGKILL worker
killed=$(sql "SELECT status::text || ':' || attempt FROM document_versions WHERE id = '$version_id'")
[[ $killed == extracting:* ]] || die "The extraction finished before SIGKILL ($killed)"
echo "Confirmed $killed remained in Postgres after SIGKILL"

compose start worker
restore_worker=false
status=$(wait_for_status terminal)
attempt=$(sql "SELECT attempt FROM document_versions WHERE id = '$version_id'")
[[ $attempt -gt ${killed#*:} ]] || die "The interrupted attempt was not replaced"
echo "Recovered attempt $attempt reached $status"
if [[ $status == failed ]]; then
  api "/documents/$document_id" | jq -e '.currentVersion.error | strings | length > 0' >/dev/null
  api "/versions/$version_id/retry" -X POST | jq -e '.version.status == "queued"' >/dev/null
  status=$(wait_for_status terminal)
  echo "Failed state included an error and the retry endpoint accepted it"
fi
if [[ $status == extracted ]]; then
  assert_invoice_values
fi
assert_no_duplicate_values "$version_id"
