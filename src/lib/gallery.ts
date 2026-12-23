import { env } from 'cloudflare:workers';
import type { User } from './auth';
import { HttpError } from './http';
import { extensionFor } from './images';
import { defaultSort, isSort, type Sort } from './sort';
import type { FolderInfo, ImageInfo, ImagePage, Visibility } from './types';

const PAGE_SIZE = 48;

interface FolderRow {
  id: string;
  owner_id: string;
  parent_id: string | null;
  name: string;
  visibility: Visibility;
  /** Place among its siblings; null until they are arranged by hand. */
  position?: number | null;
}

export interface ImageRow {
  id: string;
  storage_id: string;
  owner_id: string;
  folder_id: string | null;
  name: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  has_thumb: number;
  visibility: Visibility;
  created_at: number;
  /** Place in the custom order; null until the image is moved by hand. */
  position: number | null;
}

export const canManage = (user: User | null, ownerId: string) =>
  !!user && (user.role === 'admin' || user.id === ownerId);

/** The user's own folders, in tree order (parents before children, siblings in their custom order, then by name). */
export async function listFolders(user: User): Promise<FolderInfo[]> {
  const { results: rows } = await env.DB.prepare('SELECT * FROM folders').all<FolderRow>();
  const byId = new Map(rows.map((row) => [row.id, row]));

  const publicIds = new Set<string>();
  for (const row of rows) {
    let at: FolderRow | undefined = row;
    while (at?.visibility === 'public' && at.parent_id) at = byId.get(at.parent_id);
    if (at?.visibility === 'public') publicIds.add(row.id);
  }

  const own = rows.filter((row) => row.owner_id === user.id);
  const ownIds = new Set(own.map((row) => row.id));

  const counts = await env.DB.prepare(
    'SELECT folder_id AS id, count(*) AS n FROM images WHERE folder_id IS NOT NULL AND owner_id = ? GROUP BY folder_id',
  ).bind(user.id).all<{ id: string; n: number }>();
  const direct = new Map(counts.results.map((row) => [row.id, row.n]));

  // A folder inside someone else's folder is shown at the top level.
  const children = Map.groupBy(own, (row) => (row.parent_id && ownIds.has(row.parent_id) ? row.parent_id : null));
  const out: FolderInfo[] = [];
  const walk = (parentId: string | null, prefix: string, depth: number): number => {
    let sum = 0;
    const siblings = (children.get(parentId) ?? []).sort(
      (a, b) =>
        (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) ||
        a.name.localeCompare(b.name, 'en', { numeric: true }),
    );
    for (const row of siblings) {
      const info: FolderInfo = {
        id: row.id,
        parentId,
        name: row.name,
        visibility: row.visibility,
        isPublic: publicIds.has(row.id),
        canManage: canManage(user, row.owner_id),
        path: prefix + row.name,
        depth,
        count: 0,
      };
      out.push(info);
      info.count = (direct.get(row.id) ?? 0) + walk(row.id, `${info.path} / `, depth + 1);
      sum += info.count;
    }
    return sum;
  };
  walk(null, '', 0);
  return out;
}

/** A folder's own id plus those of every listed folder beneath it. */
export function subtreeIds(folders: FolderInfo[], rootId: string): string[] {
  const ids = new Set([rootId]);
  // Works in one pass because parents come before their children.
  for (const folder of folders) if (folder.parentId && ids.has(folder.parentId)) ids.add(folder.id);
  return [...ids];
}

export function toImageInfo(row: ImageRow, user: User | null, folderIsPublic: boolean): ImageInfo {
  return {
    id: row.id,
    folderId: row.folder_id,
    name: row.name,
    ext: extensionFor(row.mime),
    size: row.size,
    width: row.width,
    height: row.height,
    visibility: row.visibility,
    isPublic: row.visibility === 'public' && folderIsPublic,
    canManage: canManage(user, row.owner_id),
    createdAt: row.created_at,
  };
}

export interface ImageQuery {
  folderId?: string | null;
  search?: string;
  sort?: Sort;
  cursor?: string | null;
  limit?: number;
}

interface Where {
  sql: string;
  params: unknown[];
}

/** SQL condition (on images `i`) for a query on the user's own images. A folder includes the images of its subfolders. */
function queryWhere(user: User, folders: FolderInfo[], query: ImageQuery): Where {
  let sql = 'i.owner_id = ?';
  const params: unknown[] = [user.id];

  if (query.folderId) {
    if (!folders.some((f) => f.id === query.folderId)) throw new HttpError(404, 'Folder not found');
    sql += ' AND i.folder_id IN (SELECT value FROM json_each(?))';
    params.push(JSON.stringify(subtreeIds(folders, query.folderId)));
  }

  const search = query.search?.trim().toLowerCase().slice(0, 100);
  if (search) {
    const matching = folders.filter((f) => f.path.toLowerCase().includes(search)).map((f) => f.id);
    sql += ' AND (instr(lower(i.name), ?) > 0 OR i.folder_id IN (SELECT value FROM json_each(?)))';
    params.push(search, JSON.stringify(matching));
  }
  return { sql, params };
}

const position = (row: ImageRow) => row.position ?? row.created_at;

/** Sorts that the database can do. `key` must give the same value as `sql`. */
const SORT_KEYS: Record<Exclude<Sort, 'name' | 'name-desc'>, { sql: string; key: (row: ImageRow) => number; order: 'ASC' | 'DESC' }> = {
  custom: { sql: 'ifnull(i.position, i.created_at)', key: position, order: 'DESC' },
  newest: { sql: 'i.created_at', key: (row) => row.created_at, order: 'DESC' },
  oldest: { sql: 'i.created_at', key: (row) => row.created_at, order: 'ASC' },
  largest: { sql: 'i.size', key: (row) => row.size, order: 'DESC' },
  smallest: { sql: 'i.size', key: (row) => row.size, order: 'ASC' },
};

/** Pads numbers, so "image 2" comes before "image 10", and puts accented letters next to plain ones. */
const nameKey = (name: string) => name.normalize('NFD').toLowerCase().replace(/\d+/g, (digits) => digits.padStart(12, '0'));

const makeCursor = (key: string | number, id: string) => `${key}_${id}`;

function parseCursor(cursor: string): { key: string; id: string } {
  const at = cursor.lastIndexOf('_');
  if (at < 1 || at === cursor.length - 1) throw new HttpError(400, 'Invalid cursor');
  return { key: cursor.slice(0, at), id: cursor.slice(at + 1) };
}

/** Loads one page of matching images in order. Images with equal keys are ordered by id. */
async function sortedImages(where: Where, sort: Sort, cursor: string | null | undefined, limit: number) {
  const after = cursor ? parseCursor(cursor) : null;
  let rows: ImageRow[];
  let keyOf: (row: ImageRow) => string | number;

  if (sort === 'name' || sort === 'name-desc') {
    // SQLite cannot sort names the way people expect, so sort just the names here and then load the page.
    keyOf = (row) => nameKey(row.name);
    const { results } = await env.DB.prepare(`SELECT i.id, i.name FROM images i WHERE ${where.sql}`)
      .bind(...where.params).all<{ id: string; name: string }>();
    const direction = sort === 'name' ? 1 : -1;
    const compare = (a: { key: string; id: string }, b: { key: string; id: string }) =>
      direction * (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const ids = results
      .map((row) => ({ id: row.id, key: nameKey(row.name) }))
      .filter((entry) => !after || compare(entry, after) > 0)
      .sort(compare)
      .slice(0, limit + 1)
      .map((entry) => entry.id);
    const page = await env.DB.prepare('SELECT * FROM images WHERE id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(ids)).all<ImageRow>();
    const byId = new Map(page.results.map((row) => [row.id, row]));
    rows = ids.flatMap((id) => byId.get(id) ?? []);
  } else {
    const { sql: column, key, order } = SORT_KEYS[sort];
    keyOf = key;
    let { sql } = where;
    const params = [...where.params];
    if (after) {
      if (!Number.isFinite(Number(after.key))) throw new HttpError(400, 'Invalid cursor');
      sql += ` AND (${column}, i.id) ${order === 'DESC' ? '<' : '>'} (?, ?)`;
      params.push(Number(after.key), after.id);
    }
    const { results } = await env.DB.prepare(
      `SELECT i.* FROM images i WHERE ${sql} ORDER BY ${column} ${order}, i.id ${order} LIMIT ?`,
    ).bind(...params, limit + 1).all<ImageRow>();
    rows = results;
  }

  const more = rows.length > limit;
  rows = rows.slice(0, limit);
  const last = rows.at(-1);
  return { rows, nextCursor: more && last ? makeCursor(keyOf(last), last.id) : null };
}

export async function listImages(user: User, folders: FolderInfo[], query: ImageQuery): Promise<ImagePage> {
  const where = queryWhere(user, folders, query);
  const total = await env.DB.prepare(`SELECT count(*) AS n FROM images i WHERE ${where.sql}`).bind(...where.params).first<number>('n');
  const sort = query.sort ?? defaultSort(!!query.folderId);
  const { rows, nextCursor } = await sortedImages(where, sort, query.cursor, query.limit ?? PAGE_SIZE);
  const publicIds = new Set(folders.filter((f) => f.isPublic).map((f) => f.id));
  return {
    images: rows.map((row) => toImageInfo(row, user, !row.folder_id || publicIds.has(row.folder_id))),
    nextCursor,
    total: total ?? 0,
  };
}

// Positions are rounded to this many per millisecond, which a REAL stores exactly.
const POSITIONS_PER_MS = 100;
const DEFAULT_GAP = 1000;

/** Changes a folder's custom order; see the order route. Returns the cursor after the image `change.last`. */
export async function arrangeFolder(user: User, folderId: string, change: Record<string, unknown>): Promise<string | null> {
  await requireManagedFolder(user, folderId);
  const where = queryWhere(user, await listFolders(user), { folderId });
  if (change.sort !== undefined && !isSort(change.sort)) throw new HttpError(400, 'Unknown sort order');
  let { rows } = await sortedImages(where, change.sort ?? 'custom', null, 100_000);
  const positions = new Map<string, number>();
  const set = (row: ImageRow, value: number) => positions.set(row.id, Math.round(value * POSITIONS_PER_MS) / POSITIONS_PER_MS);

  let fits = false;
  if (change.sort === undefined) {
    const ids = new Set((await requireManagedImages(user, change.ids)).map((image) => image.id));
    const moving = rows.filter((row) => ids.has(row.id));
    const rest = rows.filter((row) => !ids.has(row.id));
    const target = rest.findIndex((row) => row.id === change.target);
    if (moving.length !== ids.size || target < 0) throw new HttpError(404, 'Some of these images are no longer in this folder. Reload the page and try again.');
    if (change.side !== 'before' && change.side !== 'after') throw new HttpError(400, 'Side must be before or after');
    const at = change.side === 'after' ? target + 1 : target;
    rows = [...rest.slice(0, at), ...moving, ...rest.slice(at)];

    // Usually only the moved images change: they are spread between their new neighbours.
    const above = rest[at - 1] && position(rest[at - 1]);
    const below = rest[at] && position(rest[at]);
    const gap = above === undefined || below === undefined ? DEFAULT_GAP : (above - below) / (moving.length + 1);
    const top = above ?? below + gap * (moving.length + 1);
    fits = gap >= 5 / POSITIONS_PER_MS;
    if (fits) moving.forEach((row, i) => set(row, top - gap * (i + 1)));
  }
  if (!fits && rows.length) {
    // No room left there, or a whole new order: space all images evenly.
    const values = rows.map(position);
    const top = values.reduce((a, b) => Math.max(a, b));
    const bottom = values.reduce((a, b) => Math.min(a, b));
    const gap = Math.max(DEFAULT_GAP, (top - bottom) / rows.length);
    rows.forEach((row, i) => set(row, top - gap * i));
  }

  await env.DB.prepare(
    `UPDATE images SET position = c.position
     FROM (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS position FROM json_each(?)) AS c
     WHERE images.id = c.id`,
  ).bind(JSON.stringify([...positions])).run();
  const last = rows.find((row) => row.id === change.last);
  return last ? makeCursor(positions.get(last.id) ?? position(last), last.id) : null;
}

/** Loads one image if the viewer may see it. Hidden and missing images look the same. */
export async function getImage(user: User | null, id: string): Promise<{ row: ImageRow; isPublic: boolean } | null> {
  const row = await env.DB.prepare(
    `WITH RECURSIVE up (id, parent_id, visibility) AS (
       SELECT f.id, f.parent_id, f.visibility FROM folders f JOIN images i ON i.folder_id = f.id WHERE i.id = ?1
       UNION ALL
       SELECT p.id, p.parent_id, p.visibility FROM folders p JOIN up ON p.id = up.parent_id
     )
     SELECT i.*, (SELECT count(*) FROM up WHERE visibility = 'private') AS private_folders FROM images i WHERE i.id = ?1`,
  ).bind(id).first<ImageRow & { private_folders: number }>();
  if (!row) return null;
  const isPublic = row.visibility === 'public' && row.private_folders === 0;
  return isPublic || canManage(user, row.owner_id) ? { row, isPublic } : null;
}

export async function requireManagedImage(user: User, id: string): Promise<ImageRow> {
  const found = await getImage(user, id);
  if (!found) throw new HttpError(404, 'Image not found');
  if (!canManage(user, found.row.owner_id)) throw new HttpError(403, 'Not allowed');
  return found.row;
}

/** Loads several images to change together. If any is missing or not theirs, nothing is changed. */
export async function requireManagedImages(user: User, value: unknown): Promise<{ id: string; storage_id: string }[]> {
  if (!Array.isArray(value) || !value.length || !value.every((id) => typeof id === 'string')) {
    throw new HttpError(400, 'Select at least one image');
  }
  const ids = [...new Set<string>(value)];
  if (ids.length > 5000) throw new HttpError(400, 'Select 5000 images at most');
  const { results } = await env.DB.prepare(
    'SELECT id, storage_id, owner_id FROM images WHERE id IN (SELECT value FROM json_each(?))',
  ).bind(JSON.stringify(ids)).all<{ id: string; storage_id: string; owner_id: string }>();
  if (results.length !== ids.length || !results.every((row) => canManage(user, row.owner_id))) {
    throw new HttpError(404, 'Some of these images no longer exist or are not yours. Reload the page and try again.');
  }
  return results;
}

export async function requireManagedFolder(user: User, id: string): Promise<FolderRow> {
  const row = await env.DB.prepare('SELECT id, owner_id, parent_id, name, visibility FROM folders WHERE id = ?').bind(id).first<FolderRow>();
  // Same answer for missing and foreign folders, so private ids cannot be probed.
  if (!row || !canManage(user, row.owner_id)) throw new HttpError(404, 'Folder not found');
  return row;
}

/** Moves a folder before, after or into another one of the user's folders; see the move route. */
export async function moveFolder(user: User, id: string, change: Record<string, unknown>): Promise<void> {
  const folders = await listFolders(user);
  const folder = folders.find((f) => f.id === id);
  const target = folders.find((f) => f.id === change.target);
  if (!folder || !target) throw new HttpError(404, 'Folder not found');
  const { side } = change;
  if (side !== 'before' && side !== 'after' && side !== 'inside') throw new HttpError(400, 'Side must be before, after or inside');
  if (subtreeIds(folders, id).includes(target.id)) throw new HttpError(400, 'A folder cannot be moved into itself');

  const parentId = side === 'inside' ? target.id : target.parentId;
  if (parentId !== folder.parentId) {
    const { meta } = await env.DB.prepare('UPDATE OR IGNORE folders SET parent_id = ? WHERE id = ?').bind(parentId, id).run();
    if (!meta.changes) throw new HttpError(409, 'A folder with that name already exists there');
  }
  const siblings = folders.filter((f) => f.parentId === parentId && f.id !== id).map((f) => f.id);
  const at = side === 'inside' ? siblings.length : siblings.indexOf(target.id) + (side === 'after' ? 1 : 0);
  siblings.splice(at, 0, id);
  await env.DB.prepare(
    'UPDATE folders SET position = c.key FROM (SELECT key, value FROM json_each(?)) AS c WHERE folders.id = c.value',
  ).bind(JSON.stringify(siblings)).run();
}

export const thumbKey = (storageId: string) => `thumbs/${storageId}`;
export const originalKey = (storageId: string) => `originals/${storageId}`;

export async function deleteFiles(storageIds: string[]): Promise<void> {
  const keys = storageIds.flatMap((id) => [originalKey(id), thumbKey(id)]);
  // R2 deletes at most 1000 keys per call.
  for (let i = 0; i < keys.length; i += 1000) await env.BUCKET.delete(keys.slice(i, i + 1000));
}
