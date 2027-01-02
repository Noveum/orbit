import { beforeEach, describe, expect, it } from 'bun:test';
import { DOC_CONTENT_LIMIT } from '@orbit/shared/validators';
import postgres from 'postgres';
import {
  archiveDoc,
  createDoc,
  getDoc,
  listDocVersions,
  setDocAccess,
  updateDoc,
} from '../../src/content/doc-service.ts';
import {
  addMember,
  createWorkspace,
  resetDatabase,
  type Workspace,
} from '../../src/test-support.ts';

const BODY = '# Guide\r\n\r\nintro  \n\n## Log\n\nold\n\n## Next\n\ntail';
const SECTION = { heading: '## Log', content: '## Log\n\nnew\n\n' };
const EDITED = '# Guide\r\n\r\nintro  \n\n## Log\n\nnew\n\n## Next\n\ntail';

let workspace: Workspace;

beforeEach(async () => {
  await resetDatabase();
  workspace = await createWorkspace('Nova');
});

async function newDoc(content = BODY) {
  const { doc } = await createDoc(workspace.admin, {
    visibility: 'workspace',
    title: 'Runbook',
    content,
  });
  return doc;
}

async function expectUntouched(doc: Awaited<ReturnType<typeof newDoc>>) {
  expect((await getDoc(workspace.admin, doc.id)).doc).toEqual(doc);
  expect(await listDocVersions(workspace.admin, doc.id)).toHaveLength(1);
}

async function waitUntilBlockedBy(observer: postgres.Sql, pid: number): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const [row] = await observer<{ waiting: boolean }[]>`
      select exists(select 1 from pg_stat_activity
        where datname = current_database() and ${pid} = any(pg_blocking_pids(pid))) as waiting
    `;
    if (row?.waiting === true) return;
    await Bun.sleep(10);
  }
  throw new Error('The update neither finished nor waited for the other edit.');
}

async function updateWithEditLandingAfterItsRead(docId: string, landing: string, patch: unknown) {
  const url = process.env['DATABASE_URL'];
  if (url === undefined) throw new Error('Missing test database.');
  const pool = postgres(url, { max: 2 });
  try {
    const writer = await pool.reserve();
    await writer`begin`;
    const [backend] = await writer<{ pid: number }[]>`select pg_backend_pid() as pid`;
    if (backend === undefined) throw new Error('Missing writer backend.');
    await writer`lock table "user" in access exclusive mode`;
    await writer`update doc set content = ${landing}, revision = revision + 1 where id = ${docId}`;
    const update = Promise.allSettled([updateDoc(workspace.admin, docId, patch)]);
    await Promise.race([update, waitUntilBlockedBy(pool, backend.pid)]);
    await writer`commit`;
    writer.release();
    return (await update)[0];
  } finally {
    await pool.end();
  }
}

describe('updateDoc with a section', () => {
  it('saves one section as a full update would, touching no other field', async () => {
    const doc = await newDoc();
    const { doc: saved, actions } = await updateDoc(workspace.admin, doc.id, { section: SECTION });

    expect(saved).toEqual({
      ...doc,
      content: EDITED,
      revision: doc.revision + 1,
      updatedAt: saved.updatedAt,
      syncId: saved.syncId,
    });
    expect(actions.map((action) => [action.model, action.action])).toEqual([['doc', 'update']]);
    expect((await getDoc(workspace.admin, doc.id)).doc.content).toBe(EDITED);
    expect((await listDocVersions(workspace.admin, doc.id))[0]?.content).toBe(EDITED);
  });

  it('makes an open draft built on the older body lose, as a full update does', async () => {
    const doc = await newDoc();
    await updateDoc(workspace.admin, doc.id, { section: SECTION });
    await expect(
      updateDoc(workspace.admin, doc.id, { content: 'draft', baseRevision: doc.revision }),
    ).rejects.toMatchObject({ details: { reason: 'stale_revision' } });
  });

  it('honours a stale baseRevision sent with the section', async () => {
    const doc = await newDoc();
    await updateDoc(workspace.admin, doc.id, { content: `${BODY} changed` });
    await expect(
      updateDoc(workspace.admin, doc.id, { section: SECTION, baseRevision: doc.revision }),
    ).rejects.toMatchObject({ details: { reason: 'stale_revision' } });
  });

  it('reports a stale baseRevision before it looks for the heading', async () => {
    const doc = await newDoc();
    await updateDoc(workspace.admin, doc.id, { content: 'rewritten' });
    await expect(
      updateDoc(workspace.admin, doc.id, { section: SECTION, baseRevision: doc.revision }),
    ).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'stale_revision', revision: doc.revision + 1 },
    });
  });

  it('saves a section sent with the current baseRevision', async () => {
    const doc = await newDoc();
    const { doc: saved } = await updateDoc(workspace.admin, doc.id, {
      section: SECTION,
      baseRevision: doc.revision,
    });
    expect(saved).toMatchObject({ content: EDITED, revision: doc.revision + 1 });
  });

  it.each([
    ['no baseRevision', undefined],
    ['the baseRevision it was built on', 1],
    ['the baseRevision of the edit still landing', 2],
  ])('keeps an edit that lands between its read and its write, given %s', async (_name, base) => {
    const doc = await newDoc();
    const landing = BODY.replace('tail', 'tail edited elsewhere');
    const outcome = await updateWithEditLandingAfterItsRead(doc.id, landing, {
      section: SECTION,
      ...(base === undefined ? {} : { baseRevision: base }),
    });

    expect(outcome).toMatchObject({
      status: 'rejected',
      reason: { code: 'conflict', details: { reason: 'stale_revision' } },
    });
    expect((await getDoc(workspace.admin, doc.id)).doc).toMatchObject({
      content: landing,
      revision: 2,
    });
  });

  it('writes nothing for a missing, repeated or malformed heading', async () => {
    const doc = await newDoc('## Log\n\na\n\n## Log\n\nb\n');
    const attempts = [
      ['## Gone', 'not_found'],
      ['## Log', 'conflict'],
    ] as const;
    for (const [heading, code] of attempts) {
      await expect(
        updateDoc(workspace.admin, doc.id, { title: 'Renamed', section: { ...SECTION, heading } }),
      ).rejects.toMatchObject({ code });
    }
    for (const heading of ['Log', '#Log', '##', '## Log\ntext', '']) {
      await expect(
        updateDoc(workspace.admin, doc.id, { section: { ...SECTION, heading } }),
      ).rejects.toThrow('Write the heading as one line');
    }
    await expectUntouched(doc);
  });

  it('refuses the whole content and a section together, even when the content is empty', async () => {
    const doc = await newDoc();
    await expect(
      updateDoc(workspace.admin, doc.id, { content: '', section: SECTION }),
    ).rejects.toThrow('not both');
    await expectUntouched(doc);
  });

  it('holds the edited document to the same size limit', async () => {
    const doc = await newDoc();
    await expect(
      updateDoc(workspace.admin, doc.id, {
        section: { heading: '## Log', content: 'x'.repeat(DOC_CONTENT_LIMIT) },
      }),
    ).rejects.toThrow('too long to save');
    await expectUntouched(doc);
  });

  it('refuses an html page', async () => {
    const { doc } = await createDoc(workspace.admin, {
      title: 'Page',
      kind: 'html',
      content: '## Log\n',
      visibility: 'workspace',
    });
    await expect(updateDoc(workspace.admin, doc.id, { section: SECTION })).rejects.toMatchObject({
      code: 'validation_failed',
    });
    await expectUntouched(doc);
  });

  it('applies the write checks of a full update before it looks at the headings', async () => {
    const doc = await newDoc();
    const guest = await addMember(workspace, 'guest');
    const reader = await addMember(workspace, 'member', { name: 'Reader' });
    const stranger = await addMember(workspace, 'member', { name: 'Stranger' });
    const { doc: restricted } = await createDoc(workspace.admin, {
      title: 'Restricted',
      content: BODY,
      visibility: 'private',
    });
    await setDocAccess(workspace.admin, restricted.id, {
      grants: [{ subjectType: 'user', subjectId: reader.user.id, level: 'read' }],
    });
    const before = await getDoc(workspace.admin, restricted.id);
    const attempts = [
      [guest.principal, doc.id, 'forbidden'],
      [reader.principal, restricted.id, 'forbidden'],
      [stranger.principal, restricted.id, 'not_found'],
    ] as const;
    for (const [principal, id, code] of attempts) {
      const full = await updateDoc(principal, id, { content: 'x' }).catch((error) => error);
      expect(full.code).toBe(code);
      for (const heading of ['## Log', '## Gone']) {
        await expect(
          updateDoc(principal, id, { section: { ...SECTION, heading } }),
        ).rejects.toMatchObject({ code: full.code, message: full.message });
      }
    }
    await expectUntouched(doc);
    expect((await getDoc(workspace.admin, restricted.id)).doc).toEqual(before.doc);
  });

  it('refuses an archived document', async () => {
    const doc = await newDoc();
    await archiveDoc(workspace.admin, doc.id);
    await expect(updateDoc(workspace.admin, doc.id, { section: SECTION })).rejects.toThrow(
      'That doc is archived.',
    );
  });
});
