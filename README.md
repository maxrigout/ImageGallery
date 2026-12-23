# Image Gallery

A self-hosted image gallery built with [Astro](https://astro.build). It runs on Cloudflare as one Worker, with images in R2 and everything else in D1.

## Run it locally

You need [Node.js](https://nodejs.org) 22.23.4 or newer.

```sh
npm install
npm run db:migrate        # create the local database
npm run user -- max       # create an admin; asks for a password
npm run dev               # http://localhost:4321
```

Local data is kept in `.cloudflare/state`. No Cloudflare account is needed.

## Deploy

1. Sign in and create the database:

   ```sh
   npx cf auth login
   npx cf d1 create --name image-gallery
   ```

2. Copy the database's ID from the output into `database.json` as `liveId`. Leave `localId` alone: your local data is stored under it.

3. Create the tables and your admin account, then deploy:

   ```sh
   npm run db:migrate -- --remote
   npm run user -- max --remote
   npm run deploy
   ```

   The first deploy also creates the R2 bucket. R2 must be enabled once in the Cloudflare dashboard.

For later updates, run `npm run deploy`. Run `npm run db:migrate -- --remote` first if `migrations/` has new files.

### Deploy on every push to `main`

In the Cloudflare dashboard, open the `image-gallery` Worker, then **Settings > Builds > Connect**, and choose the GitHub repository. Use these settings:

| Setting | Value |
| --- | --- |
| Git branch | `main` |
| Build command | leave empty (`cf deploy` builds the site itself) |
| Deploy command | `npx cf deploy` |
| Builds for other branches | off |

Database changes are not applied automatically: run `npm run db:migrate -- --remote` before pushing code that needs them.

## Users

Sign-up is disabled. `npm run user` creates an account, or resets the password and role of an existing one:

```sh
npm run user -- <username> [--role admin|user] [--remote]
```

The role is `admin` unless you say otherwise. Everyone sees only their own images and folders in the gallery, admins too. Admins can also open and change any image if they have its address, and see statistics for all users.

## How it works

| URL | What it is |
| --- | --- |
| `/` | Your gallery. Visitors are sent to the sign-in page. |
| `/f/<id>` | One of your folders, including its subfolders. Visitors are sent to the sign-in page. |
| `/i/<id>` | Page for one image, for sharing |
| `/raw/<id>.<ext>` | The original file, for embedding in other sites. **Copy link** copies this address. Add `?download` to save it. |
| `/login`, `/admin` | Sign in; statistics, users and password |

- **Visitors** cannot browse. They can open a public image if they have its address, at `/i/`, `/raw/` or `/thumb/`.
- **Private wins.** An image is public only if it and every folder above it are public. Hidden items answer 404, as if they did not exist. New folders and uploads are set to public unless you choose otherwise.
- **Several images at once:** click **Select** above the images, then pick them. Shift-click picks a range.
- **Moving images:** drag an image onto a folder in the sidebar. Dragging a selected image moves the whole selection.
- **Arranging folders:** drag a folder between two others in the sidebar to change the order, or onto a folder to put it inside. New folders come last.
- **Sorting:** pick a sort order above the images; it only changes what you see now. Folders open in their custom order, which you set yourself. To change it, drag images to a new place, or click **Save as custom order** while another sort is active. New uploads come first.
- **Editing pictures:** open an image and click **Edit picture** to crop it, resize it or save it as JPG, PNG or WebP. The result is a new image; the original is kept.
- **IDs** are 10 random letters and digits, so links never reveal folders and survive renames and moves.
- **File types:** JPEG, PNG, GIF, WebP and AVIF, 50 MB each at most. SVG is refused because it can contain scripts.
- **Color scheme:** green or purple, picked in the header and remembered per browser.
- **In the browser:** thumbnails, edited pictures and folder ZIPs are made by the visitor's browser, which keeps the Worker within its CPU limits.
- **Metadata:** originals are stored unchanged, so a photo's location data stays in the file you share.

## Tests

`npm run check` checks types. The API tests need a running dev server and two local accounts, both with the password `test-password-1`:

```sh
npm run user -- test-admin
npm run user -- test-member --role user
npm run dev
npm test                  # in a second terminal
```

Sign-in allows 10 attempts per minute, so wait a minute if repeated runs start failing with "Too many attempts".
