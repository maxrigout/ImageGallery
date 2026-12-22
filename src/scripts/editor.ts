import type { ImageInfo } from '../lib/types';
import { el, field, formDialog, select } from './ui';

// The types a browser can write. GIF and AVIF are not among them.
const TYPES: Record<string, { mime: string; label: string }> = {
  jpg: { mime: 'image/jpeg', label: 'JPG: small files, no transparency' },
  png: { mime: 'image/png', label: 'PNG: exact, keeps transparency' },
  webp: { mime: 'image/webp', label: 'WebP: smallest files, keeps transparency' },
};
const QUALITY = 0.9;
const MAX_SIDE = 10_000;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** A picture with a crop box on top. The box is measured in pixels of the original image. */
function cropper(picture: HTMLImageElement, onChange: (crop: Rect) => void) {
  const { naturalWidth: width, naturalHeight: height } = picture;
  let crop: Rect = { x: 0, y: 0, w: width, h: height };
  const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((side) => {
    const handle = el('span', { className: `handle ${side}` });
    handle.dataset.side = side;
    return handle;
  });
  const box = el('div', { className: 'crop-box', tabIndex: 0, role: 'group' }, ...handles);
  box.ariaLabel = 'Crop area. Arrow keys move it, Shift and arrow keys resize it.';
  const stage = el('div', { className: 'crop-stage' }, picture, box);

  function set(next: Rect) {
    const x = clamp(Math.round(next.x), 0, width - 1);
    const y = clamp(Math.round(next.y), 0, height - 1);
    crop = { x, y, w: clamp(Math.round(next.w), 1, width - x), h: clamp(Math.round(next.h), 1, height - y) };
    box.style.left = `${(crop.x / width) * 100}%`;
    box.style.top = `${(crop.y / height) * 100}%`;
    box.style.width = `${(crop.w / width) * 100}%`;
    box.style.height = `${(crop.h / height) * 100}%`;
    onChange(crop);
  }
  const move = (from: Rect, dx: number, dy: number) =>
    set({ ...from, x: clamp(from.x + dx, 0, width - from.w), y: clamp(from.y + dy, 0, height - from.h) });

  stage.onpointerdown = (event) => {
    if (event.button) return;
    event.preventDefault();
    box.focus({ preventScroll: true });
    stage.setPointerCapture(event.pointerId);
    const point = (e: PointerEvent) => {
      const area = stage.getBoundingClientRect();
      return {
        x: clamp((e.clientX - area.left) / area.width, 0, 1) * width,
        y: clamp((e.clientY - area.top) / area.height, 0, 1) * height,
      };
    };
    const start = point(event);
    const from = crop;
    const target = event.target as HTMLElement;
    const side = target.dataset.side;

    stage.onpointermove = (e) => {
      const now = point(e);
      if (target === box) {
        move(from, now.x - start.x, now.y - start.y);
        return;
      }
      // Pulling a handle moves its edges; pressing outside the box draws a new one.
      let [left, right, top, bottom] = [from.x, from.x + from.w, from.y, from.y + from.h];
      if (!side) [left, right, top, bottom] = [start.x, now.x, start.y, now.y];
      else {
        if (side.includes('w')) left = now.x;
        if (side.includes('e')) right = now.x;
        if (side.includes('n')) top = now.y;
        if (side.includes('s')) bottom = now.y;
      }
      set({ x: Math.min(left, right), y: Math.min(top, bottom), w: Math.abs(right - left), h: Math.abs(bottom - top) });
    };
    stage.onpointerup = stage.onpointercancel = () => (stage.onpointermove = null);
  };

  box.onkeydown = (event) => {
    const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!by) return;
    event.preventDefault();
    const amount = Math.max(1, Math.round(Math.max(width, height) / 100));
    const [dx, dy] = [by[0] * amount, by[1] * amount];
    if (event.shiftKey) set({ ...crop, w: crop.w + dx, h: crop.h + dy });
    else move(crop, dx, dy);
  };

  set(crop);
  return { stage, get: () => crop, reset: () => set({ x: 0, y: 0, w: width, h: height }) };
}

async function draw(picture: HTMLImageElement, crop: Rect, width: number, height: number, ext: string): Promise<Blob> {
  const { mime } = TYPES[ext];
  const canvas = el('canvas', { width, height });
  const context = canvas.getContext('2d')!;
  if (ext === 'jpg') {
    // JPG has no transparency; without this, see-through parts turn black.
    context.fillStyle = '#fff';
    context.fillRect(0, 0, width, height);
  }
  context.imageSmoothingQuality = 'high';
  context.drawImage(picture, crop.x, crop.y, crop.w, crop.h, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, QUALITY));
  if (!blob) throw new Error('The image is too large for this browser to edit');
  // Browsers fall back to PNG for types they cannot write.
  if (blob.type !== mime) throw new Error(`This browser cannot save ${ext.toUpperCase()} files. Choose another type.`);
  return blob;
}

/** Opens the crop, resize and convert dialog. `save` receives the new file; the original is not touched. */
export async function openEditor(image: ImageInfo, url: string, save: (file: File) => Promise<unknown>) {
  const picture = el('img', { src: url, alt: '', draggable: false });
  await picture.decode().catch(() => {
    throw new Error('Could not open the image');
  });

  const number = (name: string) => el('input', { type: 'number', name, min: '1', max: String(MAX_SIDE), step: '1', required: true });
  const width = number('width');
  const height = number('height');
  const lock = el('input', { type: 'checkbox', checked: true });
  const info = el('span', { className: 'muted' });
  // Until a size is typed, the result is as large as the crop.
  let resized = false;
  let crop: Rect;

  const matchHeight = () => (height.value = width.value && String(Math.max(1, Math.round((Number(width.value) * crop.h) / crop.w))));
  const matchWidth = () => (width.value = height.value && String(Math.max(1, Math.round((Number(height.value) * crop.w) / crop.h))));
  const { stage, get, reset } = cropper(picture, (next) => {
    crop = next;
    info.textContent = `Crop: ${crop.w} × ${crop.h} of ${picture.naturalWidth} × ${picture.naturalHeight}`;
    if (!resized) {
      width.value = String(crop.w);
      height.value = String(crop.h);
    } else if (lock.checked) matchHeight();
  });
  width.oninput = () => {
    resized = true;
    if (lock.checked) matchHeight();
  };
  height.oninput = () => {
    resized = true;
    if (lock.checked) matchWidth();
  };
  lock.onchange = () => {
    if (lock.checked) matchHeight();
  };

  const baseName = image.name.replace(/\.(jpe?g|png|gif|webp|avif)$/i, '');
  formDialog({
    title: 'Edit picture',
    submit: 'Save as new image',
    wide: true,
    body: [
      stage,
      el(
        'div',
        { className: 'crop-info' },
        info,
        el('button', {
          type: 'button',
          textContent: 'Reset',
          onclick: () => {
            resized = false;
            lock.checked = true;
            reset();
          },
        }),
      ),
      el('div', { className: 'field-row' }, field('Width (pixels)', width), field('Height (pixels)', height)),
      el('label', { className: 'check-label' }, lock, 'Keep proportions'),
      el(
        'div',
        { className: 'field-row' },
        field('Name', el('input', { name: 'name', value: `${baseName.slice(0, 180)} (edited)`, required: true, maxLength: 190 })),
        field('File type', select('type', Object.entries(TYPES).map(([ext, { label }]): [string, string] => [ext, label]), image.ext in TYPES ? image.ext : 'png')),
      ),
      el('p', {
        className: 'muted',
        textContent: `The original image is kept.${['gif', 'webp', 'avif'].includes(image.ext) ? ' If it is animated, the new image shows only one frame.' : ''}`,
      }),
    ],
    action: async (data) => {
      const ext = String(data.get('type'));
      const blob = await draw(picture, get(), Number(data.get('width')), Number(data.get('height')), ext);
      await save(new File([blob], `${String(data.get('name')).trim()}.${ext}`, { type: blob.type }));
    },
  });
}
