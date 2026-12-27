const PART_RE = /^[a-z0-9][a-z0-9_-]*$/i;

export function normalizeMeshPart(value) {
  const raw = String(value ?? '').trim().replace(/^@+/, '').toLowerCase();
  return raw || null;
}

export function parseMeshAddress(value) {
  const raw = normalizeMeshPart(value);
  if (!raw) return null;

  const parts = raw.split('.');
  if (parts.length === 1) {
    const [name] = parts;
    if (!PART_RE.test(name)) return null;
    return { qualified: false, name, node: null, fqid: null, raw };
  }

  if (parts.length === 2) {
    const [name, node] = parts;
    if (!PART_RE.test(name) || !PART_RE.test(node)) return null;
    return { qualified: true, name, node, fqid: `${name}.${node}`, raw };
  }

  return null;
}

export function sameMeshNode(a, b) {
  const aa = normalizeMeshPart(a);
  const bb = normalizeMeshPart(b);
  return !!aa && !!bb && aa === bb;
}

