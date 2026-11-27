#!/usr/bin/env bash
drill="version handoff"
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

upload_invoice
first_version_id=$version_id
wait_for_status extracting 0.05 >/dev/null
upload=$(api "/documents/$document_id/versions" -F 'file=@fixtures/documents/invoice-001.v2.pdf;type=application/pdf')
version_id=$(jq -er '.version | select(.versionNo == 2 and .status == "queued") | .id | select(test("^[a-f0-9-]{36}$"))' <<<"$upload")

version_statuses() {
  api "/documents/$document_id" | jq -er --arg first "$first_version_id" --arg second "$version_id" '
    (.versions[] | select(.id == $first) | .status) + ":" +
    (.versions[] | select(.id == $second) | .status)'
}

[[ $(version_statuses) == extracting:queued ]] || die "Expected v1 extracting and v2 queued in the same response"
echo "Observed v1 extracting and v2 queued"
deadline=$((SECONDS + timeout))
while :; do
  statuses=$(version_statuses)
  case "$statuses" in
    extracted:extracted) break ;;
    extracting:queued|extracted:queued|extracted:extracting) ;;
    *) die "Unexpected v1:v2 status pair: $statuses" ;;
  esac
  (( SECONDS < deadline )) || die "Timed out waiting for automatic v2 extraction"
  sleep 0.25
done

assert_invoice_values
assert_no_duplicate_values "$first_version_id"
assert_no_duplicate_values "$version_id"
echo "Both versions extracted without another request to enqueue or retry"
