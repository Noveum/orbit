import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { db, eq, schema } from '@orbit/db';
import {
  addMember,
  connect,
  createWorkspace,
  errorPayload,
  mintToken,
  resetDatabase,
} from '../../src/test-helpers.ts';

type TestClient = Awaited<ReturnType<typeof connect>>;

const PARAGRAPH = 'A line that nobody should have to send twice.  \r\n\r\n';
const BEFORE = `# Handbook\r\n\r\n${PARAGRAPH.repeat(3000)}\`\`\`md\n## Changelog\n\`\`\`\n\n`;
const AFTER = '## Appendix\n\n* kept\t\n\n# Index\n\nno final line break';
const SECTION = '## Changelog\n\n- new\n\n';

let admin: TestClient;
let guest: TestClient;
let titles = 0;

async function makeDoc(content: string): Promise<string> {
  titles += 1;
  const payload = await admin.result('create_doc', {
    title: `Handbook ${titles}`,
    content,
    visibility: 'members',
  });
  return (payload['doc'] as { id: string }).id;
}

async function storedDoc(id: string) {
  const [row] = await db.select().from(schema.doc).where(eq(schema.doc.id, id));
  const versions = await db.select().from(schema.docVersion).where(eq(schema.docVersion.docId, id));
  return { row, versions };
}

async function contentOf(id: string): Promise<string> {
  const payload = await admin.result('get_doc', { doc: id });
  return (payload['doc'] as { content: string }).content;
}

beforeAll(async () => {
  await resetDatabase();
  const workspace = await createWorkspace('Nova');
  admin = await connect(await mintToken(workspace.organizationId, workspace.adminUser.id));
  const member = await addMember(workspace, 'guest');
  guest = await connect(await mintToken(workspace.organizationId, member.user.id));
});

afterAll(async () => {
  await admin.close();
  await guest.close();
});

describe('update_doc with a section', () => {
  it('replaces up to the next heading and leaves the rest and the visibility alone', async () => {
    const id = await makeDoc(`${BEFORE}## Changelog\n\n- old\n\n${AFTER}`);
    const before = await storedDoc(id);

    const payload = await admin.result('update_doc', {
      doc: id,
      section: { heading: '## Changelog', content: SECTION },
    });

    expect(payload['doc']).toMatchObject({ id, visibility: 'members' });
    expect(await contentOf(id)).toBe(BEFORE + SECTION + AFTER);
    const after = await storedDoc(id);
    expect(after.row?.visibility).toBe('members');
    expect(after.row?.publishToken).toBe(before.row?.publishToken ?? '');
    expect(after.row?.revision).toBe((before.row?.revision ?? 0) + 1);
  });

  it('replaces to the end of the document', async () => {
    const id = await makeDoc(`${BEFORE}## Changelog\n\n- old\n\n${AFTER}`);
    await admin.result('update_doc', {
      doc: id,
      section: { heading: '## Changelog', content: SECTION, until: 'end' },
    });
    expect(await contentOf(id)).toBe(BEFORE + SECTION);
  });

  it('changes a title passed beside the section', async () => {
    const id = await makeDoc('## Changelog\n');
    const payload = await admin.result('update_doc', {
      doc: id,
      title: 'Renamed handbook',
      section: { heading: '## Changelog', content: SECTION },
    });
    expect(payload['doc']).toMatchObject({ title: 'Renamed handbook' });
    expect(await contentOf(id)).toBe(SECTION);
  });

  it('names the problem and writes nothing when the heading or the arguments are wrong', async () => {
    const id = await makeDoc('## Changelog\n\na\n\n## Changelog\n\nb\n');
    const before = await storedDoc(id);
    const section = { heading: '## Changelog', content: SECTION };
    const attempts = [
      [{ section: { ...section, heading: '## Missing' } }, 'not_found', 'No heading matches'],
      [{ section }, 'conflict', 'More than one heading matches'],
      [{ section, content: 'x' }, 'validation_failed', 'not both'],
    ] as const;
    for (const [args, code, message] of attempts) {
      const error = errorPayload(await admin.call('update_doc', { doc: id, ...args }));
      expect(error.code).toBe(code);
      expect(error.message).toContain(message);
    }
    expect(await storedDoc(id)).toEqual(before);
  });

  it('refuses a guest with the error a full update gives', async () => {
    const id = await makeDoc('## Changelog\n\n- old\n');
    const before = await storedDoc(id);
    const full = errorPayload(await guest.call('update_doc', { doc: id, content: 'x' }));
    const partial = errorPayload(
      await guest.call('update_doc', {
        doc: id,
        section: { heading: '## Changelog', content: SECTION },
      }),
    );
    expect(partial).toEqual(full);
    expect(partial.code).toBe('forbidden');
    expect(await storedDoc(id)).toEqual(before);
  });

  it('advertises the section option', async () => {
    const { tools } = await admin.client.listTools();
    const tool = tools.find((row) => row.name === 'update_doc');
    expect(tool?.description).toContain('section');
    expect(tool?.inputSchema.properties).toHaveProperty('section');
    expect(JSON.stringify(tool?.inputSchema.properties?.['section'])).toContain('next_heading');
  });
});
