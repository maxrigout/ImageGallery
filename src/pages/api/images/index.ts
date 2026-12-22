import { env } from 'cloudflare:workers';
import { deleteFiles, listFolders, listImages, originalKey, requireManagedFolder, requireManagedImages } from '../../../lib/gallery';
import { HttpError, json, parseFolderId, parseName, parseVisibility, readJson, requireUser, route } from '../../../lib/http';
import { shortId } from '../../../lib/id';
import { MAX_UPLOAD_BYTES, sniffImage } from '../../../lib/images';
import { parseSort } from '../../../lib/sort';

export const GET = route(async (ctx) => {
  const user = requireUser(ctx);
  const { url } = ctx;
  const folders = await listFolders(user);
  const folderId = url.searchParams.get('folder');
  return json(await listImages(user, folders, {
    folderId,
    sort: parseSort(url.searchParams.get('sort'), !!folderId),
    search: url.searchParams.get('q') ?? '',
    cursor: url.searchParams.get('cursor'),
  }));
});

/** Moves several images or changes their visibility. */
export const PATCH = route(async (ctx) => {
  const user = requireUser(ctx);
  const body = await readJson(ctx.request);
  const images = await requireManagedImages(user, body.ids);
  const sets: string[] = [];
  const values: (string | null)[] = [];
  if ('visibility' in body) {
    sets.push('visibility = ?');
    values.push(parseVisibility(body.visibility));
  }
  if ('folderId' in body) {
    const folderId = parseFolderId(body.folderId);
    if (folderId) await requireManagedFolder(user, folderId);
    sets.push('folder_id = ?');
    values.push(folderId);
  }
  if (!sets.length) throw new HttpError(400, 'Nothing to change');
  await env.DB.prepare(`UPDATE images SET ${sets.join(', ')} WHERE id IN (SELECT value FROM json_each(?))`)
    .bind(...values, JSON.stringify(images.map((image) => image.id))).run();
  return json({ ok: true });
});

export const DELETE = route(async (ctx) => {
  const user = requireUser(ctx);
  const images = await requireManagedImages(user, (await readJson(ctx.request)).ids);
  await env.DB.prepare('DELETE FROM images WHERE id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(images.map((image) => image.id))).run();
  await deleteFiles(images.map((image) => image.storage_id));
  return json({ ok: true });
});

const parseSize = (value: string | null) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 1_000_000 ? n : null;
};

/** The request body is the file itself; its details are in the query string. */
export const POST = route(async (ctx) => {
  const user = requireUser(ctx);
  const params = ctx.url.searchParams;
  const name = parseName(params.get('name'));
  const visibility = parseVisibility(params.get('visibility'));
  const folderId = parseFolderId(params.get('folder'));
  if (folderId) await requireManagedFolder(user, folderId);

  const size = Number(ctx.request.headers.get('content-length'));
  if (!ctx.request.body || !size) throw new HttpError(400, 'The file is empty');
  if (size > MAX_UPLOAD_BYTES) throw new HttpError(413, 'The file is larger than 50 MB');

  // Read just enough to identify the type, then stream the rest so big files never sit in memory.
  const reader = ctx.request.body.getReader();
  let head = new Uint8Array(0);
  while (head.length < 32) {
    const { done, value } = await reader.read();
    if (done) break;
    const joined = new Uint8Array(head.length + value.length);
    joined.set(head);
    joined.set(value, head.length);
    head = joined;
  }
  const mime = sniffImage(head);
  if (!mime) {
    await reader.cancel();
    throw new HttpError(415, 'Only JPEG, PNG, GIF, WebP and AVIF images can be uploaded');
  }

  const id = shortId();
  const storageId = crypto.randomUUID();
  const { readable, writable } = new FixedLengthStream(size);
  const copy = async () => {
    const writer = writable.getWriter();
    try {
      await writer.write(head);
      for (let part = await reader.read(); !part.done; part = await reader.read()) await writer.write(part.value);
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
      throw error;
    }
  };

  try {
    await Promise.all([
      env.BUCKET.put(originalKey(storageId), readable, { httpMetadata: { contentType: mime } }),
      copy(),
    ]);
    await env.DB.prepare(
      `INSERT INTO images (id, storage_id, owner_id, folder_id, name, mime, size, width, height, visibility, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id, storageId, user.id, folderId, name, mime, size,
      parseSize(params.get('width')), parseSize(params.get('height')), visibility, Date.now(),
    ).run();
  } catch (error) {
    await deleteFiles([storageId]).catch(console.error);
    throw error;
  }
  return json({ id }, 201);
});
