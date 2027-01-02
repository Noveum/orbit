import { replaceMarkdownSection } from '@orbit/services/markdown';
import { validationFailed } from '@orbit/shared/errors';
import { type DocUpdateInput, docContentSchema } from '@orbit/shared/validators';
import type { DocRow } from './doc-service.ts';

export interface DocContentEdit {
  readonly content: string | undefined;
  readonly baseRevision: number | undefined;
}

export function docContentEdit(
  current: Pick<DocRow, 'kind' | 'content' | 'revision'>,
  { content, section, baseRevision }: DocUpdateInput,
): DocContentEdit {
  if (section === undefined) return { content, baseRevision };
  if (current.kind !== 'markdown') {
    throw validationFailed('Only a markdown document has sections. Send the whole HTML page.');
  }
  return {
    content: docContentSchema.parse(replaceMarkdownSection(current.content, section)),
    baseRevision: baseRevision ?? current.revision,
  };
}
