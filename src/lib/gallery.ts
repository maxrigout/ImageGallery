import { env } from 'cloudflare:workers';
import type { User } from './auth';
import { HttpError } from './http';
import { extensionFor } from './images';
import type { FolderInfo, ImageInfo, ImagePage, Visibility } from './types';

const PAGE_SIZE = 48;

interface FolderRow {
  id: string;
  owner_id: string;
  parent_id: string | null;
  name: string;
  visibility: Visibility;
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
}

export const canManage = (user: User | null, ownerId: string) =>
  !!user && (user.role === 'admin' || user.id === ownerId);

/** SQL condition (on images `i`) for what the viewer may see, given the public folder ids. */
function visibleWhere(user: User | null, publicFolderIds: string[]): { sql: string; params: unknown[] } {
  if (user?.role === 'admin') return { sql: '1', params: [] };
  // json_each keeps this to one bound parameter; D1 allows only 100 per query.
  const isPublic = `(i.visibility = 'public' AND (i.folder_id IS NULL OR i.folder_id IN (SELECT value FROM json_each(?))))`;
  const params: unknown[] = [JSON.stringify(publicFolderIds)];
  if (!user) return { sql: isPublic, params };
  return { sql: `(${isPublic} OR i.owner_id = ?)`, params: [...params, user.id] };
}

/** Folders the viewer may see, in tree order (parents before children, siblings by name). */
export async function listFolders(user: User | null): Promise<FolderInfo[]> {
  const { results: rows } = await env.DB.prepare('SELECT id, owner_id, parent_id, name, visibility FROM folders').all<FolderRow>();
  const byId = new Map(rows.map((row) => [row.id, row]));

  const publicIds = new Set<string>();
  for (const row of rows) {
    let at: FolderRow | undefined = row;
    while (at?.visibility === 'public' && at.parent_id) at = byId.get(at.parent_id);
    if (at?.visibility === 'public') publicIds.add(row.id);
  }

  const visible = rows.filter((row) => publicIds.has(row.id) || canManage(user, row.owner_id));
  const visibleIds = new Set(visible.map((row) => row.id));

  const where = visibleWhere(user, [...publicIds]);
  const counts = await env.DB.prepare(
    `SELECT i.folder_id AS id, count(*) AS n FROM images i WHERE i.folder_id IS NOT NULL AND ${where.sql} GROUP BY i.folder_id`,
  ).bind(...where.params).all<{ id: string; n: number }>();
  const direct = new Map(counts.results.map((row) => [row.id, row.n]));

  // A folder whose parent is hidden from the viewer is shown at the top level.
  const children = Map.groupBy(visible, (row) => (row.parent_id && visibleIds.has(row.parent_id) ? row.parent_id : null));
  const out: FolderInfo[] = [];
  const walk = (parentId: string | null, prefix: string, depth: number): number => {
    let sum = 0;
    const siblings = (children.get(parentId) ?? []).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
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

/** A folder's own id plus those of every visible folder beneath it. */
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
  cursor?: string | null;
  limit?: number;
}

/** Newest first. A folder includes the images of its subfolders. */
export async function listImages(user: User | null, folders: FolderInfo[], query: ImageQuery): Promise<ImagePage> {
  const publicIds = new Set(folders.filter((f) => f.isPublic).map((f) => f.id));
  const where = visibleWhere(user, [...publicIds]);
  let sql = where.sql;
  const params = [...where.params];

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

  const total = await env.DB.prepare(`SELECT count(*) AS n FROM images i WHERE ${sql}`).bind(...params).first<number>('n');

  if (query.cursor) {
    const [createdAt, id] = query.cursor.split('_');
    if (!/^\d+$/.test(createdAt) || !id) throw new HttpError(400, 'Invalid cursor');
    sql += ' AND (i.created_at, i.id) < (?, ?)';
    params.push(Number(createdAt), id);
  }

  const limit = query.limit ?? PAGE_SIZE;
  const { results } = await env.DB.prepare(
    `SELECT i.* FROM images i WHERE ${sql} ORDER BY i.created_at DESC, i.id DESC LIMIT ?`,
  ).bind(...params, limit + 1).all<ImageRow>();

  const rows = results.slice(0, limit);
  const last = rows.at(-1);
  return {
    images: rows.map((row) => toImageInfo(row, user, !row.folder_id || publicIds.has(row.folder_id))),
    nextCursor: results.length > limit && last ? `${last.created_at}_${last.id}` : null,
    total: total ?? 0,
  };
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

export const thumbKey = (storageId: string) => `thumbs/${storageId}`;
export const originalKey = (storageId: string) => `originals/${storageId}`;

export async function deleteFiles(storageIds: string[]): Promise<void> {
  const keys = storageIds.flatMap((id) => [originalKey(id), thumbKey(id)]);
  // R2 deletes at most 1000 keys per call.
  for (let i = 0; i < keys.length; i += 1000) await env.BUCKET.delete(keys.slice(i, i + 1000));
}
