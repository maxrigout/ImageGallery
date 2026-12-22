// Ways to sort images, shared by the server and the browser code.
export const SORTS = {
  custom: 'Custom order',
  newest: 'Newest first',
  oldest: 'Oldest first',
  name: 'Name (A to Z)',
  'name-desc': 'Name (Z to A)',
  largest: 'Largest file first',
  smallest: 'Smallest file first',
} as const;
export type Sort = keyof typeof SORTS;

export const isSort = (value: unknown): value is Sort => typeof value === 'string' && Object.hasOwn(SORTS, value);

/** Folders open in their custom order. It has no meaning across folders, so elsewhere the newest come first. */
export const defaultSort = (inFolder: boolean): Sort => (inFolder ? 'custom' : 'newest');

export const parseSort = (value: unknown, inFolder: boolean): Sort =>
  isSort(value) && (inFolder || value !== 'custom') ? value : defaultSort(inFolder);
