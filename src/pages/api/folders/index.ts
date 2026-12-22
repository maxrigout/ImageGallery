import { env } from 'cloudflare:workers';
import { listFolders, requireManagedFolder } from '../../../lib/gallery';
import { HttpError, json, parseFolderId, parseName, parseVisibility, readJson, requireUser, route } from '../../../lib/http';
import { shortId } from '../../../lib/id';

export const GET = route(async (ctx) => json(await listFolders(requireUser(ctx))));

export const POST = route(async (ctx) => {
  const user = requireUser(ctx);
  const body = await readJson(ctx.request);
  const name = parseName(body.name);
  const visibility = parseVisibility(body.visibility);
  const parentId = parseFolderId(body.parentId);
  if (parentId) await requireManagedFolder(user, parentId);

  const id = shortId();
  const { meta } = await env.DB.prepare(
    `INSERT INTO folders (id, owner_id, parent_id, name, visibility, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
  ).bind(id, user.id, parentId, name, visibility, Date.now()).run();
  if (!meta.changes) throw new HttpError(409, 'A folder with that name already exists here');
  return json({ id }, 201);
});
