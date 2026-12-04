// Portions of this file are derived from solis-server
// (https://github.com/vertesan/solis-server), licensed under AGPL-3.0,
// and were modified for sumire-sr. See NOTICE.

/**
 * Official positions are center-first, not left-to-right: 4, 2, 1, 3, 5.
 * Target and tie priority still follows the official numeric lane number.
 */
export function laneVisualIndex(position: number): number {
  switch (position) {
    case 4:
      return 0;
    case 2:
      return 1;
    case 1:
      return 2;
    case 3:
      return 3;
    case 5:
      return 4;
    default:
      return -1;
  }
}

export function lanesAreNeighbors(a: number, b: number): boolean {
  const left = laneVisualIndex(a);
  const right = laneVisualIndex(b);
  return left >= 0 && right >= 0 && (left === right - 1 || left === right + 1);
}
