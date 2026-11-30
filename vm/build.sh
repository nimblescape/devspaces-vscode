#!/bin/bash
# SPDX-License-Identifier: MIT
# © 2026 Hannes Stauss (scalarion@nimblescape.com)
# Licensed under the MIT License. See LICENSE in the repository root for details.

# Builds the image of the VM of Devspaces for one architecture (vm/recipe.sh)
# in a privileged container of Debian 13 of that architecture, on a Linux
# computer of the same architecture with Docker. The workflow "VM image"
# (.github/workflows/vm-image.yml) runs it on a runner of each architecture.
#
# Usage: vm/build.sh <amd64|arm64> <out>
set -euo pipefail

arch=${1:-}
out=${2:-}
case "$arch" in
  amd64|arm64) ;;
  *)
    echo "Usage: vm/build.sh <amd64|arm64> <out>" >&2
    exit 2
    ;;
esac
if [ -z "$out" ]; then
  echo "Usage: vm/build.sh <amd64|arm64> <out>" >&2
  exit 2
fi
case "$(uname -m)" in
  x86_64) host=amd64 ;;
  aarch64|arm64) host=arm64 ;;
  *) host=$(uname -m) ;;
esac
if [ "$host" != "$arch" ]; then
  echo "The image of $arch is built on a computer of $arch, not of $host." >&2
  exit 2
fi

here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$out"
out=$(cd "$out" && pwd)
# The image of Debian 13 from the mirror of Google, without the limits of
# Docker Hub for downloads without an account. The mirror sometimes refuses
# requests for a minute ("Quota exceeded ... per minute"), so the download has
# up to three tries 30 seconds apart.
image=mirror.gcr.io/library/debian:trixie
for try in 1 2 3; do
  docker pull --quiet --platform "linux/$arch" "$image" && break
  [ "$try" -lt 3 ] || exit 1
  echo "The download of $image failed; try $((try + 1)) of 3 in 30 seconds." >&2
  sleep 30
done
docker run --rm --privileged --platform "linux/$arch" \
  --env HOST_UID="$(id -u)" --env HOST_GID="$(id -g)" \
  --volume "$here:/recipe:ro" --volume "$out:/out" \
  "$image" /recipe/recipe.sh "$arch" /out
