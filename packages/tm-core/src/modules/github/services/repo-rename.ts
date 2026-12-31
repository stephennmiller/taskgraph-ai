/**
 * @fileoverview Links saved under an old name of the repository, after it
 * was renamed or moved to another owner (#1213)
 */

import type { TasksDomain } from '../../tasks/tasks-domain.js';
import type { GitHubLink, RemoteIssue, SyncTask } from '../types.js';
import { getLink, sameRepo, storedLink } from './sync-planner.js';

/** Repos links point at other than `repo`, one per name: maybe its old names */
export function otherLinkedRepos(tasks: SyncTask[], repo: string): string[] {
	const names = new Map<string, string>();
	for (const { task } of tasks) {
		const name = storedLink(task)?.repo;
		if (name && !sameRepo(name, repo)) {
			names.set(name.toLowerCase(), name);
		}
	}
	return [...names.values()];
}

/**
 * Point links stored under an old name of `repo` (a rename or transfer) at
 * `repo`, in memory. Its body and status are untouched, so this alone is no
 * update to the issue (#1213)
 * @param oldNames Lowercase names that GitHub resolves to `repo`
 * @returns The tasks whose link changed
 */
export function relinkRenamed(
	tasks: SyncTask[],
	repo: string,
	oldNames: ReadonlySet<string>
): SyncTask[] {
	const changed: SyncTask[] = [];
	for (const target of tasks) {
		const link = storedLink(target.task);
		if (!link || !oldNames.has(link.repo.toLowerCase())) continue;
		target.task.metadata = {
			...target.task.metadata,
			github: renamedLink(link, repo)
		};
		changed.push(target);
	}
	return changed;
}

/** The link with `repo` as its repository, in its URL too */
function renamedLink(link: GitHubLink, repo: string): GitHubLink {
	const old = `/${link.repo}/`.toLowerCase();
	const at = String(link.url ?? '')
		.toLowerCase()
		.indexOf(old);
	const url =
		at === -1
			? link.url
			: `${link.url.slice(0, at)}/${repo}/${link.url.slice(at + old.length)}`;
	return { ...link, repo, url };
}

/**
 * Point links stored under an old name of `repo` at it, in memory, asking
 * GitHub once per stored name what it is called now. A lookup that fails
 * leaves those links as they are
 * @param fullNameOf The repository's current `owner/name`, from GitHub
 * @returns The tasks whose link changed, for saveRenamed
 */
export async function followRenames(
	tasks: SyncTask[],
	repo: string,
	fullNameOf: (name: string) => Promise<string>
): Promise<SyncTask[]> {
	const names = otherLinkedRepos(tasks, repo);
	const resolved = await Promise.all(
		names.map((name) =>
			// Gone, unreadable, offline or not a repo name: another repo, as before
			Promise.resolve()
				.then(() => fullNameOf(name))
				.then((fullName) => sameRepo(fullName, repo))
				.catch(() => false)
		)
	);
	const oldNames = new Set(
		names.filter((_, i) => resolved[i]).map((n) => n.toLowerCase())
	);
	return relinkRenamed(tasks, repo, oldNames);
}

/** Whether two links are to one issue, even if its key changed between them */
const sameIssue = (a: GitHubLink, b: GitHubLink) =>
	a.issueId !== undefined && b.issueId !== undefined
		? a.issueId === b.issueId
		: a.issueNumber === b.issueNumber;

/**
 * Point links at their issue's current key, in memory, by its stable ID:
 * a key changes with its project's. The next push that writes the task saves it
 */
export function followMoves(tasks: SyncTask[], remote: RemoteIssue[]): void {
	const byId = new Map(
		remote.flatMap((i) => (i.id ? [[i.id, i] as const] : []))
	);
	if (byId.size === 0) return;
	for (const { task } of tasks) {
		const link = storedLink(task);
		const issue = link?.issueId ? byId.get(link.issueId) : undefined;
		if (!link || !issue || issue.number === link.issueNumber) continue;
		task.metadata = {
			...task.metadata,
			github: { ...link, issueNumber: issue.number, url: issue.url }
		};
	}
}

/** Save the new repo name in the links followRenames changed, and nothing else */
export async function saveRenamed(
	tasks: Pick<TasksDomain, 'modifyTask'>,
	repo: string,
	renamed: SyncTask[]
): Promise<void> {
	for (const { tag, task } of renamed) {
		const issue = getLink(task, repo);
		await tasks.modifyTask(
			task.id,
			(current) => {
				const link = current.metadata?.github as GitHubLink | undefined;
				// Unlinked or relinked since it was read: that change wins
				if (!link || !(issue && sameIssue(link, issue))) return {};
				return {
					metadata: { ...current.metadata, github: renamedLink(link, repo) }
				};
			},
			tag
		);
	}
}
