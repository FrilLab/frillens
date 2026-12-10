export const GRID_GAP = 8;
export const GRID_OVERSCAN = 600;
export const GRID_EAGER_ITEMS = 48;

export interface CardMeasurement {
  width: number;
  height: number;
}

interface GridRow {
  start: number;
  end: number;
  top: number;
  height: number;
}

/** Geometry uses measured card heights at the current width, otherwise estimates. */
export function layoutAssetGrid(
  keys: readonly string[],
  width: number,
  columns: number,
  measured: ReadonlyMap<string, CardMeasurement>,
) {
  const cardWidth = Math.max(
    1,
    (width - GRID_GAP * (columns - 1)) / columns,
  );
  const estimate = Math.ceil((cardWidth * 2) / 3 + 72);
  const rows: GridRow[] = [];
  let top = 0;
  for (let start = 0; start < keys.length; start += columns) {
    const end = Math.min(start + columns, keys.length);
    let height = 0;
    for (let index = start; index < end; index++) {
      const key = keys[index];
      const card = key === undefined ? undefined : measured.get(key);
      height = Math.max(
        height,
        card && Math.abs(card.width - cardWidth) < 1.5
          ? card.height
          : estimate,
      );
    }
    rows.push({ start, end, top, height });
    top += height + GRID_GAP;
  }
  return { cardWidth, rows, height: Math.max(0, top - GRID_GAP) };
}

export function visibleGridIndices(
  rows: readonly GridRow[],
  keys: readonly string[],
  top: number,
  bottom: number,
  pinned: ReadonlySet<string>,
) {
  const indices: { index: number; top: number; column: number }[] = [];
  for (const row of rows) {
    const visible =
      keys.length <= GRID_EAGER_ITEMS ||
      (row.top + row.height >= top - GRID_OVERSCAN &&
        row.top <= bottom + GRID_OVERSCAN);
    for (let index = row.start; index < row.end; index++) {
      const key = keys[index];
      if (visible || (key !== undefined && pinned.has(key))) {
        indices.push({
          index,
          top: row.top,
          column: index - row.start,
        });
      }
    }
  }
  return indices;
}
