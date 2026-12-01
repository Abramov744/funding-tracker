// Server-side funding-tab favorites shared across sessions. A favorite forces
// that coin into each exchange's history-fetch candidate set.
const fs = require('fs');
const path = require('path');
const { dataDir } = require('./dataDir');

const FAVORITES_PATH = path.join(dataDir(), 'favorites.json');

function loadFromDisk() {
  try {
    const parsed = JSON.parse(fs.readFileSync(FAVORITES_PATH, 'utf8'));
    // Older versions stored either a flat array or separate funding/spread
    // lists. Keep funding favorites and intentionally discard spread favorites.
    if (Array.isArray(parsed)) return { favorites: new Set(parsed), needsMigration: true };
    const funding = new Set(Array.isArray(parsed && parsed.funding) ? parsed.funding : []);
    return {
      favorites: funding,
      needsMigration: Boolean(parsed && Object.prototype.hasOwnProperty.call(parsed, 'spread')),
    };
  } catch {
    return { favorites: new Set(), needsMigration: false };
  }
}

const loaded = loadFromDisk();
const favorites = loaded.favorites;

function persist() {
  try {
    fs.mkdirSync(path.dirname(FAVORITES_PATH), { recursive: true });
    // Writing only the active list also removes any obsolete spread favorites
    // from the persistent volume the first time this version starts.
    fs.writeFileSync(FAVORITES_PATH, JSON.stringify({ funding: [...favorites] }));
  } catch (err) {
    console.error('Failed to persist favorites:', err.message || err);
  }
}

if (loaded.needsMigration) persist();

function list() {
  return [...favorites];
}

function add(tab, baseAsset) {
  if (tab !== 'funding') return;
  favorites.add(String(baseAsset).toUpperCase());
  persist();
}

function remove(tab, baseAsset) {
  if (tab !== 'funding') return;
  favorites.delete(String(baseAsset).toUpperCase());
  persist();
}

function has(tab, baseAsset) {
  return tab === 'funding' && favorites.has(String(baseAsset).toUpperCase());
}

function hasAny(baseAsset) {
  return favorites.has(String(baseAsset).toUpperCase());
}

module.exports = { list, add, remove, has, hasAny };
