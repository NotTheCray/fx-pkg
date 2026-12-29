import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { brokenReason, buildsBehind, loadBroken, loadCatalog, parseBroken, type Fetch } from '../src/cfx.js';
import { download } from '../src/download.js';
import { tempDir } from './helpers.js';

const cdn = 'https://cfx-downloads.akamaized.net/prod/x';
const versions = {
  recommended: '38435', recommended_download: `${cdn}/r/server.zip`, latest: '38790', latest_download: `${cdn}/l/server.zip`,
  support_policy: Object.fromEntries([38055, 38164, 38182, 38220, 38317, 38343, 38386, 38435, 38790].map((id) => [id, ''])),
};
const page = (entries: object) =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { legacy: entries } } })}</script>`;
const entry = (id: number, file = 'server.7z') => ({ subtitle: `build ${id}`, downloadURL: `${cdn}/${id}/${file}` });
const goodPage = page({ recommended: { windows: [entry(38435)] }, latest: { windows: [entry(38790), entry(38386)] } });
const broken = JSON.stringify({ brokenArtifacts: [{ artifact: '10268-10309', reason: 'bad\u001b[31m' }, { artifact: '38386', reason: 'voice' }] });

const answers = (a: { versions?: string; page?: string; broken?: string }): Fetch => async (url) => {
  const body = url.includes('changelogs') ? a.versions : url.includes('docs.') ? a.page : a.broken;
  return new Response(body ?? 'no', { status: body === undefined ? 500 : 200 });
};

test('loads builds and prefers zip over 7z', async () => {
  const c = await loadCatalog('windows', { sevenZip: true, fetcher: answers({ versions: JSON.stringify(versions), page: goodPage, broken }) });
  assert.deepEqual(c.builds.map((b) => b.id), [38790, 38435, 38386]);
  assert.ok(c.recommended.url.endsWith('.zip') && c.builds[1]!.url.endsWith('.zip'));
  assert.equal(c.notes.length, 0);
});

test('without 7z support older builds are left out', async () => {
  const c = await loadCatalog('windows', { sevenZip: false, fetcher: answers({ versions: JSON.stringify(versions), page: goodPage, broken }) });
  assert.deepEqual(c.builds.map((b) => b.id), [38790, 38435]);
});

test('recommended and latest still work when the other sources fail', async () => {
  const c = await loadCatalog('windows', { sevenZip: true, fetcher: answers({ versions: JSON.stringify(versions), page: '<html>' }) });
  assert.equal(c.recommended.id, 38435);
  assert.equal(c.notes.length, 2);
});

test('gives a clear error when Cfx.re does not answer', async () => {
  await assert.rejects(loadCatalog('linux', { sevenZip: false, fetcher: answers({}) }), /Could not load the list of builds/);
});

test('refuses downloads that are not from Cfx.re', async () => {
  const bad = { ...versions, latest_download: 'https://example.com/server.zip' };
  await assert.rejects(loadCatalog('windows', { sevenZip: true, fetcher: answers({ versions: JSON.stringify(bad) }) }), /not an official/);
  await assert.rejects(download('http://cfx-downloads.akamaized.net/a.zip', 'x'), /not an official/);
});

test('broken builds can be ranges, and their text is cleaned', () => {
  const list = parseBroken(broken);
  assert.equal(brokenReason(list, 10300), 'bad [31m');
  assert.equal(brokenReason(list, 38386), 'voice');
  assert.equal(brokenReason(list, 10310), undefined);
});

test('broken builds can be loaded on their own', async () => {
  const urls: string[] = [];
  const list = await loadBroken(async (url) => {
    urls.push(url);
    return new Response(JSON.stringify({ brokenArtifacts: [{ artifact: '10268-10309', reason: 'crashes' }] }));
  });
  assert.equal(brokenReason(list, 10300), 'crashes');
  assert.equal(urls.length, 1);
});

test('counts how far behind a build is', () => {
  const ids = Object.keys(versions.support_policy).map(Number);
  assert.equal(buildsBehind(ids, 38055, 38435), 7);
  assert.equal(buildsBehind(ids, 38100, 38435), 7); // not listed itself
  assert.equal(buildsBehind(ids, 38435, 38435), 0);
  assert.equal(buildsBehind(ids, 28009, 38435), null);
});

test('a download that ends early is rejected and removed', async (t) => {
  const file = path.join(tempDir(t), 'a.zip');
  const fetcher: Fetch = async (_, init) => {
    assert.equal(new Headers(init?.headers).get('accept-encoding'), 'identity'); // the size is missing without it
    return new Response('short', { headers: { 'content-length': '10' } });
  };
  await assert.rejects(download(`${cdn}/a.zip`, file, { fetcher }), /incomplete/);
  assert.ok(!fs.existsSync(file));
});
