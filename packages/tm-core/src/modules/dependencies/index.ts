/**
 * @fileoverview Dependencies domain
 */

export {
	analyzeDependencies,
	DEFAULT_BOTTLENECK_LIMIT,
	type AnalyzeDependenciesOptions,
	type DependencyAnalysis
} from './dependency-analysis.js';
export {
	blockedCount,
	blockedWithinTask,
	bottlenecks,
	type Bottleneck,
	buildDependencyGraph,
	criticalPath,
	findCycles,
	type DependencyGraph,
	type DependencyGraphNode
} from './dependency-graph.js';
export {
	blockingDependencies,
	parallelWaves,
	type ParallelWaves,
	type UnscheduledReason,
	type UnscheduledTask
} from './parallel-waves.js';
export {
	explainBlockers,
	type BlockerExplanation,
	type BlockerKind,
	type BlockerNode,
	type BlockerRootCause,
	type DependencyEdge
} from './explain-blockers.js';
export {
	explainNothingReady,
	type NothingReady
} from './nothing-ready.js';
export {
	MAX_SIBLING_REFERENCE,
	cleanGeneratedSubtaskDependencies,
	isSiblingReference,
	parseSubtaskDependencyInput,
	resolveSubtaskDependency,
	toTaskDependency
} from './subtask-dependency.js';
export {
	isForwardDependency,
	orderGeneratedSubtasks
} from './forward-dependencies.js';
export {
	buildDependencyTree,
	type BuildDependencyTreeOptions,
	type DependencyTree,
	type DependencyTreeNode
} from './dependency-tree.js';
export {
	findDanglingLinks,
	getLinkType,
	getTaskLinks,
	LINK_TYPES,
	parseLinkType,
	pruneTaskLinks,
	removeTaskLink,
	retargetTaskLinks,
	setTaskLink,
	type DanglingLink,
	type LinkType,
	type NonBlockingLinkType,
	type TaskLink
} from './task-links.js';
export { dropReferences, removeAllSubtasks } from './removed-references.js';
export {
	dependenciesForConvertedTask,
	dependenciesForMovedItem,
	retargetDependents,
	type ConvertedTaskDependencies
} from './task-to-subtask.js';
export {
	mergeNewTaskDependencies,
	type MergeNewTaskDependenciesOptions,
	type NewTaskDependencies
} from './new-task-dependencies.js';
export {
	countTasksAndDependencies,
	fixTaskDependencies,
	validateTaskDependencies,
	type DependencyCheckResult,
	type DependencyCounts,
	type DependencyFix,
	type DependencyFixResult,
	type DependencyIssue
} from './dependency-check.js';
export {
	addDependencyIn,
	removeDependencyIn,
	type AddDependencyResult,
	type RemoveDependencyResult
} from './dependency-edit.js';
