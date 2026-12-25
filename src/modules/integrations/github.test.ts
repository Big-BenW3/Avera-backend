/**
 * Buildspace API module: src/modules/integrations/github.test.ts
 * Unit tests for GitHub repo parsing, repo path guarding, token encryption, and repo verification.
 * No live database or network: fetch is mocked where needed.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptToken, encryptToken } from "../../lib/crypto.js";
import {
  encodeRepoPath,
  guardRepoPath,
  isSafeRepoPath,
  parseGithubRepo,
  verifyRepo,
} from "./github.js";

const SECRET = "a-long-server-secret-that-exceeds-thirty-two-characters";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("parseGithubRepo", () => {
  it("parses a plain repo URL", () => {
    expect(parseGithubRepo("https://github.com/avera/app")).toEqual({
      owner: "avera",
      repo: "app",
      externalId: "avera/app",
    });
  });
  it("strips a .git suffix", () => {
    expect(parseGithubRepo("https://github.com/avera/app.git")?.externalId).toBe("avera/app");
  });
  it("accepts a trailing slash", () => {
    expect(parseGithubRepo("https://github.com/avera/app/")?.externalId).toBe("avera/app");
    expect(parseGithubRepo("https://github.com/avera/app.git/")?.externalId).toBe("avera/app");
  });
  it("rejects non-GitHub hosts", () => {
    expect(parseGithubRepo("https://gitlab.com/avera/app")).toBeNull();
    expect(parseGithubRepo("https://github.com.evil.example/avera/app")).toBeNull();
  });
  it("rejects http, ssh, and malformed URLs", () => {
    expect(parseGithubRepo("http://github.com/avera/app")).toBeNull();
    expect(parseGithubRepo("git@github.com:avera/app.git")).toBeNull();
    expect(parseGithubRepo("not a url")).toBeNull();
    expect(parseGithubRepo("")).toBeNull();
  });
  it("rejects missing or extra path segments", () => {
    expect(parseGithubRepo("https://github.com/avera")).toBeNull();
    expect(parseGithubRepo("https://github.com/")).toBeNull();
    expect(parseGithubRepo("https://github.com/avera/app/issues")).toBeNull();
  });
  it("rejects traversal and illegal names", () => {
    expect(parseGithubRepo("https://github.com/../app")).toBeNull();
    expect(parseGithubRepo("https://github.com/avera/..")).toBeNull();
    expect(parseGithubRepo("https://github.com/av era/app")).toBeNull();
    expect(parseGithubRepo("https://github.com/avera/.git")).toBeNull();
  });
});

describe("guardRepoPath", () => {
  it("accepts empty and nested relative paths", () => {
    expect(guardRepoPath("")).toBe("");
    expect(guardRepoPath("src/index.ts")).toBe("src/index.ts");
    expect(isSafeRepoPath("README.md")).toBe(true);
  });
  it("rejects .. segments anywhere", () => {
    expect(guardRepoPath("../secret")).toBeNull();
    expect(guardRepoPath("src/../secret")).toBeNull();
    expect(guardRepoPath("..")).toBeNull();
  });
  it("rejects absolute paths, backslashes, and NUL bytes", () => {
    expect(guardRepoPath("/etc/passwd")).toBeNull();
    expect(guardRepoPath("src\\index.ts")).toBeNull();
    expect(guardRepoPath("a\0b")).toBeNull();
  });
  it("encodes each segment for the contents API", () => {
    expect(encodeRepoPath("my dir/my file.ts")).toBe("my%20dir/my%20file.ts");
    expect(encodeRepoPath("")).toBe("");
  });
});

describe("token encryption", () => {
  it("round-trips a token", () => {
    const sealed = encryptToken("ghp_exampletoken", SECRET);
    expect(sealed).not.toContain("ghp_exampletoken");
    expect(sealed.split(".")).toHaveLength(3);
    expect(decryptToken(sealed, SECRET)).toBe("ghp_exampletoken");
  });
  it("returns null with the wrong secret", () => {
    const sealed = encryptToken("ghp_exampletoken", SECRET);
    expect(decryptToken(sealed, "a-different-server-secret-that-is-also-long-enough")).toBeNull();
  });
  it("returns null for malformed ciphertext", () => {
    expect(decryptToken("not-a-ciphertext", SECRET)).toBeNull();
    expect(decryptToken("", SECRET)).toBeNull();
    expect(decryptToken("a.b.c", SECRET)).toBeNull();
  });
});

describe("verifyRepo (mocked fetch)", () => {
  function mockFetch(status: number, body: unknown) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        status,
        json: async () => body,
      })),
    );
  }

  it("reports the default branch on 200", async () => {
    mockFetch(200, { default_branch: "develop" });
    await expect(verifyRepo("avera", "app")).resolves.toEqual({
      outcome: "ok",
      defaultBranch: "develop",
    });
  });
  it("treats 401 with a token as a rejected token", async () => {
    mockFetch(401, { message: "Bad credentials" });
    await expect(verifyRepo("avera", "app", "bad-token")).resolves.toEqual({
      outcome: "token_rejected",
    });
  });
  it("treats 404 as not found", async () => {
    mockFetch(404, { message: "Not Found" });
    await expect(verifyRepo("avera", "app")).resolves.toEqual({ outcome: "not_found" });
  });
  it("continues unverified on network failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    await expect(verifyRepo("avera", "app")).resolves.toEqual({ outcome: "unverified" });
  });
  it("sends the token only as an Authorization header", async () => {
    const fetchMock = vi.fn(async (_url: string, init: { headers: Record<string, string> }) => ({
      status: 200,
      json: async () => ({ default_branch: "main" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    await verifyRepo("avera", "app", "ghp_exampletoken");
    const headers = fetchMock.mock.calls[0]![1].headers;
    expect(headers.Authorization).toBe("Bearer ghp_exampletoken");
    expect(headers["User-Agent"]).toBe("avera-api");
  });
});
