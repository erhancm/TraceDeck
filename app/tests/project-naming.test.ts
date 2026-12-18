import { describe, it, expect } from 'vitest';
import {
  projectNameKey,
  findProjectByName,
  decideLocalSaveTarget,
} from '../src/core/project-name';

const manifest = [
  { id: 'proj_a', name: 'Client X Radiated' },
  { id: 'proj_b', name: 'Client Y Conducted' },
  { id: 'proj_c', name: 'Foo (2)' },
];

describe('projectNameKey', () => {
  it('ignores surrounding whitespace and case', () => {
    expect(projectNameKey('  Client X  ')).toBe('client x');
    expect(projectNameKey('CLIENT X')).toBe(projectNameKey('client x'));
  });

  it('treats absent and blank names as no name at all', () => {
    expect(projectNameKey(null)).toBe('');
    expect(projectNameKey(undefined)).toBe('');
    expect(projectNameKey('   ')).toBe('');
  });
});

describe('findProjectByName', () => {
  it('finds a project by a name that only differs in case/whitespace', () => {
    expect(findProjectByName(manifest, ' client x radiated ')?.id).toBe('proj_a');
  });

  it('never matches the project passed as excludeId', () => {
    expect(findProjectByName(manifest, 'Client X Radiated', 'proj_a')).toBeNull();
    expect(findProjectByName(manifest, 'Client X Radiated', 'proj_b')?.id).toBe('proj_a');
  });

  it('matches whole names, not prefixes', () => {
    expect(findProjectByName(manifest, 'Foo')).toBeNull();
    expect(findProjectByName(manifest, 'Foo (2)')?.id).toBe('proj_c');
  });

  it('returns null for a blank name or a missing/short list', () => {
    expect(findProjectByName(manifest, '')).toBeNull();
    expect(findProjectByName(manifest, '   ')).toBeNull();
    expect(findProjectByName(null, 'Client X Radiated')).toBeNull();
    expect(findProjectByName(undefined, 'Client X Radiated')).toBeNull();
  });

  it('skips malformed entries instead of throwing', () => {
    const messy = [null, { name: 'No id' }, { id: 'proj_ok', name: 'Real' }] as never;
    expect(findProjectByName(messy, 'No id')).toBeNull();
    expect(findProjectByName(messy, 'Real')?.id).toBe('proj_ok');
  });
});

describe('decideLocalSaveTarget', () => {
  it('writes into the project own slot when nothing else uses the name', () => {
    expect(decideLocalSaveTarget({ manifest, name: 'Client X Radiated', currentId: 'proj_a' }))
      .toEqual({ id: 'proj_a', needsConfirm: false });
  });

  it('offers a new slot for a project that has never been saved here', () => {
    expect(decideLocalSaveTarget({ manifest, name: 'Brand New', currentId: null }))
      .toEqual({ id: null, needsConfirm: false });
  });

  it('asks before taking over a different project with the same name', () => {
    expect(decideLocalSaveTarget({ manifest, name: 'client x radiated', currentId: null }))
      .toEqual({ id: 'proj_a', needsConfirm: true });
  });

  it('does not ask again for a name the user already agreed to replace', () => {
    expect(decideLocalSaveTarget({
      manifest,
      name: 'Client X Radiated',
      currentId: null,
      approvedName: 'client x radiated',
    })).toEqual({ id: 'proj_a', needsConfirm: false });
  });

  it('still asks when the approval was for a different name', () => {
    expect(decideLocalSaveTarget({
      manifest,
      name: 'Client X Radiated',
      currentId: null,
      approvedName: 'Client Y Conducted',
    })).toEqual({ id: 'proj_a', needsConfirm: true });
  });

  it('never asks a project to replace itself', () => {
    expect(decideLocalSaveTarget({ manifest, name: 'Client X Radiated', currentId: 'proj_a' }).needsConfirm).toBe(false);
    expect(decideLocalSaveTarget({
      manifest,
      name: 'Client X Radiated',
      currentId: 'proj_a',
      approvedName: null,
    }).id).toBe('proj_a');
  });
});
