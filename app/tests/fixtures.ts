// Real TILE captures live in the repository's `data/` folder. They are lab recordings of
// client equipment, so they are kept out of the public repository: a public clone has no
// `data/` at all. Suites that pin the parser against those captures ask for them here and
// are skipped — not failed — when they are absent. Every rule they cover that does not need
// a real file is also covered by the synthetic fixtures in the other suites.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DATA_DIR = fileURLToPath(new URL('../../data/', import.meta.url));

/** Absolute path of a fixture under `data/`. */
export const fixturePath = (rel: string): string => DATA_DIR + rel;

/** True when every named fixture (file or folder under `data/`) is present. */
export const hasFixture = (...rels: string[]): boolean => rels.every((rel) => existsSync(fixturePath(rel)));
