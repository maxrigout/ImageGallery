import { listFolders, listImages } from '../../../../lib/gallery';
import { HttpError, json, requireUser, route } from '../../../../lib/http';

/** Everything the user has in a folder, for building a ZIP in the browser. */
export const GET = route(async (ctx) => {
  const user = requireUser(ctx);
  const folders = await listFolders(user);
  const root = folders.find((f) => f.id === ctx.params.id);
  if (!root) throw new HttpError(404, 'Folder not found');
  const { images } = await listImages(user, folders, { folderId: root.id, limit: 100_000 });

  const paths = new Map(folders.map((f) => [f.id, f.path.slice(root.path.length).split(' / ').filter(Boolean)]));
  return json({
    name: root.name,
    files: images.map((image) => ({
      url: `/raw/${image.id}.${image.ext}`,
      dir: paths.get(image.folderId!) ?? [],
      name: image.name,
      ext: image.ext,
      createdAt: image.createdAt,
    })),
  });
});
