#!/bin/sh
# Builds the Swift programs. `worker` is committed and deployed. `tests` is only for vitest.
set -eu
cd "$(dirname "$0")/.."
if [ -d "$HOME/.swiftly/bin" ]; then PATH="$HOME/.swiftly/bin:$PATH"; fi
# Without it the package plugin only warns, and the output no longer matches the committed file.
command -v wasm-opt >/dev/null || { echo "wasm-opt 134 (Binaryen) is required" >&2; exit 1; }
sdk="${SWIFT_SDK:-swift-6.4.4-RELEASE_wasm}"

build() {
  product=$1 destination=$2
  # The compiler stamps each object with a hash for incremental builds. The hash varies between
  # builds, so CI could not compare the committed file.
  swift package --only-use-versions-from-resolved-file --swift-sdk "$sdk" \
    -Xswiftc -Xfrontend -Xswiftc -disable-incremental-llvm-codegen \
    js --product "$product" -c release
  output=.build/plugins/PackageToJS/outputs/Package
  rm -rf "$destination"
  mkdir -p "$destination"
  cp "$output/instantiate.js" "$output/runtime.js" "$output/$product.wasm" "$destination/"
}

case "${1:-all}" in
  worker) build NotificationWorker src/generated ;;
  tests) build TestHarness test/generated ;;
  all)
    build NotificationWorker src/generated
    build TestHarness test/generated
    ;;
  *)
    echo "usage: build-wasm.sh [worker|tests|all]" >&2
    exit 2
    ;;
esac
