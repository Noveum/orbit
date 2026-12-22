import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { resolveMembership } from '@/lib/auth/principal.ts';
import { auth } from '@/lib/auth/server.ts';
import { getSession } from '@/lib/auth/session.ts';
import { safeNextPath } from '@/lib/next-path.ts';

export default async function OpenWorkspaceLink({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const { workspace } = await params;
  const next = safeNextPath((await searchParams).next);
  if (!next) notFound();
  const session = await getSession();
  if (!session) {
    const resume = `/open/${encodeURIComponent(workspace)}?${new URLSearchParams({ next })}`;
    redirect(`/login?${new URLSearchParams({ next: resume })}`);
  }
  const membership = await resolveMembership(session.user.id, workspace);
  if (membership?.principal.organizationId !== workspace || membership.deletionRequestedAt !== null)
    notFound();
  if (session.session.activeOrganizationId === workspace) redirect(next);
  async function switchWorkspace() {
    'use server';
    await auth.api.setActiveOrganization({
      headers: await headers(),
      body: { organizationId: workspace },
    });
    redirect(next ?? '/my-issues');
  }
  return (
    <main className="grid min-h-dvh place-items-center bg-bg p-5">
      <form
        action={switchWorkspace}
        className="w-full max-w-sm space-y-4 rounded-xl border border-border bg-surface p-6"
      >
        <h1 className="text-xl font-semibold">Open {membership.organizationName}</h1>
        <p className="text-sm text-muted">
          This email links to work in {membership.organizationName}. Switch workspaces to continue.
        </p>
        <button
          type="submit"
          className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-contrast"
        >
          Switch workspace
        </button>
      </form>
    </main>
  );
}
