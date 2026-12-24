export function isTaskBaseRef(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024
    && !value.startsWith('-') && !value.endsWith('.') && value !== '@'
    && !value.includes('..') && !value.includes('@{') && !/[\s\p{Cc}~^:?*\[\\]/u.test(value)
    && value.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

export function taskBaseRevision(ref: string): string[] {
  if (!isTaskBaseRef(ref)) throw new Error('Invalid baseRef');
  return ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`];
}
