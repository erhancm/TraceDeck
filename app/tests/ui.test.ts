import { describe, test, expect } from 'vitest';
import {
  buildFolderTrail,
  buildBreadcrumbHTML,
  filterByNameSearch,
  emptyListMessage,
  collectFolderIdsWithDescendants,
} from '../src/ui/folder-browser';

describe('buildFolderTrail', () => {
  const map = {
    a: { id: 'a', name: 'Alpha', parentId: null },
    b: { id: 'b', name: 'Beta', parentId: 'a' },
    c: { id: 'c', name: 'Gamma', parentId: 'b' },
  };
  const getParentId = (n: (typeof map)[keyof typeof map]) => n.parentId;

  test('a nested folder returns a root-first trail', () => {
    expect(buildFolderTrail('c', map, getParentId)).toEqual([
      { id: 'a', name: 'Alpha' },
      { id: 'b', name: 'Beta' },
      { id: 'c', name: 'Gamma' },
    ]);
  });

  test('a top-level folder returns a single-entry trail', () => {
    expect(buildFolderTrail('a', map, getParentId)).toEqual([{ id: 'a', name: 'Alpha' }]);
  });

  test('null/undefined folderId returns an empty trail', () => {
    expect(buildFolderTrail(null, map, getParentId)).toEqual([]);
    expect(buildFolderTrail(undefined, map, getParentId)).toEqual([]);
  });

  test('an unknown folderId returns an empty trail', () => {
    expect(buildFolderTrail('ghost', map, getParentId)).toEqual([]);
  });

  test('works with a differently-named parent key (cloud shape)', () => {
    const cloudMap = {
      x: { id: 'x', name: 'Root Folder', parent_id: null },
      y: { id: 'y', name: 'Child Folder', parent_id: 'x' },
    };
    const trail = buildFolderTrail('y', cloudMap, (n) => n.parent_id);
    expect(trail).toEqual([
      { id: 'x', name: 'Root Folder' },
      { id: 'y', name: 'Child Folder' },
    ]);
  });
});

describe('buildBreadcrumbHTML', () => {
  test('root-only trail marks Root as current', () => {
    const html = buildBreadcrumbHTML([], true);
    expect(html).toContain('crumb current');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('📁 Root');
    expect(html).not.toContain('›');
  });

  test('a trail renders each crumb separated by a chevron, last one current', () => {
    const html = buildBreadcrumbHTML(
      [
        { id: 'a', name: 'Alpha' },
        { id: 'b', name: 'Beta' },
      ],
      false,
    );
    expect(html).toContain('<button type="button" class="crumb" data-folder-id="">📁 Root</button>');
    expect(html).toContain('<button type="button" class="crumb" data-folder-id="a">Alpha</button>');
    expect(html).toContain('<span class="crumb current" data-folder-id="b" aria-current="page">Beta</span>');
    expect((html.match(/›/g) || []).length).toBe(2);
  });

  test('crumb id and name are HTML-escaped', () => {
    const html = buildBreadcrumbHTML([{ id: '"><img>', name: '<script>' }], false);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('"><img>');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('filterByNameSearch', () => {
  const items = [{ name: 'Alpha' }, { name: 'Beta' }, { name: 'alpine' }];

  test('empty/whitespace term matches everything', () => {
    expect(filterByNameSearch(items, '')).toEqual(items);
    expect(filterByNameSearch(items, '   ')).toEqual(items);
  });

  test('matches case-insensitively by substring', () => {
    expect(filterByNameSearch(items, 'AL')).toEqual([{ name: 'Alpha' }, { name: 'alpine' }]);
  });

  test('no matches returns empty array', () => {
    expect(filterByNameSearch(items, 'zzz')).toEqual([]);
  });
});

describe('emptyListMessage', () => {
  test('blank term means an empty folder', () => {
    expect(emptyListMessage('')).toBe('Empty folder.');
    expect(emptyListMessage('   ')).toBe('Empty folder.');
  });

  test('non-blank term means no search matches', () => {
    expect(emptyListMessage('foo')).toBe('No matches.');
  });
});

describe('collectFolderIdsWithDescendants', () => {
  const folders = [
    { id: 'a', parentId: null },
    { id: 'b', parentId: 'a' },
    { id: 'c', parentId: 'b' },
    { id: 'd', parentId: null },
  ];

  test('collects a folder and every nested descendant', () => {
    const result = collectFolderIdsWithDescendants(folders, 'a');
    expect(result).toEqual(new Set(['a', 'b', 'c']));
  });

  test('a leaf folder with no children collects just itself', () => {
    expect(collectFolderIdsWithDescendants(folders, 'd')).toEqual(new Set(['d']));
  });

  test('order-independent: still finds descendants listed before their parent', () => {
    const reversed = [...folders].reverse();
    expect(collectFolderIdsWithDescendants(reversed, 'a')).toEqual(new Set(['a', 'b', 'c']));
  });
});
