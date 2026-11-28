import { describe, expect, it } from "vitest";
import {
  classifyDatabaseTarget,
  type DatabaseTargetClassification,
} from "../scripts/database-target";

const cases: Array<
  [string, string | undefined, DatabaseTargetClassification]
> = [
  [
    "local PostgreSQL hostname with default port",
    "postgresql://localhost/growth",
    "approved_local_growth",
  ],
  [
    "local IPv4 loopback",
    "postgres://127.0.0.1:5432/growth",
    "approved_local_growth",
  ],
  [
    "local IPv6 loopback",
    "postgresql://[::1]:5432/growth",
    "approved_local_growth",
  ],
  [
    "local nonstandard port",
    "postgresql://localhost:5433/growth",
    "REFUSED",
  ],
  [
    "Supabase project host",
    "postgresql://db.project.supabase.co:5432/growth",
    "approved_supabase_growth",
  ],
  [
    "Supabase pooler host",
    "postgresql://aws-0-region.pooler.supabase.com:6543/growth",
    "approved_supabase_growth",
  ],
  [
    "non-Supabase remote host",
    "postgresql://db.example.net:5432/growth",
    "REFUSED",
  ],
  [
    "Supabase-looking suffix on an unapproved domain",
    "postgresql://supabase.com.example.net:5432/growth",
    "REFUSED",
  ],
  [
    "wrong database",
    "postgresql://localhost:5432/postgres",
    "REFUSED",
  ],
  [
    "wrong scheme",
    "mysql://localhost:3306/growth",
    "REFUSED",
  ],
  ["missing URL", undefined, "REFUSED"],
  ["malformed URL", "not-a-database-url", "REFUSED"],
];

describe("classifyDatabaseTarget", () => {
  for (const [name, raw, expected] of cases) {
    it(name, () => {
      expect(classifyDatabaseTarget(raw)).toBe(expected);
    });
  }

  it("refuses a noncanonical database path", () => {
    expect(classifyDatabaseTarget("postgresql://localhost:5432//growth")).toBe(
      "REFUSED",
    );
  });
});
