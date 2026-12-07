"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Bot,
  Check,
  Download,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  Plus,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { CopyButton, apiRequest, InlineError, Modal, SubmitBar } from "../client-ui";
import { Notice } from "../ui";
import { DEFAULT_SCOPES } from "@/lib/agent/scopes";
import { formatDate } from "@/lib/utils";
import { useWorkspaceTimezone } from "@/components/workspace-timezone";

const SCOPES = [
  ["research:read", "Search leads, jobs and duplicate checks"],
  ["research:write", "Save verified prospects and evidence"],
  ["drafts:write", "Save personalized drafts for founder review"],
  ["product_truth:read", "Read approved Product Truth"],
  ["conversations:read", "Read conversation context and suggest replies"],
  ["folders:read", "Read folder definitions/counts; listing leads also needs conversations:read"],
  ["followups:read", "Read due follow-ups (also needs conversations:read)"],
  ["followups:write", "Save follow-up drafts only (also needs conversations:read; never approves, queues or sends)"],
  ["progress:read", "Read database-derived research progress"],
] as const;

const EXPIRY_OPTIONS = [30, 90, 180, 365] as const;

const DAY_MS = 86_400_000;

function SkillDownloads({ platform }: { platform: "claude" | "chatgpt" | "gemini" | "hermes" }) {
  return (
    <div className="mt-2 flex flex-wrap gap-2" data-skill-downloads={platform}>
      <a href={`/api/assistant-skill?platform=${platform}&format=loader`} className="btn-ghost btn-xs">
        <Download size={10} /> Loader (recommended)
      </a>
      <a href={`/api/assistant-skill?platform=${platform}&format=full`} className="btn-ghost btn-xs">
        <Download size={10} /> Full copy
      </a>
    </div>
  );
}

/** Whole days until expiry, negative when already expired, null when no date. */
function daysUntil(value: string | null): number | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return null;
  return Math.ceil((time - Date.now()) / DAY_MS);
}

type ApiKeyRow = {
  id: string;
  name: string;
  assistant: string;
  prefix: string;
  scopes: string[];
  creatorName: string | null;
  createdAt: string | null;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
};

type OAuthClientRow = {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  active_grant_count: number;
};

type OAuthGrantRow = {
  id: string;
  client_id: string;
  client_name: string;
  scopes: string[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  active_access_tokens: number;
  active_refresh_tokens: number;
};

type OAuthLifecycle = { clients: OAuthClientRow[]; grants: OAuthGrantRow[] };

export function IntegrationsManager({
  keys,
  appUrl,
}: {
  keys: ApiKeyRow[];
  appUrl: string;
}) {
  const router = useRouter();
  const timezone = useWorkspaceTimezone();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [assistant, setAssistant] = useState<
    "chatgpt" | "claude" | "deepseek" | "hermes" | "gemini" | "custom"
  >("claude");
  const [scopes, setScopes] = useState<string[]>([...DEFAULT_SCOPES]);
  const [expiresInDays, setExpiresInDays] = useState(90);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [oauthLifecycle, setOauthLifecycle] = useState<OAuthLifecycle | null>(null);
  const [oauthLoading, setOauthLoading] = useState(true);
  const [oauthError, setOauthError] = useState<string | null>(null);

  async function loadOAuthLifecycle() {
    setOauthLoading(true);
    try {
      const response = await fetch("/api/oauth/clients", { cache: "no-store" });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.ok) {
        throw new Error(payload?.error || `Request failed (${response.status})`);
      }
      setOauthLifecycle(payload.data as OAuthLifecycle);
      setOauthError(null);
    } catch (caught) {
      setOauthError(caught instanceof Error ? caught.message : "Could not load OAuth grants.");
    } finally {
      setOauthLoading(false);
    }
  }

  useEffect(() => {
    void loadOAuthLifecycle();
  }, []);

  async function revokeOAuth(body: { client_id?: string; grant_id?: string }, label: string) {
    if (!window.confirm(`Revoke ${label}? Any tokens issued through it will stop working immediately.`)) return;
    const key = body.client_id ? `oauth-client-${body.client_id}` : `oauth-grant-${body.grant_id}`;
    setPending(key);
    setOauthError(null);
    try {
      await apiRequest("/api/oauth/clients", { method: "DELETE", body });
      await loadOAuthLifecycle();
      router.refresh();
    } catch (caught) {
      setOauthError(caught instanceof Error ? caught.message : "Could not revoke OAuth access.");
    } finally {
      setPending(null);
    }
  }

  const emailNeedsContext = scopes.some(scope => scope === "followups:read" || scope === "followups:write")
    && !scopes.includes("conversations:read");

  async function create() {
    setPending("create");
    setError(null);
    try {
      const result = await apiRequest("/api/api-keys", {
        body: { name, assistant, scopes, expiresInDays },
      });
      setOpen(false);
      setCreatedKey(result.key);
      setName("");
      setScopes([...DEFAULT_SCOPES]);
      setExpiresInDays(90);
      router.refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not create key.");
    } finally {
      setPending(null);
    }
  }

  async function revoke(id: string) {
    if (
      !window.confirm(
        "Revoke this key immediately? Any assistant using it will stop working.",
      )
    )
      return;
    setPending(id);
    setError(null);
    try {
      await apiRequest(`/api/api-keys/${id}`, { method: "DELETE" });
      router.refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not revoke.");
    } finally {
      setPending(null);
    }
  }

  /**
   * One click: a NEW key with the same assistant and the same permissions, for 90 days. The old key
   * is not touched — it keeps working until it expires or is revoked — so the assistant can be
   * switched over without a gap.
   */
  async function replace(key: ApiKeyRow) {
    if (!key.scopes.length) {
      setError("This key has no recorded permissions, so a replacement cannot copy them. Create a key by hand.");
      return;
    }
    setPending(`replace-${key.id}`);
    setError(null);
    try {
      const result = await apiRequest("/api/api-keys", {
        body: {
          name: `${key.name} (replacement)`.slice(0, 100),
          assistant: key.assistant,
          scopes: [...key.scopes],
          expiresInDays: 90,
        },
      });
      setCreatedKey(result.key);
      router.refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not create the replacement key.");
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-line bg-white/50 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-12 font-bold text-ink">
              <ShieldCheck size={13} /> OAuth connector access
            </div>
            <p className="mt-1 text-12 leading-5 text-muted">
              Review registered clients and approved grants. Revoking a grant invalidates all its access and refresh tokens; revoking a client also blocks new authorization codes.
            </p>
          </div>
          <button type="button" className="btn-ghost btn-xs" onClick={() => void loadOAuthLifecycle()} disabled={oauthLoading}>
            {oauthLoading ? <LoaderCircle size={11} className="spin" /> : <ShieldCheck size={11} />} Refresh
          </button>
        </div>
        <InlineError>{oauthError}</InlineError>
        {oauthLoading && !oauthLifecycle && <p className="mt-3 text-12 text-muted">Loading OAuth registrations…</p>}
        {!oauthLoading && !oauthError && oauthLifecycle?.clients.length === 0 && (
          <p className="mt-3 text-12 text-muted">No OAuth clients are registered.</p>
        )}
        {oauthLifecycle?.clients.map((client) => (
          <div key={client.client_id} className="mt-3 rounded-lg border border-line bg-white px-3 py-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <div className="text-12 font-semibold text-ink">{client.client_name || "Unnamed connector"}</div>
                <div className="mt-1 text-12 text-muted">
                  Registered {formatDate(client.created_at, undefined, timezone)} · {client.active_grant_count} active grant{client.active_grant_count === 1 ? "" : "s"}
                  {client.last_used_at ? ` · Last used ${formatDate(client.last_used_at, undefined, timezone)}` : " · Never used"}
                </div>
                <div className="mt-1 break-all text-12 text-muted">Redirects: {client.redirect_uris.join(", ") || "none"}</div>
              </div>
              {client.revoked_at ? (
                <span className="rounded-full bg-rust/10 px-2 py-1 text-12 font-semibold text-rust">Client revoked</span>
              ) : (
                <button
                  type="button"
                  className="btn-ghost btn-xs text-rust"
                  disabled={pending === `oauth-client-${client.client_id}`}
                  onClick={() => void revokeOAuth({ client_id: client.client_id }, `connector ${client.client_name || client.client_id}`)}
                >
                  {pending === `oauth-client-${client.client_id}` ? <LoaderCircle size={11} className="spin" /> : <Trash2 size={11} />} Revoke client
                </button>
              )}
            </div>
            {oauthLifecycle.grants.filter((grant) => grant.client_id === client.client_id).map((grant) => (
              <div key={grant.id} className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-paper px-2.5 py-2">
                <div>
                  <div className="text-12 font-semibold text-ink">{grant.revoked_at ? "Revoked grant" : "Active grant"} · {grant.scopes.join(" ") || "no scopes"}</div>
                  <div className="text-12 text-muted">
                    Approved {formatDate(grant.created_at, undefined, timezone)} · {grant.active_access_tokens} access / {grant.active_refresh_tokens} refresh tokens active
                  </div>
                </div>
                {!grant.revoked_at && (
                  <button
                    type="button"
                    className="btn-ghost btn-xs text-rust"
                    disabled={pending === `oauth-grant-${grant.id}` || !!client.revoked_at}
                    onClick={() => void revokeOAuth({ grant_id: grant.id }, `grant for ${client.client_name || client.client_id}`)}
                  >
                    {pending === `oauth-grant-${grant.id}` ? <LoaderCircle size={11} className="spin" /> : <Trash2 size={11} />} Revoke grant
                  </button>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>

      <div>
        <div className="rounded-xl border border-line bg-white/50 p-4">
          <div className="flex items-center gap-2 text-12 font-bold uppercase tracking-[0.12em] text-faint">
            <LockKeyhole size={12} /> Assistant boundary
          </div>
          <p className="mt-2 text-12 leading-5 text-muted">
            API keys cannot send email, delete records, change Product Truth,
            alter settings or bypass suppression. There is no send scope to
            grant.
          </p>
        </div>
      </div>

      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-12 font-bold text-ink">API keys</div>
            <p className="text-12 text-muted">
              Create one key per assistant or environment. Shown once, stored
              hashed.
            </p>
          </div>
          <button type="button" className="btn-secondary btn-sm" onClick={() => setOpen(true)}>
            <Plus size={12} /> Create key
          </button>
        </div>

        <div className="mt-3 space-y-2">
          {keys.length === 0 && (
            <div className="rounded-xl border border-dashed-line border-line px-4 py-5 text-center text-12 text-muted">
              No keys yet. Create one per assistant — Claude, ChatGPT, Gemini or
              Hermes — or a separate key for the REST API.
            </div>
          )}
          {keys.map((key) => {
            const days = daysUntil(key.expiresAt);
            const expired = days !== null && days <= 0;
            const expiringSoon = days !== null && days > 0 && days <= 14;
            return (
              <div
                key={key.id}
                className={`flex flex-wrap items-start justify-between gap-3 rounded-xl border p-3.5 ${
                  key.revokedAt
                    ? "border-line bg-paper/30 opacity-60"
                    : "border-line bg-white/50"
                }`}
              >
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <KeyRound size={12} className="text-faint" />
                    <span className="text-12 font-semibold text-ink">
                      {key.name}
                    </span>
                    <span className="badge capitalize">{key.assistant}</span>
                    {key.revokedAt ? (
                      <span className="badge border-rust/20 bg-rust/[0.05] text-rust">
                        revoked
                      </span>
                    ) : expired ? (
                      <span className="badge border-rust/20 bg-rust/[0.05] text-rust">
                        expired
                      </span>
                    ) : (
                      <span className="badge border-forest/20 bg-lime/20 text-forest">
                        active
                      </span>
                    )}
                  </div>
                  <div className="mt-1 font-mono text-12 text-faint">
                    {key.prefix}••••••••
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {key.scopes.map((scope) => (
                      <span key={scope} className="badge">
                        {scope}
                      </span>
                    ))}
                  </div>
                  <div className="mt-1 text-12 text-faint">
                    Created {key.createdAt ? formatDate(key.createdAt, undefined, timezone) : "unknown"}
                    {key.lastUsedAt
                      ? ` · last used ${new Date(key.lastUsedAt).toLocaleString("en-GB", { timeZone: timezone })}`
                      : " · never used"}
                  </div>
                  {!key.revokedAt && key.expiresAt && (
                    <div
                      className={`mt-1 text-12 ${
                        expired
                          ? "font-semibold text-rust"
                          : expiringSoon
                            ? "font-semibold text-amber"
                            : "text-faint"
                      }`}
                    >
                      {expired
                        ? `Expired ${formatDate(key.expiresAt, undefined, timezone)}`
                        : `Expires ${formatDate(key.expiresAt, undefined, timezone)}${
                            days === null ? "" : ` (in ${days} ${days === 1 ? "day" : "days"})`
                          }`}
                    </div>
                  )}
                  {!key.revokedAt && expiringSoon && (
                    <div className="mt-2">
                      <Notice tone="warning" title="Expires soon.">
                        This key expires in {days} {days === 1 ? "day" : "days"}. Rotate
                        it now: create a replacement, update the assistant, then
                        revoke this key.
                      </Notice>
                    </div>
                  )}
                  {!key.revokedAt && (expiringSoon || expired) && (
                    <button
                      type="button"
                      className="btn-secondary btn-xs mt-2"
                      onClick={() => replace(key)}
                      disabled={pending !== null}
                      data-replace-key
                    >
                      {pending === `replace-${key.id}` ? <LoaderCircle size={10} className="spin" /> : <KeyRound size={10} />}
                      Create replacement key
                    </button>
                  )}
                </div>
                {!key.revokedAt && (
                  <button
                    type="button"
                    className="btn-ghost btn-xs text-faint hover:text-rust"
                    onClick={() => revoke(key.id)}
                    disabled={pending === key.id}
                  >
                    {pending === key.id ? (
                      <LoaderCircle size={10} className="spin" />
                    ) : (
                      <Trash2 size={10} />
                    )}
                    Revoke
                  </button>
                )}
              </div>
            );
          })}
        </div>
        {error && <div className="mt-2"><InlineError>{error}</InlineError></div>}
      </div>

      <div className="rounded-xl border border-line bg-paper/40 p-4">
        <div className="text-12 font-bold uppercase tracking-[0.12em] text-faint">
          Connection endpoints
        </div>
        <div className="mt-3 space-y-2.5">
          {[
            ["MCP endpoint", `${appUrl}/api/mcp`],
            ["REST API base", `${appUrl}/api/agent/v1`],
            ["OpenAPI schema (ChatGPT Action)", `${appUrl}/api/agent/openapi`],
          ].map(([label, value]) => (
            <div key={label}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-12 font-semibold text-muted">{label}</span>
                <CopyButton value={value} label="Copy" className="btn-ghost btn-xs" />
              </div>
              <div className="mt-1 overflow-x-auto rounded-lg border border-line bg-white/70 px-2.5 py-2 font-mono text-12 text-ink scrollbar-thin">
                {value}
              </div>
            </div>
          ))}
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <div className="rounded-lg border border-line bg-white/60 p-3">
            <div className="text-12 font-bold text-ink">Claude</div>
            <p className="mt-1 text-12 leading-4 text-muted">
              Add a custom connector using the MCP URL above. Set the
              Authorization header to <code>Bearer &lt;key&gt;</code>. Call{" "}
              <code>get_instructions</code> first.
            </p>
            <SkillDownloads platform="claude" />
          </div>
          <div className="rounded-lg border border-line bg-white/60 p-3">
            <div className="text-12 font-bold text-ink">ChatGPT</div>
            <p className="mt-1 text-12 leading-4 text-muted">
              Create a Custom GPT Action by importing the OpenAPI schema, then use
              bearer authentication with a Growth key. The same skill is available
              through <code>get_instructions</code>.
            </p>
            <SkillDownloads platform="chatgpt" />
          </div>
          <div className="rounded-lg border border-line bg-white/60 p-3">
            <div className="text-12 font-bold text-ink">Gemini</div>
            <p className="mt-1 text-12 leading-4 text-muted">
              In a Gemini client that supports remote MCP servers, add the MCP URL above with
              the Authorization header <code>Bearer &lt;key&gt;</code> (create the key with
              assistant Gemini). Call <code>get_instructions</code> first.
            </p>
            <SkillDownloads platform="gemini" />
          </div>
          <div className="rounded-lg border border-line bg-white/60 p-3">
            <div className="text-12 font-bold text-ink">Hermes</div>
            <p className="mt-1 text-12 leading-4 text-muted">
              Add the MCP URL above as an MCP server with the Authorization header{" "}
              <code>Bearer &lt;key&gt;</code> (assistant Hermes), or use the REST API base.
            </p>
            <SkillDownloads platform="hermes" />
          </div>
        </div>
        <div className="mt-3 rounded-lg border border-line bg-white/60 p-3">
          <div className="flex items-center gap-2">
            <Download size={12} className="text-muted" />
            <div className="text-12 font-bold text-ink">Assistant skill</div>
          </div>
          <p className="mt-1 text-12 leading-4 text-muted">
            Choose your platform above. Claude and Hermes get a <code>SKILL.md</code> file;
            ChatGPT and Gemini get instructions appropriate to their client. Loaders fetch the
            current shared instructions every session; full copies are dated reference snapshots.
            The legacy Claude downloads below still work.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <a href="/api/assistant-skill?format=loader" className="btn-ghost btn-xs">
              <Download size={10} /> Loader (recommended)
            </a>
            <a href="/api/assistant-skill?format=full" className="btn-ghost btn-xs">
              <Download size={10} /> Full copy
            </a>
          </div>
          <p className="mt-2 text-12 leading-4 text-faint">
            If you also use the older nomeriq-growth skill, turn it off, or the assistant may follow
            the old portal&apos;s tool names.
          </p>
        </div>

        <div className="mt-3 flex items-center gap-2 text-12 text-faint">
          <ShieldCheck size={10} />
          All assistants read and write the same PostgreSQL records. No second
          prospect database.
        </div>
      </div>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Create an assistant API key"
        description="The key is shown once. Store it in the assistant's secure credential field."
        width="md"
      >
        <div className="space-y-4">
          <div>
            <label className="label">Key name</label>
            <input
              className="input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Claude research — laptop"
            />
          </div>
          <div>
            <label className="label">Assistant</label>
            <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-line bg-paper/50 p-1">
              {(["claude", "chatgpt", "gemini", "hermes", "deepseek", "custom"] as const).map(
                (value) => (
                  <button
                    type="button"
                    key={value}
                    onClick={() => setAssistant(value)}
                    className={`rounded-lg px-2 py-2 text-12 font-semibold capitalize transition ${
                      assistant === value
                        ? "bg-white text-ink shadow-sm"
                        : "text-muted hover:text-ink"
                    }`}
                  >
                    {value}
                  </button>
                ),
              )}
            </div>
          </div>
          <div>
            <label className="label">Expires in</label>
            <select
              className="select"
              value={expiresInDays}
              onChange={(event) => setExpiresInDays(Number(event.target.value))}
            >
              {EXPIRY_OPTIONS.map((days) => (
                <option key={days} value={days}>
                  {days} days
                </option>
              ))}
            </select>
            <p className="mt-1 text-12 text-muted">
              The key stops working after this date. Create a replacement before it
              expires and revoke the old key.
            </p>
          </div>
          <div>
            <label className="label">Permissions</label>
            <p className="mb-2 text-12 text-muted">Email permissions are optional and off by default. Folder counts need folders:read only; folder rows and follow-up tools also need conversations:read. Existing keys and OAuth grants are never widened automatically.</p>
            <div className="space-y-1.5">
              {SCOPES.map(([scope, label]) => (
                <label
                  key={scope}
                  className="flex items-start gap-2 rounded-lg border border-line bg-white/50 px-2.5 py-2 text-12 text-muted"
                >
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    data-api-scope={scope}
                    checked={scopes.includes(scope)}
                    onChange={(event) =>
                      setScopes((current) =>
                        event.target.checked
                          ? [...current, scope]
                          : current.filter((item) => item !== scope),
                      )
                    }
                  />
                  <span>
                    <span className="font-semibold text-ink">{scope}</span>
                    <br />
                    {label}
                  </span>
                </label>
              ))}
            </div>
            {emailNeedsContext && <p className="mt-2 text-12 text-rust">Select conversations:read explicitly to use the selected follow-up tools. It is not granted automatically.</p>}
          </div>
          <InlineError>{error}</InlineError>
          <SubmitBar>
            <button type="button" className="btn-ghost" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={create}
              disabled={pending === "create" || !name.trim() || scopes.length === 0 || emailNeedsContext}
            >
              {pending === "create" ? (
                <LoaderCircle size={13} className="spin" />
              ) : (
                <KeyRound size={13} />
              )}
              {pending === "create" ? "Creating…" : "Create key"}
            </button>
          </SubmitBar>
        </div>
      </Modal>

      <Modal
        open={!!createdKey}
        onClose={() => setCreatedKey(null)}
        title="Copy this key now"
        description="For security, Growth stores only a hash and cannot show it again."
        width="md"
      >
        <div className="rounded-xl border border-forest/20 bg-lime/10 p-4">
          <div className="break-all font-mono text-12 leading-5 text-forest">
            {createdKey}
          </div>
        </div>
        <div className="mt-4 flex gap-2">
          <CopyButton value={createdKey || ""} label="Copy API key" />
          <button
            type="button"
            className="btn-primary btn-sm"
            onClick={() => setCreatedKey(null)}
          >
            <Check size={12} /> I have stored it
          </button>
        </div>
      </Modal>
    </div>
  );
}
