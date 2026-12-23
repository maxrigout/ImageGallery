import type { FolderInfo } from '../lib/types';
import { api, el, formDialog, toast } from './ui';

interface Spot {
  target: FolderInfo;
  side: 'before' | 'after' | 'inside';
}

/** Lets the sidebar folders be dragged between each other, or into one another. */
export function enableFolderDrag(state: { folders: FolderInfo[] }) {
  const list = document.querySelector<HTMLElement>('.folder-list')!;
  const line = el('div', { className: 'folder-line', hidden: true });
  list.appendChild(line);
  const nodeOf = (id: string) => list.querySelector<HTMLElement>(`[data-folder="${id}"]`)!;
  const find = (id: string | null | undefined) => state.folders.find((f) => f.id === id);

  let dragged: FolderInfo | undefined;
  let spot: Spot | null = null;

  const isWithin = (f: FolderInfo | undefined, id: string): boolean => !!f && (f.id === id || isWithin(find(f.parentId), id));

  function mark(next: Spot | null) {
    if (spot) nodeOf(spot.target.id).classList.remove('drop');
    spot = next;
    line.hidden = !spot || spot.side === 'inside';
    if (!spot) return;
    const node = nodeOf(spot.target.id);
    if (spot.side === 'inside') {
      node.classList.add('drop');
      return;
    }
    // "After" a folder means after everything inside it.
    const { target } = spot;
    const last = nodeOf(state.folders.findLast((f) => isWithin(f, target.id))!.id);
    line.style.left = `${node.offsetLeft}px`;
    line.style.top = `${spot.side === 'before' ? node.offsetTop - 6 : last.offsetTop + last.offsetHeight + 2}px`;
  }

  function spotAt(event: DragEvent): Spot | null {
    const over = event.target as HTMLElement;
    // Between two folders, keep the last answer.
    if (over === list || over === line) return spot;
    const node = over.closest<HTMLElement>('[data-folder]');
    const target = find(node?.dataset.folder);
    if (!node || !target || isWithin(target, dragged!.id)) return null;
    const { top, height } = node.getBoundingClientRect();
    const at = (event.clientY - top) / height;
    if (at < 0.3) return { target, side: 'before' };
    if (at > 0.7) return { target, side: 'after' };
    return target.id === dragged!.parentId ? null : { target, side: 'inside' };
  }

  async function move(moving: FolderInfo, { target, side }: Spot) {
    const parentId = side === 'inside' ? target.id : target.parentId;
    const save = () => api(`/api/folders/${moving.id}/move`, 'PUT', { target: target.id, side });

    if (parentId === moving.parentId) {
      await save();
      // Only the order changed, so the rest of the page can stay as it is.
      state.folders = await api<FolderInfo[]>('/api/folders');
      for (const f of state.folders) {
        const node = nodeOf(f.id);
        if (node) list.appendChild(node);
      }
      return;
    }
    const parent = find(parentId);
    const willBePublic = moving.visibility === 'public' && (parent?.isPublic ?? true);
    if (willBePublic === moving.isPublic) {
      await save();
      location.reload();
      return;
    }
    // Links to the images start or stop working, which should not happen by a slip of the mouse.
    formDialog({
      title: 'Move folder',
      submit: 'Move',
      body: [
        el('p', {
          textContent: `Move "${moving.name}" ${parent ? `into "${parent.path}"` : 'to the top level'}? ${
            willBePublic
              ? 'It will no longer be inside a private folder, so anyone with the link can open its public images.'
              : 'That folder is private, so links to the images in it will stop working for visitors.'
          }`,
        }),
      ],
      action: async () => {
        await save();
        location.reload();
      },
    });
  }

  const end = () => {
    dragged = undefined;
    mark(null);
  };
  // Saves run one after another, so quick drags cannot overtake each other.
  let saving = Promise.resolve();

  list.addEventListener('dragstart', (event) => {
    dragged = find((event.target as HTMLElement).closest<HTMLElement>('[data-folder]')?.dataset.folder);
  });
  list.addEventListener('dragend', end);
  addEventListener('dragover', (event) => {
    if (!dragged) return;
    event.preventDefault();
    mark(spotAt(event));
    event.dataTransfer!.dropEffect = spot ? 'move' : 'none';
  });
  addEventListener('drop', (event) => {
    if (!dragged) return;
    event.preventDefault();
    const moving = dragged;
    const to = spot;
    end();
    if (to) saving = saving.then(() => move(moving, to)).catch((error) => void toast((error as Error).message, 'error'));
  });
}
