/**
 * Buildspace API module: src/modules/integrations/routes.ts
 * Defines safe boundaries for Figma, GitHub, and future provider connections without browser-side secrets.
 */

import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { designLinks, integrationConnections } from "../../db/schema.js";
import { decryptToken, encryptToken } from "../../lib/crypto.js";
import { requireAuth, currentUserId } from "../../middleware/auth.js";
import { webhookRateLimit } from "../../middleware/rate-limit.js";
import type { AppEnv } from "../../types.js";
import { canAccess, resolveSpaceAccess } from "../spaces/access.js";
import {
  contentsUrl,
  githubFetch,
  guardRepoPath,
  parseExternalId,
  parseGithubRepo,
  verifyRepo,
} from "./github.js";

export { guardRepoPath, parseGithubRepo } from "./github.js";

const figmaLinkInput = z.object({
  externalFileId: z.string().trim().min(1).max(255),
  url: z.string().url(),
  title: z.string().trim().min(1).max(180),
});

const githubConnectInput = z.object({
  repoUrl: z.string().trim().min(1).max(500),
  branch: z.string().trim().max(255).optional(),
  token: z.string().max(1000).optional(),
});

const codeFilePutInput = z.object({
  path: z.string().min(1).max(1000),
  content: z.string().max(262144),
  message: z.string().trim().min(1).max(200),
  branch: z.string().trim().max(255).optional(),
  sha: z.string().trim().max(255).optional(),
});

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 502 | 503;

const TOKEN_REJECTED_MESSAGE = "GitHub rejected the token. Check that it can read this repo.";
const TOKEN_REQUIRED_MESSAGE =
  "Reconnect the repo with a token that has contents write access.";
const MAX_FILE_BYTES = 262144;

function errorResponse(
  context: {
    json: (body: unknown, status?: number) => Response;
    get(name: "requestId"): string;
  },
  code: string,
  message: string,
  status: ErrorStatus,
) {
  return context.json({ error: { code, message, requestId: context.get("requestId") } }, status);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function metadataOf(row: { metadata: unknown } | null | undefined): Record<string, unknown> {
  const meta = asRecord(row?.metadata);
  return meta ?? {};
}

function metaString(metadata: Record<string, unknown>, key: string): string | null {
  const value = metadata[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function stripSecret<T extends { secretCiphertext?: string | null }>(row: T) {
  const { secretCiphertext: _secret, ...safe } = row as T & { secretCiphertext?: string | null };
  return safe;
}

type Db = AppEnv["Variables"]["database"]["db"];

async function findGithubConnection(db: Db, spaceId: string) {
  const rows = await db
    .select()
    .from(integrationConnections)
    .where(
      and(
        eq(integrationConnections.spaceId, spaceId),
        eq(integrationConnections.provider, "github"),
      ),
    )
    .orderBy(desc(integrationConnections.updatedAt))
    .limit(1);
  return rows[0] ?? null;
}

function storedToken(
  row: { secretCiphertext?: string | null } | null,
  jwtSecret: string,
): string | null {
  if (!row?.secretCiphertext) return null;
  return decryptToken(row.secretCiphertext, jwtSecret);
}

/** Read a query param once via the URL API so encoded traversal stays encoded. */
function queryParam(context: { req: { url: string; query(name: string): string | undefined } }, name: string): string {
  try {
    return new URL(context.req.url).searchParams.get(name) ?? "";
  } catch {
    return context.req.query(name) ?? "";
  }
}

function mapTreeItem(entry: Record<string, unknown>) {
  const isDir = entry.type === "dir";
  return {
    name: typeof entry.name === "string" ? entry.name : "",
    path: typeof entry.path === "string" ? entry.path : "",
    type: isDir ? ("dir" as const) : ("file" as const),
    size: isDir ? null : typeof entry.size === "number" ? entry.size : null,
    sha: typeof entry.sha === "string" ? entry.sha : null,
  };
}

export function integrationRoutes() {
  const app = new Hono<AppEnv>();
  // Space-scoped integration endpoints require a signed-in user.
  // The GitHub webhook below stays public (GitHub cannot present a session cookie).
  app.use("/spaces/*", requireAuth);

  // List the connected third-party integrations for a Space.
  app.get("/spaces/:slug/integrations", async (context) => {
    const access = await resolveSpaceAccess(
      context.get("database"),
      context.req.param("slug"),
      currentUserId(context),
    );
    if (!canAccess(access, currentUserId(context), "integrations:view"))
      return context.json(
        {
          error: {
            code: "FORBIDDEN",
            message: "Integration access is required.",
            requestId: context.get("requestId"),
          },
        },
        403,
      );
    const items = await context
      .get("database")
      .db.select()
      .from(integrationConnections)
      .where(eq(integrationConnections.spaceId, access!.spaceId));
    return context.json({ items: items.map(({ secretCiphertext: _secret, ...safe }) => safe) });
  });

  // Connect (or update) the GitHub repository for a Space.
  app.post("/spaces/:slug/integrations/github/connect", async (context) => {
    const access = await resolveSpaceAccess(
      context.get("database"),
      context.req.param("slug"),
      currentUserId(context),
    );
    if (!canAccess(access, currentUserId(context), "integrations:edit"))
      return errorResponse(context, "FORBIDDEN", "Integration edit access is required.", 403);
    const parsed = githubConnectInput.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success)
      return errorResponse(
        context,
        "VALIDATION_ERROR",
        "GitHub connection details are invalid.",
        400,
      );
    const repoRef = parseGithubRepo(parsed.data.repoUrl);
    if (!repoRef)
      return errorResponse(
        context,
        "VALIDATION_ERROR",
        "Repository URL must look like https://github.com/owner/repo.",
        400,
      );
    const token = parsed.data.token?.trim() ? parsed.data.token.trim() : undefined;
    const verification = await verifyRepo(repoRef.owner, repoRef.repo, token);
    if (verification.outcome === "token_rejected")
      return errorResponse(context, "VALIDATION_ERROR", TOKEN_REJECTED_MESSAGE, 400);
    if (verification.outcome === "not_found")
      return errorResponse(
        context,
        "VALIDATION_ERROR",
        "Repository not found on GitHub. Check the owner and repo name, and that the token can see private repos.",
        400,
      );
    const defaultBranch =
      verification.outcome === "ok" ? verification.defaultBranch : null;
    const verified = verification.outcome === "ok";

    const db = context.get("database").db;
    const existingRows = await db
      .select()
      .from(integrationConnections)
      .where(
        and(
          eq(integrationConnections.spaceId, access!.spaceId),
          eq(integrationConnections.provider, "github"),
          eq(integrationConnections.externalId, repoRef.externalId),
        ),
      )
      .limit(1);
    const existing = existingRows[0] ?? null;
    const existingMeta = metadataOf(existing);
    const metadata = {
      ...existingMeta,
      repoUrl: `https://github.com/${repoRef.owner}/${repoRef.repo}`,
      branch: parsed.data.branch || defaultBranch || "main",
      defaultBranch: defaultBranch ?? parsed.data.branch ?? "main",
      verified,
    };
    const secretCiphertext = token
      ? encryptToken(token, context.get("config").AUTH_JWT_SECRET)
      : null;
    const [connection] = await db
      .insert(integrationConnections)
      .values({
        spaceId: access!.spaceId,
        provider: "github",
        externalId: repoRef.externalId,
        metadata,
        secretCiphertext,
      })
      .onConflictDoUpdate({
        target: [
          integrationConnections.spaceId,
          integrationConnections.provider,
          integrationConnections.externalId,
        ],
        set: {
          metadata,
          ...(secretCiphertext ? { secretCiphertext } : {}),
          updatedAt: new Date(),
        },
      })
      .returning();
    return context.json({ connection: stripSecret(connection!) }, existing ? 200 : 201);
  });

  // Read the GitHub connection for a Space (secret stripped).
  app.get("/spaces/:slug/integrations/github", async (context) => {
    const access = await resolveSpaceAccess(
      context.get("database"),
      context.req.param("slug"),
      currentUserId(context),
    );
    if (!canAccess(access, currentUserId(context), "integrations:view"))
      return errorResponse(context, "FORBIDDEN", "Integration access is required.", 403);
    const connection = await findGithubConnection(context.get("database").db, access!.spaceId);
    return context.json({ connection: connection ? stripSecret(connection) : null });
  });

  // Disconnect GitHub from a Space.
  app.delete("/spaces/:slug/integrations/github", async (context) => {
    const access = await resolveSpaceAccess(
      context.get("database"),
      context.req.param("slug"),
      currentUserId(context),
    );
    if (!canAccess(access, currentUserId(context), "integrations:edit"))
      return errorResponse(context, "FORBIDDEN", "Integration edit access is required.", 403);
    await context
      .get("database")
      .db.delete(integrationConnections)
      .where(
        and(
          eq(integrationConnections.spaceId, access!.spaceId),
          eq(integrationConnections.provider, "github"),
        ),
      );
    return context.json({ deleted: true });
  });

  // List a directory in the connected repository.
  app.get("/spaces/:slug/code/tree", async (context) => {
    const access = await resolveSpaceAccess(
      context.get("database"),
      context.req.param("slug"),
      currentUserId(context),
    );
    if (!canAccess(access, currentUserId(context), "integrations:view"))
      return errorResponse(context, "FORBIDDEN", "Integration access is required.", 403);
    const connection = await findGithubConnection(context.get("database").db, access!.spaceId);
    if (!connection)
      return errorResponse(context, "GITHUB_NOT_CONNECTED", "No GitHub repository is connected to this Space.", 404);
    const repoRef = parseExternalId(connection.externalId);
    if (!repoRef)
      return errorResponse(context, "GITHUB_NOT_CONNECTED", "No GitHub repository is connected to this Space.", 404);
    const path = queryParam(context, "path");
    const guarded = guardRepoPath(path);
    if (guarded === null)
      return errorResponse(context, "VALIDATION_ERROR", "Path is invalid.", 400);
    const metadata = metadataOf(connection);
    const ref = queryParam(context, "ref") || metaString(metadata, "branch") || "main";
    const token = storedToken(connection, context.get("config").AUTH_JWT_SECRET);
    let result;
    try {
      result = await githubFetch(contentsUrl(repoRef.owner, repoRef.repo, guarded, ref), { token });
    } catch {
      return errorResponse(context, "GITHUB_ERROR", "GitHub could not be reached.", 502);
    }
    if (result.status === 404)
      return errorResponse(context, "NOT_FOUND", "Path not found on GitHub.", 404);
    if ((result.status === 401 || result.status === 403) && token)
      return errorResponse(context, "VALIDATION_ERROR", TOKEN_REJECTED_MESSAGE, 400);
    if (result.status < 200 || result.status >= 300)
      return errorResponse(context, "GITHUB_ERROR", "GitHub could not list this path.", 502);
    const items = Array.isArray(result.body)
      ? result.body
          .map((entry) => asRecord(entry))
          .filter((entry): entry is Record<string, unknown> => entry !== null)
          .map(mapTreeItem)
      : asRecord(result.body)
        ? [mapTreeItem(asRecord(result.body)!)]
        : [];
    return context.json({ items, path: guarded });
  });

  // Read a single text file from the connected repository.
  app.get("/spaces/:slug/code/file", async (context) => {
    const access = await resolveSpaceAccess(
      context.get("database"),
      context.req.param("slug"),
      currentUserId(context),
    );
    if (!canAccess(access, currentUserId(context), "integrations:view"))
      return errorResponse(context, "FORBIDDEN", "Integration access is required.", 403);
    const connection = await findGithubConnection(context.get("database").db, access!.spaceId);
    if (!connection)
      return errorResponse(context, "GITHUB_NOT_CONNECTED", "No GitHub repository is connected to this Space.", 404);
    const repoRef = parseExternalId(connection.externalId);
    if (!repoRef)
      return errorResponse(context, "GITHUB_NOT_CONNECTED", "No GitHub repository is connected to this Space.", 404);
    const path = queryParam(context, "path");
    if (!path)
      return errorResponse(context, "VALIDATION_ERROR", "A file path is required.", 400);
    const guarded = guardRepoPath(path);
    if (guarded === null || guarded === "")
      return errorResponse(context, "VALIDATION_ERROR", "Path is invalid.", 400);
    const metadata = metadataOf(connection);
    const ref = queryParam(context, "ref") || metaString(metadata, "branch") || "main";
    const token = storedToken(connection, context.get("config").AUTH_JWT_SECRET);
    let result;
    try {
      result = await githubFetch(contentsUrl(repoRef.owner, repoRef.repo, guarded, ref), { token });
    } catch {
      return errorResponse(context, "GITHUB_ERROR", "GitHub could not be reached.", 502);
    }
    if (result.status === 404)
      return errorResponse(context, "NOT_FOUND", "File not found on GitHub.", 404);
    if ((result.status === 401 || result.status === 403) && token)
      return errorResponse(context, "VALIDATION_ERROR", TOKEN_REJECTED_MESSAGE, 400);
    if (result.status < 200 || result.status >= 300)
      return errorResponse(context, "GITHUB_ERROR", "GitHub could not read this file.", 502);
    const file = asRecord(result.body);
    if (!file || Array.isArray(result.body))
      return errorResponse(context, "VALIDATION_ERROR", "Path is a directory, not a file.", 400);
    const size = typeof file.size === "number" ? file.size : null;
    if (size !== null && size > MAX_FILE_BYTES)
      return errorResponse(context, "FILE_TOO_LARGE", "File is too large to open here.", 400);
    if (file.encoding !== "base64" || typeof file.content !== "string")
      return errorResponse(context, "BINARY_FILE", "File content is not available as text.", 400);
    const bytes = Buffer.from(file.content.replace(/\s+/g, ""), "base64");
    if (bytes.includes(0))
      return errorResponse(context, "BINARY_FILE", "File is binary and cannot be opened as text.", 400);
    const content = bytes.toString("utf8");
    if (content.includes("\0"))
      return errorResponse(context, "BINARY_FILE", "File is binary and cannot be opened as text.", 400);
    return context.json({
      path: guarded,
      sha: typeof file.sha === "string" ? file.sha : null,
      size,
      content,
    });
  });

  // Create or update a text file in the connected repository via a GitHub commit.
  app.put("/spaces/:slug/code/file", async (context) => {
    const access = await resolveSpaceAccess(
      context.get("database"),
      context.req.param("slug"),
      currentUserId(context),
    );
    if (!canAccess(access, currentUserId(context), "integrations:edit"))
      return errorResponse(context, "FORBIDDEN", "Integration edit access is required.", 403);
    const parsed = codeFilePutInput.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success)
      return errorResponse(context, "VALIDATION_ERROR", "File details are invalid.", 400);
    const guarded = guardRepoPath(parsed.data.path);
    if (guarded === null || guarded === "")
      return errorResponse(context, "VALIDATION_ERROR", "Path is invalid.", 400);
    const db = context.get("database").db;
    const connection = await findGithubConnection(db, access!.spaceId);
    if (!connection)
      return errorResponse(context, "GITHUB_NOT_CONNECTED", "No GitHub repository is connected to this Space.", 404);
    const repoRef = parseExternalId(connection.externalId);
    if (!repoRef)
      return errorResponse(context, "GITHUB_NOT_CONNECTED", "No GitHub repository is connected to this Space.", 404);
    const token = storedToken(connection, context.get("config").AUTH_JWT_SECRET);
    if (!token)
      return errorResponse(context, "GITHUB_TOKEN_REQUIRED", TOKEN_REQUIRED_MESSAGE, 400);
    const metadata = metadataOf(connection);
    const branch =
      parsed.data.branch || metaString(metadata, "branch") || metaString(metadata, "defaultBranch") || "main";

    let sha = parsed.data.sha;
    if (!sha) {
      try {
        const existing = await githubFetch(contentsUrl(repoRef.owner, repoRef.repo, guarded, branch), {
          token,
        });
        if (existing.status === 401 || existing.status === 403)
          return errorResponse(context, "GITHUB_TOKEN_REQUIRED", TOKEN_REQUIRED_MESSAGE, 400);
        const existingFile = asRecord(existing.body);
        if (existing.status >= 200 && existing.status < 300 && typeof existingFile?.sha === "string") {
          sha = existingFile.sha;
        }
      } catch {
        // Treat a lookup failure like a new file; the PUT below reports a real error.
      }
    }

    let result;
    try {
      result = await githubFetch(contentsUrl(repoRef.owner, repoRef.repo, guarded), {
        token,
        method: "PUT",
        body: {
          message: parsed.data.message,
          content: Buffer.from(parsed.data.content, "utf8").toString("base64"),
          branch,
          ...(sha ? { sha } : {}),
        },
      });
    } catch {
      return errorResponse(context, "GITHUB_ERROR", "GitHub could not be reached.", 502);
    }
    if (result.status === 401 || result.status === 403)
      return errorResponse(context, "GITHUB_TOKEN_REQUIRED", TOKEN_REQUIRED_MESSAGE, 400);
    if (result.status === 409 || result.status === 422)
      return errorResponse(
        context,
        "GITHUB_CONFLICT",
        "GitHub could not save this file. The branch may have changed, so refresh and try again.",
        409,
      );
    if (result.status < 200 || result.status >= 300)
      return errorResponse(context, "GITHUB_ERROR", "GitHub could not save this file.", 502);
    const body = asRecord(result.body);
    const commit = asRecord(body?.commit);
    const commitSha = typeof commit?.sha === "string" ? commit.sha : null;
    const commitUrl = typeof commit?.html_url === "string" ? commit.html_url : null;
    await db
      .update(integrationConnections)
      .set({
        metadata: { ...metadata, lastCommitAt: new Date().toISOString() },
        updatedAt: new Date(),
      })
      .where(eq(integrationConnections.id, connection.id));
    return context.json({ path: guarded, commit: { sha: commitSha, url: commitUrl } });
  });

  // List the design links for a Space.
  app.get("/spaces/:slug/design-links", async (context) => {
    const access = await resolveSpaceAccess(
      context.get("database"),
      context.req.param("slug"),
      currentUserId(context),
    );
    if (!canAccess(access, currentUserId(context), "design:view"))
      return context.json(
        {
          error: {
            code: "FORBIDDEN",
            message: "Design access is required.",
            requestId: context.get("requestId"),
          },
        },
        403,
      );
    return context.json({
      items: await context
        .get("database")
        .db.select()
        .from(designLinks)
        .where(eq(designLinks.spaceId, access!.spaceId)),
    });
  });
  // Add a design link and tell the AI indexer to pick it up.
  app.post("/spaces/:slug/design-links", async (context) => {
    const parsed = figmaLinkInput.safeParse(await context.req.json());
    const access = await resolveSpaceAccess(
      context.get("database"),
      context.req.param("slug"),
      currentUserId(context),
    );
    if (!canAccess(access, currentUserId(context), "design:edit"))
      return context.json(
        {
          error: {
            code: "FORBIDDEN",
            message: "Design access is required.",
            requestId: context.get("requestId"),
          },
        },
        403,
      );
    if (!parsed.success)
      return context.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Design link is invalid.",
            requestId: context.get("requestId"),
          },
        },
        400,
      );
    const [link] = await context
      .get("database")
      .db.insert(designLinks)
      .values({ spaceId: access!.spaceId, provider: "figma", ...parsed.data })
      .returning();
    return context.json({ link }, 201);
  });
  // Accept signed GitHub webhook payloads. Public by design: verified via HMAC,
  // never via session cookie. Rate-limited to blunt replay floods.
  app.post("/integrations/github/webhook", webhookRateLimit(), async (context) => {
    const secret = context.get("config").GITHUB_CLIENT_SECRET;
    if (!secret)
      return context.json(
        {
          error: {
            code: "WEBHOOK_UNCONFIGURED",
            message: "GitHub webhook secret is not configured.",
            requestId: context.get("requestId"),
          },
        },
        503,
      );
    const signature = context.req.header("x-hub-signature-256");
    if (!signature)
      return context.json(
        {
          error: {
            code: "WEBHOOK_SIGNATURE_REQUIRED",
            message: "A GitHub webhook signature is required.",
            requestId: context.get("requestId"),
          },
        },
        401,
      );
    const raw = await context.req.text();
    const expected = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b))
      return context.json(
        {
          error: {
            code: "WEBHOOK_SIGNATURE_INVALID",
            message: "GitHub webhook signature is invalid.",
            requestId: context.get("requestId"),
          },
        },
        401,
      );
    // Best effort bookkeeping: record the push on the matching connection.
    // A parse or DB failure here must never fail the webhook itself.
    try {
      const payload = JSON.parse(raw) as {
        repository?: { full_name?: unknown };
        ref?: unknown;
      };
      const fullName =
        typeof payload?.repository?.full_name === "string" ? payload.repository.full_name : null;
      if (fullName) {
        const db = context.get("database").db;
        const rows = await db
          .select()
          .from(integrationConnections)
          .where(eq(integrationConnections.provider, "github"));
        const match = rows.find(
          (row) => row.externalId.toLowerCase() === fullName.toLowerCase(),
        );
        if (match) {
          const ref = typeof payload.ref === "string" && payload.ref.length > 0 ? payload.ref : null;
          await db
            .update(integrationConnections)
            .set({
              metadata: {
                ...metadataOf(match),
                lastPushAt: new Date().toISOString(),
                ...(ref ? { lastRef: ref } : {}),
              },
              updatedAt: new Date(),
            })
            .where(eq(integrationConnections.id, match.id));
        }
      }
    } catch {
      // Ignore malformed payloads and DB errors: the webhook is already verified.
    }
    return context.json({ accepted: true }, 202);
  });
  return app;
}
