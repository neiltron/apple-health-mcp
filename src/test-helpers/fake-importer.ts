import type { FormatImporter } from '../importers/types';

export type FakeImporterMode = 'quiet' | 'claim' | 'throw';

export function makeToggleableImporter(initialMode: FakeImporterMode) {
  let mode: FakeImporterMode = initialMode;
  const importer: FormatImporter = {
    id: 'fake-json',
    displayName: 'Fake JSON Export',
    detect: async () => {
      if (mode === 'throw') throw new Error('disk on fire');
      return { claimed: mode === 'claim', tables: [] };
    },
    load: async () => 0
  };
  return {
    importer,
    setMode: (next: FakeImporterMode) => {
      mode = next;
    }
  };
}
