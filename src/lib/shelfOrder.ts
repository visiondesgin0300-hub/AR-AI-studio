// Where a book sits on its shelf, relative to the shelf's 3x3 AR marker.
//
// Libraries shelve books left to right in call-number order, so the order of
// the books on a shelf can be derived from the catalogue alone: no one has to
// record "1st book, 2nd book…" by hand. The shelf's AR label (3x3 marker + AR
// Code) is stuck on the shelf edge at the LEFT end of the shelf, below the first
// book. From the book's rank and an average spine thickness, the AR view
// estimates how far to the right of the marker the book stands and draws a
// highlight there.

import { Book } from '../types';
import { MOCK_BOOKS } from '../data/mockData';
import { MARKER_PHYSICAL_SIZE_METERS } from './arMarkers';

export const AVG_SPINE_WIDTH_METERS = 0.035;   // typical academic hardback/paperback
export const SPINE_HEIGHT_METERS = 0.24;       // typical book height
export const MARKER_TO_FIRST_BOOK_METERS = 0.02; // gap between the label's right edge and the first spine
export const LABEL_TO_BOOKS_METERS = 0.015;    // gap between the label's top edge and the bottom of the books

// Splits a call number into letter and number runs and compares them run by
// run: letters alphabetically, numbers numerically (so QC21 < QC123), which is
// close enough to Library of Congress shelving order for placement.
function tokens(callNumber: string): (string | number)[] {
  const out: (string | number)[] = [];
  const re = /(\d+(?:\.\d+)?)|([A-Za-z]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(callNumber)) !== null) {
    out.push(m[1] !== undefined ? parseFloat(m[1]) : m[2].toUpperCase());
  }
  return out;
}

export function compareCallNumbers(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  for (let i = 0; i < Math.min(ta.length, tb.length); i++) {
    const x = ta[i];
    const y = tb[i];
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    if (typeof x === 'string' && typeof y === 'string') return x < y ? -1 : 1;
    return typeof x === 'string' ? -1 : 1; // letters before numbers
  }
  return ta.length - tb.length;
}

export interface ShelfPlacement {
  index: number;      // 0-based position from the left end of the shelf
  count: number;      // books on this shelf
  left?: Book;        // neighbour on the left
  right?: Book;       // neighbour on the right
  // Centre of the book's spine in the marker's own frame (metres): +x is to the
  // right of the marker centre, -z is up (AR.js puts the marker in its XZ plane).
  x: number;
  z: number;
}

export function getShelfPlacement(book: Book, catalogue: Book[] = MOCK_BOOKS): ShelfPlacement | null {
  if (!book.shelf) return null;
  const onShelf = catalogue
    .filter((b) => b.shelf === book.shelf)
    .sort((a, b) => compareCallNumbers(a.callNumber ?? a.title, b.callNumber ?? b.title));
  const index = onShelf.findIndex((b) => b.id === book.id);
  if (index < 0) return null;
  const half = MARKER_PHYSICAL_SIZE_METERS / 2;
  return {
    index,
    count: onShelf.length,
    left: onShelf[index - 1],
    right: onShelf[index + 1],
    x: half + MARKER_TO_FIRST_BOOK_METERS + (index + 0.5) * AVG_SPINE_WIDTH_METERS,
    z: -(half + LABEL_TO_BOOKS_METERS + SPINE_HEIGHT_METERS / 2),
  };
}

export function ordinal(n: number, ar: boolean): string {
  if (ar) {
    const words = ['الأول', 'الثاني', 'الثالث', 'الرابع', 'الخامس', 'السادس', 'السابع', 'الثامن', 'التاسع', 'العاشر'];
    return words[n - 1] ?? `رقم ${n}`;
  }
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}
