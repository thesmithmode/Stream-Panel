#!/bin/bash
set -euo pipefail
[[ ${CI:-} == true ]] || { echo 'Bootstrap runtime tests are CI-only'; exit 1; }
# Canonical publishes Ubuntu in ECR. Fall back to Google's official Docker Hub cache
# and the original registry when a shared runner hits a registry rate limit.
# https://ubuntu.com/docs/oci-registries/oci-how-to/getting-started/
# https://docs.cloud.google.com/artifact-registry/docs/pull-cached-dockerhub-images
workspace=$(pwd)
bootstrap_image=""
for candidate in public.ecr.aws/ubuntu/ubuntu:24.04 mirror.gcr.io/library/ubuntu:24.04 ubuntu:24.04; do
  if docker pull "$candidate"; then bootstrap_image="$candidate"; break; fi
done
[[ -n "$bootstrap_image" ]] || { echo 'No official Ubuntu registry available'; exit 1; }
docker run --rm -i -e STREAM_PANEL_BOOTSTRAP_CONTAINER=true -v "$workspace:/work:ro" "$bootstrap_image" bash -s <<'CONTAINER'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
install_dependencies() {
  apt-get -o Acquire::http::No-Cache=true -o Acquire::Retries=3 update --error-on=any -qq &&
    apt-get -o Acquire::Retries=3 install -y -qq python3 openssh-client sudo iproute2 util-linux passwd >/dev/null
}
if ! install_dependencies; then
  # The security mirror can advertise a package that has already rotated out.
  # Refresh all indexes from Canonical's archive, keeping noble-security enabled.
  sed -i 's|security.ubuntu.com/ubuntu|archive.ubuntu.com/ubuntu|g' /etc/apt/sources.list.d/ubuntu.sources
  rm -rf /var/lib/apt/lists/*
  install_dependencies
fi
python3 /work/tests/deploy/bootstrap-runtime.py
CONTAINER
