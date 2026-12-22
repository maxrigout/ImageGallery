// End-to-end API tests against a running local server. Setup is described in the README.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

const BASE = process.env.BASE_URL ?? 'http://localhost:4321';
const PASSWORD = process.env.TEST_PASSWORD ?? 'test-password-1';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** A small client that keeps its own cookie. */
function client() {
  let cookie = '';
  return async (method, path, body, headers = {}) => {
    const raw = Buffer.isBuffer(body);
    const response = await fetch(BASE + path, {
      method,
      redirect: 'manual',
      headers: { origin: BASE, ...(cookie && { cookie }), ...(body && !raw && { 'content-type': 'application/json' }), ...headers },
      body: raw ? body : body && JSON.stringify(body),
    });
    const set = response.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const bytes = Buffer.from(await response.arrayBuffer());
    let data = null;
    try { data = JSON.parse(bytes.toString()); } catch {}
    return { status: response.status, headers: response.headers, bytes, data };
  };
}

const admin = client();
const member = client();
const guest = client();
const tag = Date.now().toString(36);
const created = [];

async function folder(as, name, visibility, parentId = null) {
  const { status, data } = await as('POST', '/api/folders', { name: `${name}-${tag}`, visibility, parentId });
  assert.equal(status, 201);
  if (!parentId) created.push([as, data.id]);
  return data.id;
}
async function upload(as, visibility, folderId = '', name = 'dot.png') {
  const { status, data } = await as('POST', `/api/images?${new URLSearchParams({ name, visibility, folder: folderId, width: 1, height: 1 })}`, PNG);
  assert.equal(status, 201);
  return data.id;
}
const listed = async (as, folderId) => (await as('GET', `/api/images?folder=${folderId}`)).data.images?.map((i) => i.id) ?? null;

before(async () => {
  for (const [as, username] of [[admin, 'test-admin'], [member, 'test-member']]) {
    const { status } = await as('POST', '/api/login', { username, password: PASSWORD });
    assert.equal(status, 200, `Could not sign in as ${username}; see "Tests" in the README`);
  }
});
after(async () => {
  for (const [as, id] of created) await as('DELETE', `/api/folders/${id}`);
});

test('changes need a login and a same-site origin', async () => {
  assert.equal((await guest('POST', '/api/folders', { name: 'x', visibility: 'public' })).status, 401);
  assert.equal((await guest('POST', '/api/images?name=a&visibility=public', PNG)).status, 401);
  assert.equal((await admin('POST', '/api/folders', { name: 'x', visibility: 'public' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await guest('GET', '/admin')).headers.get('location'), '/login');
});

test('wrong passwords and unknown users get the same answer', async () => {
  const wrong = await guest('POST', '/api/login', { username: 'test-admin', password: 'nope' });
  const unknown = await guest('POST', '/api/login', { username: 'nobody', password: 'nope' });
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.data, unknown.data);
});

test('upload stores the exact file under a flat, 10 character id', async () => {
  const folderId = await folder(admin, 'flat', 'public');
  const id = await upload(admin, 'public', folderId, 'my "pic" é.png');
  assert.match(id, /^[0-9A-Za-z]{10}$/);
  const file = await guest('GET', `/raw/${id}.png`);
  assert.equal(file.status, 200);
  assert.deepEqual(file.bytes, PNG);
  assert.equal(file.headers.get('content-type'), 'image/png');
  assert.equal((await guest('GET', `/raw/${id}.png`, undefined, { 'if-none-match': file.headers.get('etag') })).status, 304);
  const saved = await guest('GET', `/raw/${id}.png?download`);
  assert.match(saved.headers.get('content-disposition'), /^attachment; .*filename\*=UTF-8''my%20%22pic%22%20%C3%A9\.png$/);
  assert.equal((await guest('GET', `/i/${id}`)).status, 200);
  assert.equal((await guest('GET', `/f/${folderId}`)).status, 200);
});

test('files that are not images are refused', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  assert.equal((await admin('POST', '/api/images?name=a.png&visibility=public', svg)).status, 415);
});

test('private images are hidden from guests and other users', async () => {
  const folderId = await folder(admin, 'mixed', 'public');
  const hidden = await upload(admin, 'private', folderId);
  const shown = await upload(admin, 'public', folderId);
  for (const as of [guest, member]) {
    for (const path of [`/raw/${hidden}.png`, `/thumb/${hidden}`, `/i/${hidden}`]) assert.equal((await as('GET', path)).status, 404, path);
    assert.deepEqual(await listed(as, folderId), [shown]);
  }
  assert.equal((await admin('GET', `/raw/${hidden}.png`)).status, 200);
  assert.equal((await admin('PATCH', `/api/images/${hidden}`, { visibility: 'public' })).status, 200);
  assert.equal((await guest('GET', `/raw/${hidden}.png`)).status, 200);
});

test('a private folder hides public content at any depth', async () => {
  const top = await folder(admin, 'top', 'private');
  const sub = await folder(admin, 'sub', 'public', top);
  const id = await upload(admin, 'public', sub);
  assert.equal((await guest('GET', `/raw/${id}.png`)).status, 404);
  assert.equal((await guest('GET', `/f/${sub}`)).status, 404);
  assert.equal((await guest('GET', `/api/folders/${sub}/files`)).status, 404);
  assert.ok(!(await guest('GET', '/api/folders')).data.some((f) => f.id === top || f.id === sub));
  assert.ok(!(await guest('GET', `/api/images?q=sub-${tag}`)).data.images.length);

  await admin('PATCH', `/api/folders/${top}`, { visibility: 'public' });
  assert.equal((await guest('GET', `/raw/${id}.png`)).status, 200);
  assert.deepEqual(await listed(guest, top), [id]);
  const { files } = (await guest('GET', `/api/folders/${top}/files`)).data;
  assert.deepEqual(files.map((f) => f.dir), [[`sub-${tag}`]]);
});

test('users cannot change what they do not own', async () => {
  const folderId = await folder(admin, 'owned', 'public');
  const id = await upload(admin, 'public', folderId);
  assert.equal((await member('PATCH', `/api/images/${id}`, { name: 'mine' })).status, 403);
  assert.equal((await member('DELETE', `/api/images/${id}`)).status, 403);
  assert.equal((await member('DELETE', `/api/folders/${folderId}`)).status, 404);
  assert.equal((await member('POST', `/api/images?name=a&visibility=public&folder=${folderId}`, PNG)).status, 404);
  const own = await folder(member, 'member', 'private');
  assert.deepEqual(await listed(member, own), []);
  assert.equal(await listed(guest, own), null);
  assert.deepEqual(await listed(admin, own), []);
});

test('rename, move, search and delete', async () => {
  const one = await folder(admin, 'one', 'public');
  const two = await folder(admin, 'two', 'public');
  assert.equal((await admin('POST', '/api/folders', { name: `ONE-${tag}`, visibility: 'public' })).status, 409);
  assert.equal((await admin('PATCH', `/api/folders/${two}`, { name: `one-${tag}` })).status, 409);
  assert.equal((await admin('PATCH', `/api/folders/${two}`, { name: `renamed-${tag}` })).status, 200);

  const id = await upload(admin, 'public', one);
  const moved = await admin('PATCH', `/api/images/${id}`, { name: `100%_${tag}.png`, folderId: two });
  assert.equal(moved.data.folderId, two);
  assert.deepEqual(await listed(guest, one), []);
  const found = await guest('GET', `/api/images?q=${encodeURIComponent(`100%_${tag}`)}`);
  assert.deepEqual(found.data.images.map((i) => i.id), [id]);

  const sub = await folder(admin, 'child', 'public', two);
  const deep = await upload(admin, 'public', sub);
  assert.equal((await admin('DELETE', `/api/images/${id}`)).status, 200);
  assert.equal((await guest('GET', `/raw/${id}.png`)).status, 404);
  assert.equal((await admin('DELETE', `/api/folders/${two}`)).status, 200);
  assert.equal((await guest('GET', `/raw/${deep}.png`)).status, 404);
  assert.equal((await guest('GET', `/f/${sub}`)).status, 404);
});

test('several images can be changed together, all or nothing', async () => {
  const from = await folder(admin, 'from', 'public');
  const to = await folder(admin, 'to', 'public');
  const foreign = await folder(member, 'foreign', 'private');
  const ids = [await upload(admin, 'public', from), await upload(admin, 'public', from), await upload(admin, 'public', from)];
  const two = ids.slice(0, 2);

  assert.equal((await guest('DELETE', '/api/images', { ids })).status, 401);
  assert.equal((await member('DELETE', '/api/images', { ids })).status, 404);
  assert.equal((await member('PATCH', '/api/images', { ids, visibility: 'private' })).status, 404);
  assert.equal((await admin('DELETE', '/api/images', { ids: [...ids, 'missing000'] })).status, 404);
  for (const bad of [[], 'x', [1], undefined]) assert.equal((await admin('DELETE', '/api/images', { ids: bad })).status, 400);
  assert.equal((await admin('PATCH', '/api/images', { ids })).status, 400);
  const own = await upload(member, 'public', foreign);
  assert.equal((await member('PATCH', '/api/images', { ids: [own], folderId: to })).status, 404);
  assert.equal((await listed(guest, from)).length, 3);

  assert.equal((await admin('PATCH', '/api/images', { ids: two, folderId: to })).status, 200);
  assert.deepEqual((await listed(guest, to)).sort(), [...two].sort());
  assert.equal((await admin('PATCH', '/api/images', { ids: two, visibility: 'private' })).status, 200);
  assert.deepEqual(await listed(guest, to), []);
  assert.equal((await guest('GET', `/raw/${two[0]}.png`)).status, 404);
  assert.equal((await listed(admin, to)).length, 2);

  assert.equal((await admin('DELETE', '/api/images', { ids: two })).status, 200);
  assert.deepEqual(await listed(admin, to), []);
  assert.deepEqual(await listed(guest, from), [ids[2]]);
});

test('paging returns every image once', async () => {
  const folderId = await folder(admin, 'many', 'public');
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(...(await Promise.all(Array.from({ length: 10 }, () => upload(admin, 'public', folderId)))));
  const first = (await guest('GET', `/api/images?folder=${folderId}`)).data;
  assert.equal(first.total, 50);
  assert.equal(first.images.length, 48);
  const second = (await guest('GET', `/api/images?folder=${folderId}&cursor=${first.nextCursor}`)).data;
  assert.equal(second.nextCursor, null);
  assert.deepEqual([...first.images, ...second.images].map((i) => i.id).sort(), ids.sort());
});

test('signing out ends the session', async () => {
  const session = client();
  await session('POST', '/api/login', { username: 'test-member', password: PASSWORD });
  assert.equal((await session('GET', '/admin')).status, 200);
  await session('POST', '/api/logout');
  assert.equal((await session('GET', '/admin')).status, 302);
});
