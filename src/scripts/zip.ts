import { downloadZip } from 'client-zip';
import { api, toast } from './ui';

interface ZipFile {
  url: string;
  dir: string[];
  name: string;
  ext: string;
  createdAt: number;
}

// Characters and names Windows cannot store.
const safe = (name: string) => name.replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/, '') || '_';

export async function downloadFolder(folderId: string) {
  try {
    const folder = await api<{ name: string; files: ZipFile[] }>(`/api/folders/${folderId}/files`);
    if (folder.files.length) await downloadZipOf(folder.name, folder.files);
    else toast('This folder is empty');
  } catch (error) {
    toast((error as Error).message, 'error');
  }
}

/** Builds the ZIP in the browser, so large downloads never hit the Worker's CPU limit. */
export async function downloadZipOf(name: string, files: ZipFile[]) {
  const status = toast('Preparing download...', 'info', true);
  try {
    const used = new Set<string>();
    async function* entries() {
      let done = 0;
      for (const file of files) {
        const known = file.ext === 'jpg' ? /\.jpe?g$/i : new RegExp(`\\.${file.ext}$`, 'i');
        const stem = file.name.replace(known, '');
        const ext = file.name.slice(stem.length) || `.${file.ext}`;
        const dir = file.dir.map((part) => `${safe(part)}/`).join('');
        let path = `${dir}${safe(stem)}${ext}`;
        for (let n = 2; used.has(path.toLowerCase()); n++) path = `${dir}${safe(stem)} (${n})${ext}`;
        used.add(path.toLowerCase());

        const input = await fetch(file.url);
        if (!input.ok) throw new Error(`Could not download ${file.name}`);
        status.update(`Downloading ${++done} of ${files.length}...`);
        yield { name: path, input, lastModified: new Date(file.createdAt) };
      }
    }

    const url = URL.createObjectURL(await downloadZip(entries()).blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = `${safe(name)}.zip`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (error) {
    toast((error as Error).message, 'error');
  } finally {
    status.close();
  }
}
