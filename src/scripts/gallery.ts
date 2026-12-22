import { formatBytes } from '../lib/format';
import { defaultSort, type Sort } from '../lib/sort';
import type { FolderInfo, ImageInfo, ImagePage } from '../lib/types';
import { openEditor } from './editor';
import { api, el, field, formDialog, select, toast } from './ui';
import { ACCEPT, uploadAll } from './upload';
import { downloadFolder, downloadZipOf } from './zip';

interface State {
  signedIn: boolean;
  folders: FolderInfo[];
  folderId: string | null;
  sort: Sort;
  page: ImagePage;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const state: State = JSON.parse($('state').textContent!);
const folder = state.folders.find((f) => f.id === state.folderId);
const folderPath = (id: string | null) => state.folders.find((f) => f.id === id)?.path;

let { images, nextCursor, total } = state.page;
let query = '';
let { sort } = state;

// Selection mode: clicking a card picks it instead of opening it.
let selecting = false;
const selected = new Set<string>();
let lastPicked: string | null = null;

const VISIBILITY: [string, string][] = [
  ['private', 'Private: hidden from visitors'],
  ['public', 'Public: anyone'],
];
const folderOptions = (): [string, string][] => [
  ['', 'No folder'],
  ...state.folders.filter((f) => f.canManage).map((f): [string, string] => [f.id, f.path]),
];
const defaultFolder = () => (folder?.canManage ? folder.id : '');
const rawUrl = (image: ImageInfo) => `/raw/${image.id}.${image.ext}`;

// ---- Grid ----

function card(image: ImageInfo) {
  const link = el(
    'a',
    { className: 'card', href: `/i/${image.id}` },
    el('span', { className: 'check', textContent: '✓', ariaHidden: 'true' }),
    el('div', { className: 'thumb' }, el('img', { src: `/thumb/${image.id}`, alt: '', loading: 'lazy', decoding: 'async' })),
    el('div', { className: 'caption', textContent: image.name, title: image.name }),
    el('div', {
      className: 'subcaption',
      textContent: `${state.signedIn && !image.isPublic ? '🔒 ' : ''}${folderPath(image.folderId) ?? 'No folder'}`,
    }),
  );
  link.dataset.id = image.id;
  if (image.canManage) {
    // Drag the card itself, not the picture inside it.
    link.querySelector('img')!.draggable = false;
    link.ondragstart = (event) => startDrag(image, event);
    link.ondragend = endDrag;
  }
  link.onclick = (event) => {
    if (selecting) {
      event.preventDefault();
      pick(image, event.shiftKey);
      return;
    }
    // Let the browser handle "open in new tab" clicks.
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    openLightbox(images.indexOf(image));
  };
  link.onkeydown = (event) => {
    if (selecting && event.key === ' ') {
      event.preventDefault();
      pick(image, event.shiftKey);
    }
  };
  return link;
}

function pick(image: ImageInfo, range: boolean) {
  const from = range ? images.findIndex((other) => other.id === lastPicked) : -1;
  if (from >= 0) {
    const to = images.indexOf(image);
    for (const other of images.slice(Math.min(from, to), Math.max(from, to) + 1)) selected.add(other.id);
  } else if (!selected.delete(image.id)) {
    selected.add(image.id);
  }
  lastPicked = image.id;
  renderSelection();
}

function setSelecting(on: boolean) {
  selecting = on;
  selected.clear();
  lastPicked = null;
  renderSelection();
}

function renderSelection() {
  $('grid').classList.toggle('selecting', selecting);
  for (const node of document.querySelectorAll<HTMLElement>('.card')) {
    const on = selected.has(node.dataset.id!);
    node.classList.toggle('selected', on);
    if (selecting) {
      node.role = 'checkbox';
      node.ariaChecked = String(on);
    } else {
      node.removeAttribute('role');
      node.removeAttribute('aria-checked');
    }
  }
  const chosen = selectedImages();
  $('select-start').hidden = selecting || !images.length;
  $('select-tools').hidden = !selecting;
  $('select-count').textContent = `${chosen.length} selected`;
  $<HTMLButtonElement>('select-download').disabled = !chosen.length;
  for (const id of ['select-edit', 'select-delete']) {
    const button = $<HTMLButtonElement>(id);
    if (button) button.disabled = !chosen.length || !chosen.every((image) => image.canManage);
  }
}

const selectedImages = () => images.filter((image) => selected.has(image.id));

function render() {
  $('grid').replaceChildren(...images.map(card));
  $('count').textContent = String(total);
  $('load-more').hidden = !nextCursor;
  $('pager-status').textContent = total ? `Showing ${images.length} of ${total}` : '';
  $('sort-tools').hidden = !total;
  if ($('save-order')) $('save-order').hidden = sort === 'custom';
  $('empty').hidden = total > 0;
  $('empty').textContent = query
    ? 'No images match your filter.'
    : state.signedIn
      ? 'No images yet. Click Upload or drop files anywhere on this page.'
      : 'No public images yet.';
  // Forget images that are no longer listed, so an action never touches something out of sight.
  const listed = new Set(images.map((image) => image.id));
  for (const id of selected) if (!listed.has(id)) selected.delete(id);
  renderSelection();
}

let request = 0;
async function load(cursor: string | null) {
  const current = ++request;
  const params = new URLSearchParams({ q: query, sort });
  if (state.folderId) params.set('folder', state.folderId);
  if (cursor) params.set('cursor', cursor);
  try {
    const page = await api<ImagePage>(`/api/images?${params}`);
    if (current !== request) return; // A newer search has started.
    images = cursor ? [...images, ...page.images] : page.images;
    ({ nextCursor, total } = page);
    render();
  } catch (error) {
    toast((error as Error).message, 'error');
  }
}

$('load-more').onclick = () => load(nextCursor);

let typing: ReturnType<typeof setTimeout>;
$<HTMLInputElement>('filter').oninput = (event) => {
  clearTimeout(typing);
  typing = setTimeout(() => {
    query = (event.target as HTMLInputElement).value.trim();
    load(null);
  }, 250);
};

// The Workers types clash with HTMLSelectElement, so $<HTMLSelectElement> does not compile.
const sortSelect = $('sort') as unknown as HTMLSelectElement;

/** Changes how this viewer sees the images. The choice is kept in the address, so a reload keeps it. */
function setSort(value: Sort) {
  sort = value;
  sortSelect.value = value;
  const url = new URL(location.href);
  if (value === defaultSort(!!folder)) url.searchParams.delete('sort');
  else url.searchParams.set('sort', value);
  history.replaceState(null, '', url);
  return load(null);
}

sortSelect.onchange = () => setSort(sortSelect.value as Sort);

$('save-order')?.addEventListener('click', () => {
  formDialog({
    title: 'Save as custom order',
    submit: 'Save order',
    body: [
      el('p', {
        textContent: `Everyone who opens "${folder!.name}" will see its images in this order. It replaces the current custom order, also for images in subfolders.`,
      }),
    ],
    action: async () => {
      await api(`/api/folders/${folder!.id}/order`, 'PUT', { sort });
      await setSort('custom');
      toast('Custom order saved. Drag images to fine-tune it.', 'success');
    },
  });
});

$('toggle-sidebar').onclick = () => {
  const collapsed = $('layout').classList.toggle('collapsed');
  $('toggle-sidebar').setAttribute('aria-expanded', String(!collapsed));
};

/** Refreshes the sidebar numbers after a change that did not reload the page. */
async function refreshCounts() {
  const folders = await api<FolderInfo[]>('/api/folders');
  for (const f of folders) {
    const node = document.querySelector(`[data-count="${f.id}"]`);
    if (node) node.textContent = String(f.count);
  }
}

// ---- Lightbox ----

const lightbox = $<HTMLDialogElement>('lightbox');
let index = 0;

function showImage() {
  const image = images[index];
  const picture = $<HTMLImageElement>('lightbox-img');
  // Clear first, so the previous picture is not shown under the new title.
  picture.removeAttribute('src');
  picture.src = rawUrl(image);
  picture.alt = image.name;
  $('lightbox-title').textContent = image.name;
  $('lightbox-meta').textContent = [
    folderPath(image.folderId),
    image.width && image.height && `${image.width} × ${image.height}`,
    formatBytes(image.size),
    state.signedIn && (image.isPublic ? 'Public' : image.visibility === 'public' ? 'Private (its folder is private)' : 'Private'),
  ].filter(Boolean).join(' · ');
  $<HTMLAnchorElement>('open-raw').href = rawUrl(image);
  $<HTMLAnchorElement>('download-image').href = `${rawUrl(image)}?download`;
  $('edit-picture').hidden = $('edit-image').hidden = $('delete-image').hidden = !image.canManage;
  $<HTMLButtonElement>('prev-image').disabled = index === 0;
  $<HTMLButtonElement>('next-image').disabled = index === images.length - 1;
}

function openLightbox(at: number) {
  index = at;
  showImage();
  lightbox.showModal();
}

function step(by: number) {
  if (!images[index + by]) return;
  index += by;
  showImage();
}

$('prev-image').onclick = () => step(-1);
$('next-image').onclick = () => step(1);
$('close-lightbox').onclick = () => lightbox.close();
lightbox.onclick = (event) => {
  if (event.target === lightbox) lightbox.close();
};
lightbox.onkeydown = (event) => {
  if (event.key === 'ArrowLeft') step(-1);
  if (event.key === 'ArrowRight') step(1);
};

$('copy-link').onclick = async () => {
  const image = images[index];
  try {
    await navigator.clipboard.writeText(`${location.origin}${rawUrl(image)}`);
    lightbox.close();
    toast(image.isPublic ? 'Link copied' : 'Link copied. The image is private, so visitors cannot open it.', 'success');
  } catch {
    toast('Could not copy the link', 'error');
  }
};

$('edit-picture').onclick = async () => {
  const image = images[index];
  const button = $<HTMLButtonElement>('edit-picture');
  button.disabled = true;
  try {
    await openEditor(image, rawUrl(image), async (file) => {
      // The copy goes next to the original, and is just as private.
      const target = state.folders.find((f) => f.id === image.folderId && f.canManage);
      if (!(await uploadAll([file], target?.id ?? '', image.visibility))) throw new Error('The new image could not be saved');
      $('all-count').textContent = String(Number($('all-count').textContent) + 1);
      toast(`Saved "${file.name}" (${formatBytes(file.size)})`, 'success');
      await load(null);
      refreshCounts().catch(console.error);
    });
    lightbox.close();
  } catch (error) {
    toast((error as Error).message, 'error');
  } finally {
    button.disabled = false;
  }
};

$('edit-image').onclick = () => {
  const image = images[index];
  lightbox.close();
  formDialog({
    title: 'Edit image',
    submit: 'Save',
    body: [
      field('Name', el('input', { name: 'name', value: image.name, required: true, maxLength: 200 })),
      field('Folder', select('folderId', folderOptions(), image.folderId ?? '')),
      field('Visibility', select('visibility', VISIBILITY, image.visibility)),
    ],
    action: async (data) => {
      const updated = await api<ImageInfo>(`/api/images/${image.id}`, 'PATCH', Object.fromEntries(data));
      if (updated.folderId !== image.folderId) {
        location.reload();
        return;
      }
      images[images.indexOf(image)] = updated;
      render();
      toast('Saved', 'success');
    },
  });
};

$('delete-image').onclick = () => {
  const image = images[index];
  lightbox.close();
  formDialog({
    title: 'Delete image',
    submit: 'Delete',
    danger: true,
    body: [el('p', { textContent: `Delete "${image.name}"? This cannot be undone.` })],
    action: async () => {
      await api(`/api/images/${image.id}`, 'DELETE');
      images = images.filter((other) => other !== image);
      total--;
      $('all-count').textContent = String(Number($('all-count').textContent) - 1);
      render();
      toast('Image deleted', 'success');
      refreshCounts().catch(console.error);
    },
  });
};

// ---- Several images at once ----

$('select-start').onclick = () => setSelecting(true);
$('select-done').onclick = () => setSelecting(false);
$('select-all').onclick = () => {
  for (const image of images) selected.add(image.id);
  renderSelection();
};
addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && selecting && !document.querySelector('dialog[open]')) setSelecting(false);
});

const countOf = (n: number) => `${n} image${n === 1 ? '' : 's'}`;

$('select-download').onclick = async () => {
  const button = $<HTMLButtonElement>('select-download');
  const files = selectedImages().map((image) => ({ ...image, url: rawUrl(image), dir: [] }));
  button.disabled = true;
  await downloadZipOf(folder?.name ?? 'images', files);
  renderSelection();
};

$('select-edit')?.addEventListener('click', () => {
  const chosen = selectedImages();
  const keep: [string, string] = ['keep', 'Leave as is'];
  formDialog({
    title: `Edit ${countOf(chosen.length)}`,
    submit: 'Save',
    body: [
      field('Folder', select('folderId', [keep, ...folderOptions()], 'keep')),
      field('Visibility', select('visibility', [keep, ...VISIBILITY], 'keep')),
    ],
    action: async (data) => {
      const changes = Object.fromEntries([...data].filter(([, value]) => value !== 'keep'));
      if (!Object.keys(changes).length) throw new Error('Choose a folder or visibility to change');
      await api('/api/images', 'PATCH', { ids: chosen.map((image) => image.id), ...changes });
      location.reload();
    },
  });
});

$('select-delete')?.addEventListener('click', () => {
  const chosen = selectedImages();
  formDialog({
    title: `Delete ${countOf(chosen.length)}`,
    submit: 'Delete',
    danger: true,
    body: [el('p', { textContent: `Delete ${countOf(chosen.length)}? This cannot be undone.` })],
    action: async () => {
      await api('/api/images', 'DELETE', { ids: chosen.map((image) => image.id) });
      location.reload();
    },
  });
});

// ---- Dragging images: onto a folder in the sidebar, or next to another image ----

let dragged: ImageInfo[] = [];

/** Drags one image, or the whole selection when the image is part of it. */
function startDrag(image: ImageInfo, event: DragEvent) {
  dragged = selected.has(image.id) ? selectedImages().filter((other) => other.canManage) : [image];
  const label = el('div', { className: 'drag-label', textContent: dragged.length === 1 ? image.name : countOf(dragged.length) });
  document.body.appendChild(label);
  event.dataTransfer!.setDragImage(label, -12, -12);
  // The browser takes its picture of the label right after this event.
  setTimeout(() => label.remove());
}

function endDrag() {
  dragged = [];
  markDrop(null);
  markPlace(null);
}

function markDrop(target: HTMLElement | null) {
  for (const node of document.querySelectorAll('.folder.drop')) if (node !== target) node.classList.remove('drop');
  target?.classList.add('drop');
}

/** The folder under the pointer, if the dragged images can be moved there. */
function dropTarget(event: DragEvent) {
  const node = (event.target as HTMLElement).closest<HTMLElement>('[data-folder]');
  const target = state.folders.find((f) => f.id === node?.dataset.folder);
  return node && target?.canManage && dragged.some((image) => image.folderId !== target.id) ? { node, target } : null;
}

interface Place {
  node: HTMLElement;
  target: string;
  side: 'before' | 'after';
}
let place: Place | null = null;

function markPlace(next: Place | null) {
  place?.node.classList.remove('insert-before', 'insert-after');
  place = next;
  // Only a custom order can be changed by hand; in other cases a drop explains that.
  if (place && folder?.canManage && sort === 'custom') place.node.classList.add(`insert-${place.side}`);
}

/** The gap between images nearest to the pointer. */
function placeAt(event: DragEvent): Place | null {
  const over = event.target as HTMLElement;
  // Between two cards, keep the last answer.
  if (over.id === 'grid') return place;
  const node = over.closest<HTMLElement>('.card');
  if (!node || dragged.some((image) => image.id === node.dataset.id)) return null;
  const { left, width } = node.getBoundingClientRect();
  return { node, target: node.dataset.id!, side: event.clientX < left + width / 2 ? 'before' : 'after' };
}

// Saves run one after another, so quick drags cannot overtake each other.
let saving = Promise.resolve();

function arrange(moving: ImageInfo[], { target, side }: Place) {
  if (!folder) {
    toast('Open a folder to arrange its images. To move an image, drop it on a folder in the sidebar.');
    return;
  }
  if (!folder.canManage) return;
  if (sort !== 'custom') {
    toast('To arrange images by hand, set Sort to "Custom order", or save this order as the custom order first.');
    return;
  }
  const ids = moving.map((image) => image.id);
  const rest = images.filter((image) => !ids.includes(image.id));
  const at = rest.findIndex((image) => image.id === target) + (side === 'after' ? 1 : 0);
  images = [...rest.slice(0, at), ...images.filter((image) => ids.includes(image.id)), ...rest.slice(at)];
  render();
  const last = images.at(-1)!.id;
  saving = saving.then(async () => {
    try {
      const { cursor } = await api<{ cursor: string | null }>(`/api/folders/${folder.id}/order`, 'PUT', { ids, target, side, last });
      if (nextCursor && sort === 'custom') nextCursor = cursor;
    } catch (error) {
      toast((error as Error).message, 'error');
      await load(null);
    }
  });
}

/** True when the page being viewed also lists what is in this folder. */
function isListedHere(id: string | null): boolean {
  if (!folder || id === folder.id) return true;
  const parent = state.folders.find((f) => f.id === id)?.parentId;
  return !!parent && isListedHere(parent);
}

async function moveTo(target: FolderInfo, moving: ImageInfo[]) {
  const ids = new Set(moving.map((image) => image.id));
  try {
    await api('/api/images', 'PATCH', { ids: [...ids], folderId: target.id });
  } catch (error) {
    toast((error as Error).message, 'error');
    return;
  }
  // Update in place, so the scroll position and loaded pages are kept.
  images = images.map((image) =>
    ids.has(image.id) ? { ...image, folderId: target.id, isPublic: target.isPublic && image.visibility === 'public' } : image,
  );
  if (!isListedHere(target.id)) {
    const before = images.length;
    images = images.filter((image) => !ids.has(image.id));
    total -= before - images.length;
  }
  for (const id of ids) selected.delete(id);
  render();
  if (!images.length && nextCursor) load(null);
  const hidden = !target.isPublic && moving.some((image) => image.isPublic);
  toast(`Moved ${countOf(ids.size)} to ${target.path}${hidden ? '. That folder is private, so visitors cannot see what is in it.' : ''}`, 'success');
  refreshCounts().catch(console.error);
}

// ---- Folders ----

$('download-folder')?.addEventListener('click', async (event) => {
  const button = event.currentTarget as HTMLButtonElement;
  button.disabled = true;
  await downloadFolder(folder!.id);
  button.disabled = false;
});

$('new-folder')?.addEventListener('click', () => {
  formDialog({
    title: 'New folder',
    submit: 'Create',
    body: [
      field('Name', el('input', { name: 'name', required: true, maxLength: 200 })),
      field('Inside', select('parentId', folderOptions(), defaultFolder())),
      field('Visibility', select('visibility', VISIBILITY, 'public')),
    ],
    action: async (data) => {
      const { id } = await api<{ id: string }>('/api/folders', 'POST', Object.fromEntries(data));
      location.href = `/f/${id}`;
    },
  });
});

$('edit-folder')?.addEventListener('click', () => {
  formDialog({
    title: 'Edit folder',
    submit: 'Save',
    body: [
      field('Name', el('input', { name: 'name', value: folder!.name, required: true, maxLength: 200 })),
      field('Visibility', select('visibility', VISIBILITY, folder!.visibility)),
      el('p', { className: 'muted', textContent: 'A private folder hides everything inside it, including public images.' }),
    ],
    action: async (data) => {
      await api(`/api/folders/${folder!.id}`, 'PATCH', Object.fromEntries(data));
      location.reload();
    },
  });
});

$('delete-folder')?.addEventListener('click', () => {
  formDialog({
    title: 'Delete folder',
    submit: 'Delete everything',
    danger: true,
    body: [
      el('p', {
        textContent: `Delete "${folder!.name}" with its subfolders and ${folder!.count} image${folder!.count === 1 ? '' : 's'}? This cannot be undone.`,
      }),
    ],
    action: async () => {
      await api(`/api/folders/${folder!.id}`, 'DELETE');
      location.href = folder!.parentId ? `/f/${folder!.parentId}` : '/';
    },
  });
});

// ---- Upload ----

function openUpload(files?: FileList) {
  const input = el('input', { type: 'file', name: 'files', accept: ACCEPT.join(','), multiple: true, required: true });
  if (files) input.files = files;
  formDialog({
    title: 'Upload images',
    submit: 'Upload',
    body: [
      field('Images (50 MB each at most)', input),
      field('Folder', select('folder', folderOptions(), defaultFolder())),
      field('Visibility', select('visibility', VISIBILITY, 'public')),
    ],
    action: async (data) => {
      const chosen = [...input.files!];
      const uploaded = await uploadAll(chosen, String(data.get('folder')), String(data.get('visibility')));
      // Keep the page as it is when something failed, so the error messages stay readable.
      if (uploaded === chosen.length) location.reload();
      else if (uploaded) {
        await load(null);
        await refreshCounts();
      }
    },
  });
}

if (state.signedIn) {
  $('upload').onclick = () => openUpload();
  addEventListener('dragover', (event) => {
    event.preventDefault();
    if (!dragged.length) return;
    const over = dropTarget(event);
    markDrop(over?.node ?? null);
    markPlace(over ? null : placeAt(event));
    event.dataTransfer!.dropEffect = over || place ? 'move' : 'none';
  });
  addEventListener('drop', (event) => {
    event.preventDefault();
    if (dragged.length) {
      const over = dropTarget(event);
      const moving = dragged;
      const next = place;
      endDrag();
      if (over) moveTo(over.target, moving);
      else if (next) arrange(moving, next);
      return;
    }
    const files = event.dataTransfer?.files;
    if (files?.length && !document.querySelector('dialog[open]')) openUpload(files);
  });
}

render();
