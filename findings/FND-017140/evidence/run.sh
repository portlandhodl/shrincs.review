#!/bin/sh
# Usage: run.sh CHIALISP_COPY TOOLS_DIR
#   CHIALISP_COPY: bramcohen/chialisp-shrincs at 285fd6f
#   TOOLS_DIR: run, opc and brun built from Chia-Network/clvm_tools_rs at 14934c7, the compiler revision
#   the README names (cargo build --release --bin run --bin opc --bin brun, offline).
# Runs test_shrincs.py and the attached test on the pinned verify.clsp and with the one change in
# changes.txt, in fresh copies, in docker --network none. In each copy the 65536-byte size is dropped from
# test_malformed_inputs: its 131 kB argument fails with E2BIG on Linux (FND-005199) and would stop the rest
# of that test.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
run() {
  docker run --rm --network none -v /usr:/usr:ro -v "$1":/c -v "$2":/t:ro -w /c --user "$(id -u):$(id -g)" \
    -e PATH=/t:/usr/bin:/bin -e PYTHONDONTWRITEBYTECODE=1 ubuntu:26.04 python3 -B -s "$3" 2>&1 \
    | grep -E '^(Ran|OK|FAILED|FAIL:|ERROR:)' | sed 's/ (__main__[^)]*)//; s/ (test_shrincs[^)]*)//'
}
for variant in pinned changed; do
  d=$(mktemp -d "$here/clsp.XXXXXX")
  cp -r "$1"/. "$d"; rm -rf "$d/.git"
  sed -i 's/5776, 5777, 5778, 65536)/5776, 5777, 5778)/' "$d/test_shrincs.py"
  if [ $variant = changed ]; then
    sed -n 116p "$d/verify.clsp" | grep -q '(if (all (= (strlen PUBLIC_KEY) 48)'
    sed -i '116s/(if (all /(if (any /' "$d/verify.clsp"
  fi
  cp "$here/test_input_lengths.py" "$d/"
  echo "== $variant"
  echo "-- test_shrincs.py"; run "$d" "$2" test_shrincs.py
  echo "-- test_input_lengths.py"; run "$d" "$2" test_input_lengths.py
  rm -rf "$d"
done
