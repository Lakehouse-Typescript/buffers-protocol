#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work_dir="${PROTOBUF_CONFORMANCE_DIR:-${TMPDIR:-/tmp}/buffers-protocol-conformance-v35.1}"
mkdir -p "$work_dir"
work_dir="$(cd "$work_dir" && pwd)"

fetch_archive() {
  local url="$1" checksum="$2" archive="$3"
  if [[ ! -f "$archive" ]]; then
    curl --fail --location --retry 3 --silent --show-error "$url" --output "$archive.part"
    mv "$archive.part" "$archive"
  fi
  if ! printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --status; then
    echo "Checksum mismatch for $archive." >&2
    exit 1
  fi
}

fetch_source_archive() {
  local url="$1" checksum="$2" archive="$3" destination="$4"
  fetch_archive "$url" "$checksum" "$archive"
  if [[ ! -f "$destination/CMakeLists.txt" ]]; then
    mkdir -p "$destination"
    tar -xzf "$archive" --strip-components=1 -C "$destination"
  fi
}

fetch_source_archive \
  'https://codeload.github.com/protocolbuffers/protobuf/tar.gz/refs/tags/v35.1' \
  '22775f9376938295efa2d59a59bde4cd075a42df5a9b4d27aa9b99fa6a413bd2' \
  "$work_dir/protobuf.tar.gz" "$work_dir/protobuf"
fetch_source_archive \
  'https://codeload.github.com/abseil/abseil-cpp/tar.gz/refs/tags/20250512.1' \
  '9b7a064305e9fd94d124ffa6cc358592eb42b5da588fb4e07d09254aa40086db' \
  "$work_dir/absl.tar.gz" "$work_dir/absl"
fetch_source_archive \
  'https://codeload.github.com/open-source-parsers/jsoncpp/tar.gz/refs/tags/1.9.6' \
  'f93b6dd7ce796b13d02c108bc9f79812245a82e577581c4c9aabe57075c90ea2' \
  "$work_dir/jsoncpp.tar.gz" "$work_dir/jsoncpp"

if [[ -n "${PROTOBUF_PROTOC:-}" ]]; then
  protoc="$(command -v "$PROTOBUF_PROTOC")"
  protoc="$(cd "$(dirname "$protoc")" && pwd -P)/$(basename "$protoc")"
else
  if [[ "$(uname -s):$(uname -m)" != 'Linux:x86_64' ]]; then
    echo 'Set PROTOBUF_PROTOC to a protoc 35.1 executable on this platform.' >&2
    exit 1
  fi
  fetch_archive \
    'https://github.com/protocolbuffers/protobuf/releases/download/v35.1/protoc-35.1-linux-x86_64.zip' \
    '6930ebf62bd4ea607b98fff052596c6ee564b9835b4ce172c75a3f53ae9d91b7' \
    "$work_dir/protoc.zip"
  protoc="$work_dir/protoc/bin/protoc"
  if [[ ! -x "$protoc" ]]; then
    unzip -q "$work_dir/protoc.zip" 'bin/protoc' -d "$work_dir/protoc"
  fi
fi
if [[ "$("$protoc" --version)" != 'libprotoc 35.1' ]]; then
  echo 'The conformance runner requires protoc 35.1.' >&2
  exit 1
fi

build_dir="$work_dir/build"
cmake -S "$work_dir/protobuf" -B "$build_dir" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release '-DCMAKE_CXX_FLAGS_RELEASE=-O1 -DNDEBUG' -Dprotobuf_BUILD_CONFORMANCE=ON \
  -Dprotobuf_BUILD_TESTS=OFF -Dprotobuf_BUILD_EXAMPLES=OFF \
  -Dprotobuf_BUILD_PROTOC_BINARIES=OFF -Dprotobuf_INSTALL=OFF -Dprotobuf_WITH_ZLIB=OFF \
  -Dprotobuf_FORCE_FETCH_DEPENDENCIES=ON \
  "-Dprotobuf_PROTOC_EXE=$protoc" \
  "-DFETCHCONTENT_SOURCE_DIR_ABSL=$work_dir/absl" \
  "-DFETCHCONTENT_SOURCE_DIR_JSONCPP=$work_dir/jsoncpp"
cmake --build "$build_dir" --target conformance_test_runner --parallel "${CMAKE_BUILD_PARALLEL_LEVEL:-4}"

cd "$project_dir"
npm run build
export PROTOBUF_SOURCE_DIR="$work_dir/protobuf"
"$build_dir/conformance_test_runner" --maximum_edition 2023 --enforce_recommended "$project_dir/scripts/conformance-testee.mjs"
