export function pieceFolder(paths) {
  if (!Array.isArray(paths) || paths.length !== 1 || typeof paths[0] !== 'string') return;
  if (paths[0] === '**') return '.';
  if (!paths[0].endsWith('/**')) return;
  const folder = paths[0].slice(0, -3);
  if (folder.split('/').some(part => !part || part === '.' || part === '..' || /[\\:*?{}\[\]()!]/.test(part))) return;
  return folder;
}

export function pieceFolders(table) {
  const folders = new Map();
  for (const [name, row] of Object.entries(table.pieces)) {
    const folder = pieceFolder(row.paths);
    if (folder === undefined) throw new Error(`${name}: paths must name exactly one whole folder subtree (folder/** or ** for the root)`);
    folders.set(name, folder);
  }
  return folders;
}

export function ownersOf(file, folders) {
  if (file === '..' || file.startsWith('../') || file.startsWith('/')) return [];
  const matches = [...folders].filter(([, folder]) => folder === '.' || file.startsWith(folder + '/'));
  const nearest = Math.max(...matches.map(([, folder]) => folder === '.' ? 0 : folder.split('/').length));
  return matches.filter(([, folder]) => (folder === '.' ? 0 : folder.split('/').length) === nearest).map(([name]) => name);
}
