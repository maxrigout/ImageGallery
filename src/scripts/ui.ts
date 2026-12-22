// The Workers types also declare a global `Element` with another append(), so say which one is meant.
const append = (parent: Node, ...children: (Node | string)[]) => (parent as unknown as ParentNode).append(...children);

/** Calls the API and throws an Error with the server's message on failure. */
export async function api<T = unknown>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const raw = body instanceof Blob;
  const response = await fetch(url, {
    method,
    headers: body === undefined || raw ? undefined : { 'content-type': 'application/json' },
    body: raw ? body : body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => {
    throw new Error('Could not reach the server');
  });
  const data = (await response.json().catch(() => null)) as any;
  if (!response.ok) throw new Error(data?.error ?? `Request failed (${response.status})`);
  return data as T;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  append(node, ...children);
  return node;
}

/** Shows a message. With `sticky`, it stays until the returned handle closes it. */
export function toast(message: string, kind: 'info' | 'success' | 'error' = 'info', sticky = false) {
  const text = el('span', { textContent: message });
  const node = el('div', { className: `toast ${kind}` }, text);
  const close = () => node.remove();
  if (!sticky) {
    append(node, el('button', { type: 'button', textContent: '×', ariaLabel: 'Dismiss', onclick: close }));
    setTimeout(close, kind === 'error' ? 8000 : 3500);
  }
  const host = document.querySelector<HTMLElement>('#toasts')!;
  append(host, node);
  // Reopening puts the messages above any dialog that is open now.
  host.hidePopover();
  host.showPopover();
  return { update: (value: string) => (text.textContent = value), close };
}

/** Runs `action` on submit, blocking double clicks and showing errors inside the form. */
export function onSubmit(form: HTMLFormElement, action: (data: FormData) => Promise<unknown>) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector<HTMLButtonElement>('[type=submit]')!;
    const error = form.querySelector('.error')!;
    error.textContent = '';
    button.disabled = true;
    try {
      await action(new FormData(form));
    } catch (reason) {
      error.textContent = (reason as Error).message;
    } finally {
      button.disabled = false;
    }
  });
}

/** Opens a form in a dialog. It closes once `action` succeeds. */
export function formDialog(options: {
  title: string;
  submit: string;
  danger?: boolean;
  wide?: boolean;
  body: (Node | string)[];
  action: (data: FormData) => Promise<unknown>;
}) {
  const cancel = el('button', { type: 'button', textContent: 'Cancel' });
  const form = el(
    'form',
    { className: 'dialog-form' },
    ...options.body,
    el('p', { className: 'error', role: 'alert' }),
    el(
      'div',
      { className: 'dialog-actions' },
      cancel,
      el('button', { type: 'submit', className: options.danger ? 'danger' : 'primary', textContent: options.submit }),
    ),
  );
  const dialog = el('dialog', { className: options.wide ? 'medium' : 'small', ariaLabel: options.title }, el('div', { className: 'modal-head' }, el('strong', { textContent: options.title })), form);
  cancel.onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  onSubmit(form, async (data) => {
    await options.action(data);
    dialog.close();
  });
  append(document.body, dialog);
  dialog.showModal();
}

export function field(label: string, input: Node): HTMLLabelElement {
  return el('label', {}, label, input);
}

export function select(name: string, options: [value: string, label: string][], value: string): HTMLSelectElement {
  const node = el('select', { name }, ...options.map(([v, text]) => el('option', { value: v, textContent: text })));
  node.value = value;
  return node;
}
