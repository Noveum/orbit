import { conflict, notFound } from '@orbit/shared/errors';
import type { DocSectionInput } from '@orbit/shared/validators';
import { Lexer } from 'marked';

const LINE_BREAK = /\r\n|\r|\n/g;
const LONGEST_BLANK_LINE_ENDING = 4;

interface PlacedHeading {
  readonly level: number;
  readonly text: string;
  readonly start: number;
}

function withUnixBreaks(source: string): string {
  return source.replace(LINE_BREAK, '\n');
}

function topLevelHeadings(source: string): PlacedHeading[] {
  const lineStarts = [
    0,
    ...Array.from(source.matchAll(LINE_BREAK), (match) => match.index + match[0].length),
  ];
  const headings: PlacedHeading[] = [];
  let line = 0;
  for (const token of new Lexer().blockTokens(withUnixBreaks(source))) {
    if (token.type === 'heading') {
      headings.push({
        level: token['depth'],
        text: token['text'],
        start: lineStarts[line] ?? source.length,
      });
    }
    line += token.raw.split('\n').length - 1;
  }
  return headings;
}

function onlyMatch(headings: readonly PlacedHeading[], heading: string): PlacedHeading {
  const [wanted] = topLevelHeadings(heading);
  const [match, ...others] = headings.filter(
    (row) => row.level === wanted?.level && row.text === wanted.text,
  );
  if (match === undefined) {
    throw notFound(`No heading matches "${heading}". The document was not changed.`);
  }
  if (others.length > 0) {
    throw conflict(`More than one heading matches "${heading}". The document was not changed.`);
  }
  return match;
}

function blankLineBetween(content: string, rest: string, source: string): string {
  if (content.length === 0 || rest.length === 0) return '';
  const lineBreak = source.match(LINE_BREAK)?.[0] ?? '\n';
  const ending = content.slice(-LONGEST_BLANK_LINE_ENDING);
  let added = '';
  while (!withUnixBreaks(ending + added).endsWith('\n\n')) added += lineBreak;
  return added;
}

export function replaceMarkdownSection(source: string, section: DocSectionInput): string {
  const headings = topLevelHeadings(source);
  const target = onlyMatch(headings, section.heading);
  const next =
    section.until === 'end'
      ? undefined
      : headings.find((row) => row.start > target.start && row.level <= target.level);
  const rest = next === undefined ? '' : source.slice(next.start);
  return [
    source.slice(0, target.start),
    section.content,
    blankLineBetween(section.content, rest, source),
    rest,
  ].join('');
}
