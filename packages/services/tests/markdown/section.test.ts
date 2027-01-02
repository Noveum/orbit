import { describe, expect, it } from 'bun:test';
import { renderMarkdownWithHeadingIds, replaceMarkdownSection } from '../../src/markdown/index.ts';

const BEFORE = '# Guide  \n\n\n*  odd   spacing\t\n\n## Setup\n\nRun it.\n\n';
const CHANGELOG = '## Changelog\n\n- old entry\n\n### Older\n\n- older entry\n\n';
const AFTER = '## Appendix ##\n\n| a|b |\n|-|-|\n|1 |2|   \n\n# Index\n\nlast line, no break';

describe('replaceMarkdownSection', () => {
  it('replaces up to the next heading of the same level and keeps both sides byte for byte', () => {
    const content = '## Changelog\n\n- new entry\n\n';
    expect(
      replaceMarkdownSection(BEFORE + CHANGELOG + AFTER, {
        heading: '## Changelog',
        content,
        until: 'next_heading',
      }),
    ).toBe(BEFORE + content + AFTER);
  });

  it('stops at a heading of a higher level', () => {
    const source = '# One\n\n### Deep\n\nold\n\n#### Deeper\n\nold\n\n# Two\n\nkept\n';
    expect(
      replaceMarkdownSection(source, {
        heading: '### Deep',
        content: '### Deep\n\nnew\n\n',
        until: 'next_heading',
      }),
    ).toBe('# One\n\n### Deep\n\nnew\n\n# Two\n\nkept\n');
  });

  it('replaces to the end of the document when asked to', () => {
    expect(
      replaceMarkdownSection(BEFORE + CHANGELOG + AFTER, {
        heading: '## Changelog',
        content: '## Changelog\n\n- only entry',
        until: 'end',
      }),
    ).toBe(`${BEFORE}## Changelog\n\n- only entry`);
  });

  it('runs to the end when no heading follows', () => {
    expect(
      replaceMarkdownSection(BEFORE + CHANGELOG, {
        heading: '## Changelog',
        content: '## Changelog\n\n- new\n',
        until: 'next_heading',
      }),
    ).toBe(`${BEFORE}## Changelog\n\n- new\n`);
  });

  it('keeps windows, old mac and mixed line breaks outside the section', () => {
    const before = '# Guide\r\n\r\nintro\rmore\n\r\n';
    const after = '## Next\r\n\r\ntail\r\n';
    expect(
      replaceMarkdownSection(`${before}## Log\r\n\r\nold\r\n\r\n${after}`, {
        heading: '## Log',
        content: '## Log\r\n\r\nnew\r\n\r\n',
        until: 'next_heading',
      }),
    ).toBe(`${before}## Log\r\n\r\nnew\r\n\r\n${after}`);
  });

  it.each([
    ['no line break', '## Log\n\nnew', '\n', '\n\n'],
    ['one line break', '## Log\n\nnew\n', '\n', '\n'],
    ['a blank line', '## Log\n\nnew\n\n', '\n', ''],
    ['no line break in a windows document', '## Log\r\n\r\nnew', '\r\n', '\r\n\r\n'],
    ['one line break in a windows document', '## Log\r\n\r\nnew\r\n', '\r\n', '\r\n'],
  ])('separates the next heading when the content ends with %s', (_name, content, eol, gap) => {
    const source = ['## Log', '', 'old', '', 'Next', '----', 'tail'].join(eol);
    expect(
      replaceMarkdownSection(source, { heading: '## Log', content, until: 'next_heading' }),
    ).toBe(`${content}${gap}${['Next', '----', 'tail'].join(eol)}`);
  });

  it.each(['\n', '\r', '\r\n'])(
    'keeps the next heading apart whatever break the content ends with, in a document using %j',
    (eol) => {
      const after = ['Next', '----', 'tail'].join(eol);
      const source = ['## Log', '', 'old', '', after].join(eol);
      for (const ending of ['', '\n', '\r', '\r\n', '\n\r', '\r\r', '\r\n\r', ' \r']) {
        const content = `## Log\n\nnew${ending}`;
        const edited = replaceMarkdownSection(source, {
          heading: '## Log',
          content,
          until: 'next_heading',
        });
        expect(edited.startsWith(content)).toBe(true);
        expect(edited.endsWith(after)).toBe(true);
        expect(renderMarkdownWithHeadingIds(edited)).toContain('<h2 id="next">Next</h2>');
        expect(
          replaceMarkdownSection(edited, {
            heading: '## Next',
            content: '## Next',
            until: 'next_heading',
          }),
        ).toBe(`${edited.slice(0, -after.length)}## Next`);
      }
    },
  );

  it('removes the section when the content is empty', () => {
    expect(
      replaceMarkdownSection(BEFORE + CHANGELOG + AFTER, {
        heading: '## Changelog',
        content: '',
        until: 'next_heading',
      }),
    ).toBe(BEFORE + AFTER);
  });

  it.each([
    ['a backtick fence', '```sh\n## Log\n```\n\n'],
    ['a tilde fence holding a shorter fence', '~~~~\n~~~\n## Log\n~~~~\n\n'],
    ['a fence inside a list item', '- step\n\n  ```sh\n  ## Log\n  ```\n\n'],
    ['indented code', 'text\n\n    ## Log\n\n'],
    ['an html comment', '<!--\n## Log\n-->\n\n'],
    ['a quote', '> ## Log\n\n'],
  ])('does not take a # line in %s for the heading', (_name, decoy) => {
    const before = `# Guide\n\n${decoy}`;
    expect(
      replaceMarkdownSection(`${before}## Log\n\nold\n`, {
        heading: '## Log',
        content: '## Log\n\nnew\n',
        until: 'next_heading',
      }),
    ).toBe(`${before}## Log\n\nnew\n`);
  });

  it('does not stop at a # line inside a fence in the section', () => {
    expect(
      replaceMarkdownSection('## Log\n\n```sh\n# install\n```\n\nold\n\n## Next\n', {
        heading: '## Log',
        content: '## Log\n\n',
        until: 'next_heading',
      }),
    ).toBe('## Log\n\n## Next\n');
  });

  it('tells the same text at another level apart', () => {
    expect(
      replaceMarkdownSection('# Log\n\na\n\n## Log\n\nb\n', {
        heading: '## Log',
        content: '## Log\n\nc\n',
        until: 'next_heading',
      }),
    ).toBe('# Log\n\na\n\n## Log\n\nc\n');
  });

  it('refuses a heading that is missing, differs in case, or sits only in a fence', () => {
    for (const source of ['', '# Guide\n', '## log\n', '```\n## Log\n```\n']) {
      expect(() =>
        replaceMarkdownSection(source, { heading: '## Log', content: 'x', until: 'end' }),
      ).toThrow('No heading matches "## Log"');
    }
  });

  it('refuses a heading that appears twice, however it is underlined or closed', () => {
    for (const twin of ['## Log\n', '## Log ##\n', 'Log\n---\n']) {
      expect(() =>
        replaceMarkdownSection(`## Log\n\na\n\n${twin}\nb\n`, {
          heading: '## Log',
          content: 'x',
          until: 'next_heading',
        }),
      ).toThrow('More than one heading matches "## Log"');
    }
  });
});
