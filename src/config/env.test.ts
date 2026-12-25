/**
 * Buildspace API module: src/config/env.test.ts
 * Unit tests for production hardening in loadConfig.
 */

import { describe, expect, it } from "vitest";
import { loadConfig } from "./env.js";

function baseEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "development",
    DATABASE_URL: "postgresql://user:pass@localhost:5432/db",
    REDIS_URL: "redis://localhost:6379",
    AUTH_JWT_SECRET: "a-long-server-secret-that-exceeds-thirty-two-characters",
    ...overrides,
  } as NodeJS.ProcessEnv;
}

describe("loadConfig production hardening", () => {
  it("throws in production when secure cookies are off", () => {
    expect(() =>
      loadConfig(
        baseEnv({
          NODE_ENV: "production",
          AUTH_SECURE_COOKIES: "false",
          WEB_ORIGIN: "https://app.example.com",
        }),
      ),
    ).toThrow(/AUTH_SECURE_COOKIES/);
  });
  it("throws in production for a wildcard web origin", () => {
    expect(() =>
      loadConfig(
        baseEnv({
          NODE_ENV: "production",
          AUTH_SECURE_COOKIES: "true",
          WEB_ORIGIN: "https://*.example.com",
        }),
      ),
    ).toThrow(/WEB_ORIGIN/);
  });
  it("throws in production for a plain http web origin", () => {
    expect(() =>
      loadConfig(
        baseEnv({
          NODE_ENV: "production",
          AUTH_SECURE_COOKIES: "true",
          WEB_ORIGIN: "http://app.example.com",
        }),
      ),
    ).toThrow(/WEB_ORIGIN/);
  });
  it("accepts a hardened production config", () => {
    const config = loadConfig(
      baseEnv({
        NODE_ENV: "production",
        AUTH_SECURE_COOKIES: "true",
        WEB_ORIGIN: "https://app.example.com,https://admin.example.com",
      }),
    );
    expect(config.NODE_ENV).toBe("production");
    expect(config.AUTH_SECURE_COOKIES).toBe(true);
    expect(config.WEB_ORIGIN).toEqual(["https://app.example.com", "https://admin.example.com"]);
  });
  it("allows insecure local development settings", () => {
    const config = loadConfig(baseEnv({ NODE_ENV: "development" }));
    expect(config.AUTH_SECURE_COOKIES).toBe(false);
    expect(config.WEB_ORIGIN).toEqual(["http://localhost:3000"]);
  });
});
