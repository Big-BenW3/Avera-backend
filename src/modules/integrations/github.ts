/**
 * Buildspace API module: src/modules/integrations/github.ts
 * Pure helpers for GitHub repo URLs, repo-relative paths, and GitHub API calls.
 * Tokens are only ever taken from the decrypted stored secret, never from clients.
 */

export type GithubRepoRef = {
  owner: string;
  repo: string;
  externalId: string;
};

const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

/** Parse https://github.com/owner/repo with optional .git suffix and trailing slash. */
export function parseGithubRepo(input: string): GithubRepoRef | null {
  if (typeof input !== "string") return null;
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com") return null;
  if (url.search || url.hash) return null;
  const parts = url.pathname.split("/").filter((part) => part.length > 0);
  if (parts.length !== 2) return null;
  const owner = parts[0]!;
  let repo = parts[1]!;
  if (repo.endsWith(".git")) repo = repo.slice(0, -4);
  if (!NAME_PATTERN.test(owner) || !NAME_PATTERN.test(repo)) return null;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;
  if (!repo) return null;
  return { owner, repo, externalId: `${owner}/${repo}` };
}

/** Split a stored externalId ("owner/repo") back into its parts. */
export function parseExternalId(externalId: string): GithubRepoRef | null {
  const parts = externalId.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts as [string, string];
  if (!NAME_PATTERN.test(owner) || !NAME_PATTERN.test(repo)) return null;
  return { owner, repo, externalId };
}

/**
 * Guard a repo-relative path. Returns the path unchanged when safe, or null.
 * Rejects NUL bytes, backslashes, absolute paths, and ".." segments.
 */
export function guardRepoPath(input: string): string | null {
  if (typeof input !== "string") return null;
  if (input.includes("\0")) return null;
  if (input.includes("\\")) return null;
  if (input.startsWith("/")) return null;
  const segments = input.split("/");
  if (segments.some((segment) => segment === "..")) return null;
  return input;
}

/** Alias kept for readability at call sites that think in validation terms. */
export const validateRepoPath = guardRepoPath;

/** Boolean form of guardRepoPath. */
export function isSafeRepoPath(input: string): boolean {
  return guardRepoPath(input) !== null;
}

/** Encode each path segment for the GitHub contents API. Empty path stays empty. */
export function encodeRepoPath(path: string): string {
  if (!path) return "";
  return path
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export type GithubFetchResult = {
  status: number;
  body: unknown;
};

function githubHeaders(token?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "avera-api",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/** GET a GitHub API URL with an 8 second timeout. Throws on network error or timeout. */
export async function githubFetch(
  url: string,
  init: { token?: string | null; method?: string; body?: unknown } = {},
): Promise<GithubFetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url, {
      method: init.method ?? "GET",
      headers: {
        ...githubHeaders(init.token),
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: controller.signal,
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

export type VerifyRepoResult =
  | { outcome: "ok"; defaultBranch: string | null }
  | { outcome: "token_rejected" }
  | { outcome: "not_found" }
  | { outcome: "unverified" };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Verify a repo exists on GitHub, optionally authenticated with a caller token. */
export async function verifyRepo(
  owner: string,
  repo: string,
  token?: string | null,
): Promise<VerifyRepoResult> {
  let result: GithubFetchResult;
  try {
    result = await githubFetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      { token },
    );
  } catch {
    return { outcome: "unverified" };
  }
  if (result.status === 200) {
    const body = asRecord(result.body);
    const branch = body?.default_branch;
    return {
      outcome: "ok",
      defaultBranch: typeof branch === "string" && branch.length > 0 ? branch : null,
    };
  }
  if ((result.status === 401 || result.status === 403) && token) {
    return { outcome: "token_rejected" };
  }
  if (result.status === 404) return { outcome: "not_found" };
  return { outcome: "unverified" };
}

/** Build the contents API URL for a path and ref. */
export function contentsUrl(owner: string, repo: string, path: string, ref?: string | null): string {
  const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents`;
  const encoded = encodeRepoPath(path);
  const url = encoded ? `${base}/${encoded}` : base;
  return ref ? `${url}?ref=${encodeURIComponent(ref)}` : url;
}
