#!/usr/bin/env bash
# Validate registry JSON files against the JSON schema each one declares.
#
# Usage: .github/scripts/validate-json-schemas.sh <file>...
#
# Each descriptor names its schema in its "$schema" key, as a path relative
# to the descriptor. Test files carry no "$schema" key, so their folder picks
# the schema. Auditor attestations under sigs/ have no schema yet and are
# skipped. So are old revisions, unless the revision is the newest one of its
# schema MAJOR: their content cannot change.
#
# A descriptor that includes a file is validated two times: as it is, and
# with its includes resolved, which is the content that a wallet reads.
#
# The "$schema" key of a descriptor must be a relative path to a schema file
# under specs/. These values are errors:
#   - a missing key
#   - a URL (any "scheme:" prefix, or "//")
#   - an absolute path
#   - a path that does not resolve to a file under specs/
#   - a file that is not an exact version: the alias of a MAJOR and the -next
#     draft change without notice
# CI used to fall back to the default schema for some of these, which hid a
# wrong or stale reference behind a passing check.
#
# Files are grouped by schema, and check-jsonschema runs once per schema, so
# validating the whole registry costs a handful of Python start-ups instead
# of one per file.

set -euo pipefail

TESTS_V1_SCHEMA="specs/erc7730-tests.schema.json"
TESTS_V2_SCHEMA="specs/erc7730-tests-v2.schema.json"

SCRIPTS=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RESOLVED=$(mktemp -d)
trap 'rm -rf "$RESOLVED"' EXIT

# Without these lists, the check would skip each descriptor.
CHECKED_LIST=$(node "$SCRIPTS/descriptor-files.js" --each-major)
declare -A CHECKED
while IFS= read -r file; do
  if [ -n "$file" ]; then CHECKED["$file"]=1; fi
done <<< "$CHECKED_LIST"

declare -A FILES_BY_SCHEMA
FAILED=0

for file in "$@"; do
  [ -n "$file" ] || continue

  if [[ "$file" == */sigs/* ]]; then
    echo "Skipping $file (auditor attestation, no schema yet)"
    continue
  fi

  is_descriptor=false
  if [[ "$file" =~ ^registry/[^/]+/(calldata|eip712)-[^/]+\.json$ ]]; then
    if [ -z "${CHECKED["$file"]:-}" ]; then
      echo "Skipping $file (old revision)"
      continue
    fi
    is_descriptor=true
  fi

  # Folder-based dispatch for test files takes precedence, because test
  # files do not carry a "$schema" key.
  if [[ "$file" =~ /testsv2/.*\.tests\.json$ ]]; then
    schema="$TESTS_V2_SCHEMA"
  elif [[ "$file" =~ /tests/.*\.tests\.json$ ]]; then
    schema="$TESTS_V1_SCHEMA"
  else
    if ! ref=$(jq -r '."$schema" // ""' "$file" 2>/dev/null); then
      echo "::error file=${file},line=1::The file is not valid JSON."
      FAILED=1
      continue
    fi

    if [ -z "$ref" ]; then
      echo "::error file=${file},line=1::The file has no \"\$schema\" key. Name the schema that the file follows by a relative path, for example \"../../specs/erc7730-v2.0.0.schema.json\"."
      FAILED=1
      continue
    elif [[ "$ref" =~ ^[A-Za-z][A-Za-z0-9+.-]*: || "$ref" == //* ]]; then
      echo "::error file=${file},line=1::The \"\$schema\" key is a URL (${ref}). Point it at the schema file in this repository by a relative path, for example \"../../specs/erc7730-v2.0.0.schema.json\", so that the file is validated against the schema it names."
      FAILED=1
      continue
    elif [[ "$ref" == /* ]]; then
      echo "::error file=${file},line=1::The \"\$schema\" key is an absolute path (${ref}). Use a path relative to this file, for example \"../../specs/erc7730-v2.0.0.schema.json\"."
      FAILED=1
      continue
    else
      resolved=$(python3 -c 'import os, sys; print(os.path.relpath(os.path.normpath(os.path.join(os.path.dirname(sys.argv[1]), sys.argv[2]))))' "$file" "$ref")
      if [[ "$resolved" != specs/* ]] || [ ! -f "$resolved" ]; then
        echo "::error file=${file},line=1::The \"\$schema\" key (${ref}) does not resolve to a schema file under specs/. Use a relative path such as \"../../specs/erc7730-v2.0.0.schema.json\"."
        FAILED=1
        continue
      fi
      if [[ ! "$(basename "$resolved")" =~ ^erc7730-v[0-9]+\.[0-9]+\.[0-9]+\.schema\.json$ ]]; then
        echo "::error file=${file},line=1::The \"\$schema\" key (${ref}) does not name an exact version, so the content of the schema can change. Name an exact version, for example \"../../specs/erc7730-v2.0.0.schema.json\"."
        FAILED=1
        continue
      fi
      schema="$resolved"
    fi
  fi

  FILES_BY_SCHEMA["$schema"]+="$file"$'\n'

  if [ "$is_descriptor" = true ] && [ "$(jq -r 'has("includes")' "$file")" = true ]; then
    if node "$SCRIPTS/resolve-erc7730-includes.js" "$file" "$RESOLVED/$file" > /dev/null; then
      FILES_BY_SCHEMA["$schema"]+="$RESOLVED/$file"$'\n'
    else
      echo "::error file=${file},line=1::The \"includes\" key cannot be resolved."
      FAILED=1
    fi
  fi
done

for schema in "${!FILES_BY_SCHEMA[@]}"; do
  mapfile -t files < <(printf '%s' "${FILES_BY_SCHEMA[$schema]}")
  echo "::group::Validating ${#files[@]} file(s) against $schema"
  if ! check-jsonschema --schemafile "$schema" "${files[@]}"; then
    FAILED=1
  fi
  echo "::endgroup::"
done

if [ "$FAILED" -ne 0 ]; then
  echo "::error::One or more files failed JSON schema validation"
  exit 1
fi
