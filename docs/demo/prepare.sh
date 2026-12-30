#!/bin/sh
# Makes a clean demo project for the VHS recordings: examples/aws-vpc/main.tf in $1, with
# `tofu init` already run so the recording does not wait for the provider download.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
dir=$1
rm -rf "$dir" && mkdir -p "$dir"
cp "$here/../../examples/aws-vpc/main.tf" "$dir/"
export TF_PLUGIN_CACHE_DIR="${TMPDIR:-/tmp}/ipam-mcp-demo-plugins"
mkdir -p "$TF_PLUGIN_CACHE_DIR"
(cd "$dir" && git init -q && tofu init -input=false >/dev/null)
