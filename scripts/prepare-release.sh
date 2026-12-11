#!/usr/bin/env bash
set -euo pipefail

version="${1:?Pass the release version}"
tag="v$version"

npm version "$version" --no-git-tag-version
node scripts/check-release-versions.mjs . "$tag"
npm run package
node --check dist/index.js

unzip -tq DeckyPlex.zip
unzip -p DeckyPlex.zip DeckyPlex/package.json | cmp - package.json
node --input-type=module -e '
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  const { repository } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.equal(repository, "https://github.com/opstormhq/DeckyPlex");
'

mv DeckyPlex.zip dist/DeckyPlex.zip
