export type DatabaseTargetClassification =
  | "approved_local_growth"
  | "approved_supabase_growth"
  | "REFUSED";

const POSTGRES_PROTOCOLS = new Set(["postgres:", "postgresql:"]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function classifyDatabaseTarget(
  raw: string | undefined,
): DatabaseTargetClassification {
  if (!raw) return "REFUSED";

  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return "REFUSED";
  }

  const host = target.hostname.toLowerCase();
  const database = target.pathname;
  const localPostgres =
    LOCAL_HOSTS.has(host) && (target.port === "" || target.port === "5432");
  const supabasePostgres =
    host.endsWith(".supabase.com") || host.endsWith(".supabase.co");

  if (
    !POSTGRES_PROTOCOLS.has(target.protocol) ||
    database !== "/growth" ||
    (!localPostgres && !supabasePostgres)
  ) {
    return "REFUSED";
  }

  return localPostgres ? "approved_local_growth" : "approved_supabase_growth";
}
