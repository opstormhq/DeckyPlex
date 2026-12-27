import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyzeCommits } from '@semantic-release/commit-analyzer';
import { generateNotes } from '../scripts/generate-release-notes.mjs';

test('CI-only merges skip releases, fixes get patches, and features get minor releases', async () => {
  const config = JSON.parse(readFileSync(new URL('../.releaserc.json', import.meta.url), 'utf8'));
  const [, rules] = config.plugins.find((plugin) => plugin[0] === '@semantic-release/commit-analyzer');
  const ci = { hash: '1', message: 'ci: switch to semantic-release (#7)' };
  const fix = { hash: '2', message: 'fix: restore controller focus' };
  const feature = { hash: '3', message: 'feat: limit video resolution to the active display' };
  const context = { cwd: process.cwd(), logger: { log() {} } };

  assert.equal(await analyzeCommits(rules, { ...context, commits: [ci] }), null);
  assert.equal(await analyzeCommits(rules, { ...context, commits: [ci, fix] }), 'patch');
  assert.equal(await analyzeCommits(rules, { ...context, commits: [ci, fix, feature] }), 'minor');
});

test('release notes include fixes from skipped drafts and omit routine CI', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'deckyplex-release-notes-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'DeckyPlex Tests');
  git('config', 'user.email', 'tests@example.invalid');
  git('commit', '--quiet', '--allow-empty', '-m', 'fix: already published');
  git('tag', 'v1.0.1');
  git('commit', '--quiet', '--allow-empty', '-m', 'fix: first unpublished fix');
  git('tag', 'v1.0.2');
  git('commit', '--quiet', '--allow-empty', '-m', 'ci: adjust artifact retention');
  git('commit', '--quiet', '--allow-empty', '-m', 'fix: second unpublished fix');

  let publishedTag = 'v1.0.1';
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'https://api.github.com/repos/opstormhq/DeckyPlex/releases/latest');
    return Response.json({ tag_name: publishedTag });
  });
  const context = {
    cwd,
    env: {
      GITHUB_API_URL: 'https://api.github.com',
      GITHUB_REPOSITORY: 'opstormhq/DeckyPlex',
      GITHUB_TOKEN: 'test-token',
    },
    options: { repositoryUrl: 'https://github.com/opstormhq/DeckyPlex' },
    lastRelease: { gitTag: 'v1.0.2' },
    nextRelease: { version: '1.0.3', gitTag: 'v1.0.3', gitHead: git('rev-parse', 'HEAD') },
  };

  const skippedDraft = await generateNotes({}, context);
  assert.match(skippedDraft, /compare\/v1\.0\.1\.\.\.v1\.0\.3/);
  assert.match(skippedDraft, /first unpublished fix/);
  assert.match(skippedDraft, /second unpublished fix/);
  assert.doesNotMatch(skippedDraft, /already published|artifact retention/);

  publishedTag = 'v1.0.2';
  const publishedDraft = await generateNotes({}, context);
  assert.match(publishedDraft, /compare\/v1\.0\.2\.\.\.v1\.0\.3/);
  assert.match(publishedDraft, /second unpublished fix/);
  assert.doesNotMatch(publishedDraft, /first unpublished fix|artifact retention/);
});
