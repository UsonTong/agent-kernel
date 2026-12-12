#!/usr/bin/env bash
set -euo pipefail

# Run as root from a timer. The source and destination are operator-owned paths.
source_path=$1
destination=$2
if [[ $(realpath -e -- "$source_path") != "$source_path" || ! -f "$source_path" ]]; then
  rm -f -- "$destination"
  echo 'Windows model settings file is unavailable' >&2
  exit 1
fi
if cmp -s -- "$source_path" "$destination"; then exit 0; fi

temporary=$(mktemp -- "${destination}.XXXXXX")
trap 'rm -f -- "$temporary"' EXIT
install -o root -g kernel -m 0440 -- "$source_path" "$temporary"
mv -fT -- "$temporary" "$destination"
