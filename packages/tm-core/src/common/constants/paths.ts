/**
 * @fileoverview Path constants for TaskGraph Core
 * Defines all file paths and directory structure constants
 */

// .taskgraph directory structure paths
export const TASKGRAPH_DIR = '.taskgraph';
export const TASKGRAPH_TASKS_DIR = '.taskgraph/tasks';
export const TASKGRAPH_DOCS_DIR = '.taskgraph/docs';
export const TASKGRAPH_REPORTS_DIR = '.taskgraph/reports';
export const TASKGRAPH_TEMPLATES_DIR = '.taskgraph/templates';
/** Where `loop --parallel` puts each task's git worktree */
export const TASKGRAPH_WORKTREES_DIR = '.taskgraph/worktrees';
/** Rebuildable data such as the repo summary for AI prompts; gitignored by its own .gitignore */
export const TASKGRAPH_CACHE_DIR = '.taskgraph/cache';

// TaskGraph configuration files
export const TASKGRAPH_CONFIG_FILE = '.taskgraph/config.json';
// Per-machine settings merged over config.json; gitignored
export const TASKGRAPH_LOCAL_CONFIG_FILE = '.taskgraph/config.local.json';
export const TASKGRAPH_STATE_FILE = '.taskgraph/state.json';
/** Task progress kept out of tasks.json (`github.progress: "github"`); gitignored */
export const TASKGRAPH_PROGRESS_FILE = '.taskgraph/progress.json';

// TaskGraph report files
export const COMPLEXITY_REPORT_FILE =
	'.taskgraph/reports/task-complexity-report.json';

// TaskGraph PRD file paths
export const PRD_FILE = '.taskgraph/docs/prd.txt';

// TaskGraph template files
export const EXAMPLE_PRD_FILE = '.taskgraph/templates/example_prd.txt';

// TaskGraph task file paths
export const TASKGRAPH_TASKS_FILE = '.taskgraph/tasks/tasks.json';

// General project files (not TaskGraph specific but commonly used)
export const GITIGNORE_FILE = '.gitignore';

// Task file naming pattern
export const TASK_FILE_PREFIX = 'task_';
export const TASK_FILE_EXTENSION = '.txt';

/**
 * TaskGraph specific markers (absolute highest priority)
 * ONLY truly TaskGraph-specific markers that uniquely identify a TaskGraph project
 */
export const TASKGRAPH_PROJECT_MARKERS = [
	'.taskgraph', // TaskGraph directory
	TASKGRAPH_CONFIG_FILE, // .taskgraph/config.json
	TASKGRAPH_TASKS_FILE // .taskgraph/tasks/tasks.json
] as const;

/**
 * Project boundary markers - these indicate a project root and STOP upward traversal
 * during TaskGraph marker search. If we hit one of these without finding .taskgraph,
 * we shouldn't traverse beyond it (prevents finding .taskgraph in home directory).
 *
 * Ordered by reliability: VCS markers first, then platform-specific, then language-specific
 */
export const PROJECT_BOUNDARY_MARKERS = [
	// Version control (strongest indicators)
	'.git', // Git repository
	'.svn', // SVN repository
	'.hg', // Mercurial repository
	'.fossil', // Fossil repository
	// CI/CD and platform-specific directories (typically at project root)
	'.github', // GitHub Actions, configs
	'.gitlab', // GitLab CI configs
	'.circleci', // CircleCI configs
	'.travis.yml', // Travis CI config
	'.jenkins', // Jenkins configs
	'.buildkite', // Buildkite configs
	// Editor/IDE project markers (typically at project root)
	'.vscode', // VS Code workspace settings
	'.idea', // JetBrains IDE settings
	'.project', // Eclipse project
	'.devcontainer', // Dev containers config
	// Package manager lock files (strong indicators of project root)
	'package-lock.json', // npm
	'yarn.lock', // Yarn
	'pnpm-lock.yaml', // pnpm
	'bun.lockb', // Bun
	'bun.lock', // Bun (text format)
	'deno.lock', // Deno
	'deno.json', // Deno config
	'deno.jsonc', // Deno config (with comments)
	// Node.js/JavaScript project files
	'package.json', // Node.js project
	'lerna.json', // Lerna monorepo
	'nx.json', // Nx monorepo
	'turbo.json', // Turborepo
	'rush.json', // Rush monorepo
	'pnpm-workspace.yaml', // pnpm workspace
	// Rust project files
	'Cargo.toml', // Rust project
	'Cargo.lock', // Rust lock file
	// Go project files
	'go.mod', // Go project
	'go.sum', // Go checksum file
	'go.work', // Go workspace
	// Python project files
	'pyproject.toml', // Python project (modern)
	'setup.py', // Python project (legacy)
	'setup.cfg', // Python setup config
	'poetry.lock', // Poetry lock file
	'Pipfile', // Pipenv
	'Pipfile.lock', // Pipenv lock file
	'uv.lock', // uv lock file
	// Ruby project files
	'Gemfile', // Ruby project
	'Gemfile.lock', // Ruby lock file
	// PHP project files
	'composer.json', // PHP project
	'composer.lock', // PHP lock file
	// Java/JVM project files
	'build.gradle', // Gradle (Java/Kotlin)
	'build.gradle.kts', // Gradle Kotlin DSL
	'settings.gradle', // Gradle settings
	'settings.gradle.kts', // Gradle settings (Kotlin)
	'pom.xml', // Maven (Java)
	'build.sbt', // sbt (Scala)
	'project.clj', // Leiningen (Clojure)
	'deps.edn', // Clojure deps
	// Elixir/Erlang project files
	'mix.exs', // Elixir project
	'rebar.config', // Erlang rebar
	// Other language project files
	'pubspec.yaml', // Dart/Flutter project
	'Package.swift', // Swift package
	'CMakeLists.txt', // CMake project
	'Makefile', // Generic project indicator
	'meson.build', // Meson build system
	'BUILD.bazel', // Bazel build
	'WORKSPACE', // Bazel workspace
	'flake.nix', // Nix flake
	'shell.nix', // Nix shell
	'default.nix', // Nix expression
	// Container/deployment files (typically at project root)
	'Dockerfile', // Docker
	'docker-compose.yml', // Docker Compose
	'docker-compose.yaml', // Docker Compose
	'Containerfile', // Podman/OCI container
	'kubernetes.yml', // Kubernetes manifests
	'kubernetes.yaml', // Kubernetes manifests
	'helm/Chart.yaml' // Helm chart
] as const;

/**
 * Other project markers (only checked if no TaskGraph markers found)
 * Includes generic task files that could belong to any task runner/build system
 */
export const OTHER_PROJECT_MARKERS = [
	'tasks.json', // Generic tasks file (NOT TaskGraph-specific)
	...PROJECT_BOUNDARY_MARKERS, // Include all boundary markers
	'requirements.txt' // Python requirements (weaker indicator, keep separate)
] as const;

/**
 * All project markers combined (for backward compatibility)
 * @deprecated Use TASKGRAPH_PROJECT_MARKERS and OTHER_PROJECT_MARKERS separately
 */
export const PROJECT_MARKERS = [
	...TASKGRAPH_PROJECT_MARKERS,
	...OTHER_PROJECT_MARKERS
] as const;
