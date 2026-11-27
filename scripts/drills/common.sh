#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
api_url=${API_URL:-http://127.0.0.1:${API_PORT:-3000}}
timeout=${DRILL_TIMEOUT_SECONDS:-120}
restore_worker=false
worker_override=

compose() {
  docker compose "$@"
}

cleanup() {
  local result=$?
  set +e
  if [[ $restore_worker == true ]]; then
    if [[ -n $worker_override ]]; then
      compose up -d --no-deps --force-recreate --wait --wait-timeout "$timeout" worker >&2 || result=1
    else
      compose up -d --wait --wait-timeout "$timeout" api worker >&2 || result=1
    fi
  fi
  if [[ -n $worker_override ]]; then rm -f "$worker_override"; fi
  if [[ $result == 0 ]]; then
    echo "PASS $drill"
  else
    echo "FAIL $drill" >&2
  fi
  exit "$result"
}
trap cleanup EXIT

die() {
  echo "$*" >&2
  exit 1
}

api() {
  curl --fail --silent --show-error --max-time 15 "$api_url$1" "${@:2}"
}

sql() {
  compose exec -T postgres psql -X -qAt -v ON_ERROR_STOP=1 -U lomi -d lomi -c "$1"
}

upload_invoice() {
  local body
  body=$(api /documents -F type=invoice -F 'file=@fixtures/documents/invoice-001.pdf;type=application/pdf')
  document_id=$(jq -er '.documentId | select(test("^[a-f0-9-]{36}$"))' <<<"$body")
  version_id=$(jq -er '.version.id | select(test("^[a-f0-9-]{36}$"))' <<<"$body")
  echo "Uploaded $version_id"
}

invoice_status() {
  api "/documents/$document_id" | jq -er --arg id "$version_id" '.currentVersion | select(.id == $id) | .status'
}

wait_for_status() {
  local wanted=$1 status deadline=$((SECONDS + timeout))
  while (( SECONDS < deadline )); do
    if status=$(invoice_status); then
      case "$wanted:$status" in
        extracting:extracting|extracted:extracted|failed:failed|terminal:extracted|terminal:failed)
          echo "$status"
          return
          ;;
        *:failed|*:extracted)
          die "Version $version_id became $status while waiting for $wanted"
          ;;
      esac
    fi
    sleep "${2:-0.25}"
  done
  die "Timed out waiting for $wanted on $version_id"
}

wait_for_all_terminal() {
  local deadline=$((SECONDS + timeout))
  while (( SECONDS < deadline )); do
    if [[ $(sql "SELECT count(*) FROM document_versions WHERE status IN ('queued', 'extracting')") == 0 ]]; then
      return
    fi
    sleep 1
  done
  die "Versions are still queued or extracting"
}

assert_invoice_values() {
  local actual expected
  actual=$(api "/documents/$document_id" | jq -c '[.values[].fieldKey] | sort')
  expected=$(jq -c '[.invoice[].field] | sort' fixtures/expected-fields.json)
  [[ $actual == "$expected" ]] || die "Expected one value per field, got $actual"
  echo "Found one value for each of $(jq 'length' <<<"$expected") expected fields"
}

assert_no_duplicate_values() {
  local checked_version=$1 duplicates
  duplicates=$(sql "
    SELECT field_key
    FROM extracted_values
    WHERE version_id = '$checked_version'
    GROUP BY field_key
    HAVING count(*) > 1")
  [[ -z $duplicates ]] || die "Duplicate extracted_values fields for $checked_version: $duplicates"
  echo "No duplicate extracted_values rows for $checked_version"
}
