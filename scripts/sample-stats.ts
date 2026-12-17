/**
 * Read-only measurements of a chapter sample for the source checker.
 *   npx tsx scripts/sample-stats.ts review/samples/<date>/<id>.txt
 * Paragraphs are separated by blank lines (the format smoke.ts writes).
 * Prints JSON; never writes anything.
 */

import { readFileSync } from 'node:fs';
import {
  checkLength,
  findBlockMarkers,
  findDuplicateParagraphs,
  findRepeatedBoilerplate,
} from './smoke/checks.ts';

const file = process.argv[2];
if (!file) {
  console.error('usage: tsx scripts/sample-stats.ts <sample.txt>');
  process.exit(2);
}
const text = readFileSync(file, 'utf8');
const paragraphs = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
const images = paragraphs.filter((p) => /^\[?(image|img)[:\]]|<img\b|\.(jpe?g|png|gif|webp)(\?|$)/i.test(p));
console.log(
  JSON.stringify(
    {
      file,
      chars: [...text].length,
      paragraphs: paragraphs.length,
      length: checkLength(text),
      blockMarkers: findBlockMarkers(text),
      repeatedNav: findRepeatedBoilerplate(paragraphs),
      duplicateParagraphs: findDuplicateParagraphs(paragraphs),
      imageParagraphs: images.length,
    },
    null,
    2,
  ),
);
