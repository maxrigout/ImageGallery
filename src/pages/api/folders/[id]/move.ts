import { moveFolder } from '../../../../lib/gallery';
import { json, readJson, requireUser, route } from '../../../../lib/http';

/** Moves the folder next to another one, or into it. Send { target, side: 'before' | 'after' | 'inside' }. */
export const PUT = route(async (ctx) => {
  await moveFolder(requireUser(ctx), ctx.params.id!, await readJson(ctx.request));
  return json({ ok: true });
});
