import { arrangeFolder } from '../../../../lib/gallery';
import { json, readJson, requireUser, route } from '../../../../lib/http';

/**
 * Changes the folder's custom order. Send { ids, target, side: 'before' | 'after' } to put images next to
 * another one, or { sort } to take over a whole sort order. With `last`, answers with the cursor after that image.
 */
export const PUT = route(async (ctx) => {
  const user = requireUser(ctx);
  return json({ cursor: await arrangeFolder(user, ctx.params.id!, await readJson(ctx.request)) });
});
