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
    for (const path of [`/raw/${shown}.png`, `/thumb/${shown}`, `/i/${shown}`]) assert.equal((await as('GET', path)).status, 200, path);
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

  await admin('PATCH', `/api/folders/${top}`, { visibility: 'public' });
  assert.equal((await guest('GET', `/raw/${id}.png`)).status, 200);
  assert.deepEqual(await listed(admin, top), [id]);
  const { files } = (await admin('GET', `/api/folders/${top}/files`)).data;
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
});

test('the gallery is only for signed-in users, who see only what is theirs', async () => {
  const mine = await folder(member, 'mine', 'public');
  const theirs = await folder(admin, 'theirs', 'public');
  const myImage = await upload(member, 'public', mine);
  const theirImage = await upload(admin, 'public', theirs);
  const myLoose = await upload(member, 'public');

  for (const path of ['/', `/f/${mine}`, '/f/missing000']) {
    const page = await guest('GET', path);
    assert.equal(page.status, 302, path);
    assert.equal(page.headers.get('location'), '/login', path);
    assert.ok(!page.bytes.toString().includes(tag), path);
  }
  for (const path of ['/api/folders', '/api/images', `/api/images?folder=${mine}`, `/api/folders/${mine}/files`]) {
    assert.equal((await guest('GET', path)).status, 401, path);
  }
  assert.equal((await guest('GET', '/login')).status, 200);
  assert.equal((await member('GET', '/login')).headers.get('location'), '/');

  for (const [as, own, other, ownImage, otherImage] of [[member, mine, theirs, myImage, theirImage], [admin, theirs, mine, theirImage, myImage]]) {
    const folders = (await as('GET', '/api/folders')).data.map((f) => f.id);
    assert.ok(folders.includes(own) && !folders.includes(other));
    const found = (await as('GET', '/api/images')).data.images.map((i) => i.id);
    assert.ok(found.includes(ownImage) && !found.includes(otherImage));
    const home = (await as('GET', '/')).bytes.toString();
    assert.ok(home.includes(own) && !home.includes(other) && !home.includes(otherImage));
    assert.equal((await as('GET', `/f/${own}`)).status, 200);
    assert.equal((await as('GET', `/f/${other}`)).status, 404);
    assert.equal(await listed(as, other), null);
    assert.equal((await as('GET', `/api/folders/${other}/files`)).status, 404);
  }
  assert.equal((await member('DELETE', `/api/images/${myLoose}`)).status, 200);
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
  assert.deepEqual(await listed(admin, one), []);
  const found = await admin('GET', `/api/images?q=${encodeURIComponent(`100%_${tag}`)}`);
  assert.deepEqual(found.data.images.map((i) => i.id), [id]);

  const sub = await folder(admin, 'child', 'public', two);
  const deep = await upload(admin, 'public', sub);
  assert.equal((await admin('DELETE', `/api/images/${id}`)).status, 200);
  assert.equal((await guest('GET', `/raw/${id}.png`)).status, 404);
  assert.equal((await admin('DELETE', `/api/folders/${two}`)).status, 200);
  assert.equal((await guest('GET', `/raw/${deep}.png`)).status, 404);
  assert.equal((await admin('GET', `/f/${sub}`)).status, 404);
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
  assert.equal((await listed(admin, from)).length, 3);

  assert.equal((await admin('PATCH', '/api/images', { ids: two, folderId: to })).status, 200);
  assert.deepEqual((await listed(admin, to)).sort(), [...two].sort());
  assert.equal((await admin('PATCH', '/api/images', { ids: two, visibility: 'private' })).status, 200);
    assert.equal((await guest('GET', `/raw/${two[0]}.png`)).status, 404);
  assert.equal((await listed(admin, to)).length, 2);

  assert.equal((await admin('DELETE', '/api/images', { ids: two })).status, 200);
  assert.deepEqual(await listed(admin, to), []);
  assert.deepEqual(await listed(admin, from), [ids[2]]);
});

test('paging returns every image once', async () => {
  const folderId = await folder(admin, 'many', 'public');
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(...(await Promise.all(Array.from({ length: 10 }, () => upload(admin, 'public', folderId)))));
  const first = (await admin('GET', `/api/images?folder=${folderId}`)).data;
  assert.equal(first.total, 50);
  assert.equal(first.images.length, 48);
  const second = (await admin('GET', `/api/images?folder=${folderId}&cursor=${first.nextCursor}`)).data;
  assert.equal(second.nextCursor, null);
  assert.deepEqual([...first.images, ...second.images].map((i) => i.id).sort(), ids.sort());
});

test('folders can be arranged and nested', async () => {
  const top = await folder(admin, 'arrange', 'private');
  const ids = {};
  for (const name of ['a', 'b', 'c']) ids[name] = await folder(admin, name, 'public', top);
  const { a, b, c } = ids;
  const inside = async (parent) => (await admin('GET', '/api/folders')).data.filter((f) => f.parentId === parent).map((f) => f.id);
  const move = (id, target, side, as = admin) => as('PUT', `/api/folders/${id}/move`, { target, side }).then(({ status }) => status);
  assert.deepEqual(await inside(top), [a, b, c]);
  assert.equal(await move(c, a, 'before', guest), 401);
  assert.equal(await move(c, a, 'before', member), 404);
  assert.equal(await move(c, 'missing000', 'before'), 404);
  assert.equal(await move(c, a, 'x'), 400);
  assert.equal(await move(top, a, 'inside'), 400);
  assert.equal(await move(top, top, 'before'), 400);
  assert.equal(await move(c, a, 'before'), 200);
  assert.deepEqual(await inside(top), [c, a, b]);
  assert.equal(await move(c, a, 'after'), 200);
  assert.deepEqual(await inside(top), [a, c, b]);
  const added = await folder(admin, 'aa', 'public', top);
  assert.deepEqual(await inside(top), [a, c, b, added]);

  assert.equal(await move(b, a, 'inside'), 200);
  assert.deepEqual([await inside(top), await inside(a)], [[a, c, added], [b]]);
  assert.equal(await move(a, b, 'inside'), 400);
  const twin = await folder(admin, 'b', 'public', top);
  assert.equal(await move(twin, b, 'before'), 409);
  assert.deepEqual(await inside(a), [b]);
  await admin('DELETE', `/api/folders/${twin}`);

  // Leaving a private folder makes public content reachable, and the other way round.
  const image = await upload(admin, 'public', b);
  assert.equal((await guest('GET', `/raw/${image}.png`)).status, 404);
  assert.equal(await move(b, top, 'after'), 200);
  created.push([admin, b]);
  assert.equal((await guest('GET', `/raw/${image}.png`)).status, 200);
  assert.equal(await move(b, top, 'inside'), 200);
  assert.equal((await guest('GET', `/raw/${image}.png`)).status, 404);
});

test('images can be sorted, and arranged by hand', async () => {
  const folderId = await folder(admin, 'sorted', 'public');
  const names = ['b2.png', 'B10.png', 'a.png', 'c.png'];
  const ids = {};
  for (const name of names) ids[name] = await upload(admin, 'public', folderId, name);
  const order = (extra = '') => admin('GET', `/api/images?folder=${folderId}${extra}`).then(({ data }) => data.images.map((i) => i.name));
  const arrange = (body, as = admin) => as('PUT', `/api/folders/${folderId}/order`, body);
  assert.deepEqual(await order('&sort=name'), ['a.png', 'b2.png', 'B10.png', 'c.png']);
  assert.deepEqual(await order('&sort=name-desc'), ['c.png', 'B10.png', 'b2.png', 'a.png']);
  assert.deepEqual(await order('&sort=oldest'), names);
  assert.deepEqual(await order(), names.toReversed());

  const move = { ids: [ids['b2.png'], ids['c.png']], target: ids['a.png'], side: 'after' };
  assert.equal((await arrange(move, guest)).status, 401);
  assert.equal((await arrange(move, member)).status, 404);
  assert.equal((await arrange({ ...move, target: ids['c.png'] })).status, 404);
  assert.equal((await arrange({ ...move, side: 'x' })).status, 400);
  assert.equal((await arrange({ sort: 'x' })).status, 400);
  assert.equal((await arrange(move)).status, 200);
  assert.deepEqual(await order(), ['a.png', 'c.png', 'b2.png', 'B10.png']);

  // Keep splitting the same gap until there is no room left in it.
  for (let i = 0; i < 40; i++) {
    const [first, second, third] = await order();
    assert.equal((await arrange({ ids: [ids[third]], target: ids[first], side: 'after' })).status, 200);
    assert.deepEqual((await order()).slice(0, 3), [first, third, second]);
  }

  assert.equal((await arrange({ sort: 'name' })).status, 200);
  assert.deepEqual(await order(), ['a.png', 'b2.png', 'B10.png', 'c.png']);
  await upload(admin, 'public', folderId, 'new.png');
  assert.equal((await order())[0], 'new.png');
});

test('every sort pages through all images once, also after arranging', async () => {
  const folderId = await folder(admin, 'pages', 'public');
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(...(await Promise.all(Array.from({ length: 10 }, (_, n) => upload(admin, 'public', folderId, `n${n}.png`)))));
  const page = (sort, cursor = '') => admin('GET', `/api/images?${new URLSearchParams({ folder: folderId, sort, cursor })}`).then(({ data }) => data);
  for (const sort of ['custom', 'newest', 'oldest', 'name', 'name-desc', 'largest', 'smallest']) {
    const first = await page(sort);
    const second = await page(sort, first.nextCursor);
    assert.deepEqual([...first.images, ...second.images].map((i) => i.id).sort(), [...ids].sort(), sort);
  }
  // The answer's cursor continues after the last image on screen.
  const shown = (await page('custom')).images.map((i) => i.id);
  const { data } = await admin('PUT', `/api/folders/${folderId}/order`, { ids: [shown[0]], target: shown[47], side: 'after', last: shown[0] });
  const rest = (await page('custom', data.cursor)).images.map((i) => i.id);
  assert.deepEqual([...shown, ...rest].sort(), [...ids].sort());
});

test('signing out ends the session', async () => {
  const session = client();
  await session('POST', '/api/login', { username: 'test-member', password: PASSWORD });
  assert.equal((await session('GET', '/admin')).status, 200);
  await session('POST', '/api/logout');
  assert.equal((await session('GET', '/admin')).status, 302);
});
