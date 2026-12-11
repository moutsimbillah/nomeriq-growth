"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  ArrowRight,
  LoaderCircle,
  Pause,
  Play,
  Plus,
  Sparkles,
  Target,
  Users,
} from "lucide-react";
import { CATEGORIES, type Category, type ResearchJob } from "@/lib/types";
import { normalizeResearchJobName } from "@/lib/utils";
import { apiRequest, InlineError, Modal, SubmitBar } from "./client-ui";
import { Notice } from "./ui";

const TARGET_PRESETS = [25, 50, 100, 250];

export function NewResearchButton({
  defaultOpen = false,
  className,
  suggestedName = "",
  existingNames = [],
}: {
  defaultOpen?: boolean;
  className?: string;
  /** The next free batch name, offered as the starting value so no two targets share one. */
  suggestedName?: string;
  /** Names already stored, so a clash is shown before the founder submits. */
  existingNames?: string[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(defaultOpen);
  const [engine, setEngine] = useState<"deepseek" | "manual">("deepseek");
  const [name, setName] = useState(suggestedName);
  const [target, setTarget] = useState(100);
  const [budget, setBudget] = useState(5);
  const [categories, setCategories] = useState<Category[]>([
    "forex",
    "metals",
    "crypto",
    "indices",
    "commodities",
  ]);
  const [regions, setRegions] = useState("Worldwide — include non-English markets");
  const [requirements, setRequirements] = useState(
    "Find businesses with verified commercial trading-signal sales and a publicly published, attributable business contact email. These are the only qualification criteria. Keep unverified candidates disqualified; never guess an email. Enrich optional details only when supported by evidence. Check duplicates before saving.",
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A name that is already taken is shown before submitting; the server refuses it anyway.
  const takenName = existingNames.find(
    (existing) => normalizeResearchJobName(existing) === normalizeResearchJobName(name),
  );
  const nameRejected = Boolean(name.trim()) && Boolean(takenName);
  const suggestedIsFree = !existingNames.some(
    (existing) => normalizeResearchJobName(existing) === normalizeResearchJobName(suggestedName),
  );

  async function create() {
    setPending(true);
    setError(null);
    try {
      await apiRequest("/api/research", {
        body: {
          name,
          targetCount: Number(target),
          categories,
          regions,
          requirements,
          notes: "",
          engine,
          ...(engine === "deepseek" ? { budgetUsd: Number(budget) } : {}),
        },
      });
      setOpen(false);
      router.refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not create job.");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className={className ?? "btn-primary"}
        onClick={() => setOpen(true)}
      >
        <Plus size={14} />
        New research target
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Create a persistent research target"
        description="The target and all progress live in the Growth database. Assistants resume from this record instead of rebuilding a list."
        width="lg"
      >
        <div className="space-y-5">
          <div>
            <div className="label">Who does the research</div>
            <div className="grid gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setEngine("deepseek")}
                className={`rounded-xl border px-3.5 py-3 text-left transition ${
                  engine === "deepseek"
                    ? "border-forest/30 bg-lime/20"
                    : "border-line bg-white/50 hover:border-ink/25"
                }`}
              >
                <div className="flex items-center gap-2 text-12 font-semibold text-ink">
                  <Sparkles size={13} className="text-forest" />
                  DeepSeek engine
                </div>
                <p className="mt-1 text-12 leading-4 text-muted">
                  Growth runs the search, verification and drafting itself. Start it
                  and close the tab.
                </p>
              </button>
              <button
                type="button"
                onClick={() => setEngine("manual")}
                className={`rounded-xl border px-3.5 py-3 text-left transition ${
                  engine === "manual"
                    ? "border-forest/30 bg-lime/20"
                    : "border-line bg-white/50 hover:border-ink/25"
                }`}
              >
                <div className="flex items-center gap-2 text-12 font-semibold text-ink">
                  <Users size={13} className="text-muted" />
                  ChatGPT / Claude session
                </div>
                <p className="mt-1 text-12 leading-4 text-muted">
                  You run a connected assistant against the same database through MCP
                  or the REST API.
                </p>
              </button>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-[1fr_140px]">
            <div>
              <label className="label" htmlFor="job-name">
                Target name — one name per target
              </label>
              <input
                id="job-name"
                className="input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Batch 07 — 100 global providers"
                aria-invalid={nameRejected}
              />
              {nameRejected ? (
                <p className="mt-1.5 text-12 leading-4 text-rust">
                  “{takenName}” is already used by a saved target. Pick a different name.
                </p>
              ) : (
                <div className="mt-1.5 flex items-center gap-2 text-12 leading-4 text-faint">
                  <span>Two targets can never share a name.</span>
                  {suggestedName && !suggestedIsFree ? (
                    <button type="button" className="btn-ghost btn-xs" onClick={() => setName(suggestedName)}>
                      Use {suggestedName}
                    </button>
                  ) : null}
                </div>
              )}
            </div>
            <div>
              <label className="label" htmlFor="job-target">
                Verified leads
              </label>
              <input
                id="job-target"
                type="number"
                min={1}
                max={10000}
                className="input"
                value={target}
                onChange={(event) => setTarget(Number(event.target.value))}
              />
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {TARGET_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setTarget(preset)}
                className={`rounded-full border px-3 py-1.5 text-12 font-semibold transition ${
                  target === preset
                    ? "border-forest bg-forest text-lime"
                    : "border-line bg-white/60 text-muted hover:border-ink/30"
                }`}
              >
                {preset} leads
              </button>
            ))}
          </div>

          {engine === "deepseek" && (
            <div className="rounded-xl border border-line bg-paper/60 p-3.5">
              <label className="label" htmlFor="job-budget">
                DeepSeek spending limit (USD)
              </label>
              <input
                id="job-budget"
                type="number"
                min={0.05}
                max={1000}
                step={0.5}
                className="input"
                value={budget}
                onChange={(event) => setBudget(Number(event.target.value))}
              />
              <p className="mt-2 text-12 leading-4 text-faint">
                The engine pauses safely when this is reached and keeps all progress.
                Search and Fetch bill at $0.75 per 1,000 successful requests; model
                cost depends on tokens.
              </p>
            </div>
          )}

          <div>
            <div className="label">Markets in scope</div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {CATEGORIES.map((category) => {
                const active = categories.includes(category.value);
                return (
                  <button
                    type="button"
                    key={category.value}
                    onClick={() =>
                      setCategories((current) =>
                        active
                          ? current.filter((value) => value !== category.value)
                          : [...current, category.value],
                      )
                    }
                    className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 text-left text-12 font-semibold transition ${
                      active
                        ? "border-forest/25 bg-lime/25 text-forest"
                        : "border-line bg-white/50 text-muted hover:border-ink/25"
                    }`}
                  >
                    <span
                      className={`grid h-3.5 w-3.5 place-items-center rounded-[4px] border ${
                        active ? "border-forest bg-forest text-lime" : "border-line-strong"
                      }`}
                    >
                      {active && <span className="h-1.5 w-1.5 rounded-[1px] bg-lime" />}
                    </span>
                    {category.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label className="label" htmlFor="job-regions">
              Regions and languages
            </label>
            <input
              id="job-regions"
              className="input"
              value={regions}
              onChange={(event) => setRegions(event.target.value)}
            />
          </div>
          <div>
            <label className="label" htmlFor="job-requirements">
              Qualification brief
            </label>
            <textarea
              id="job-requirements"
              className="textarea min-h-[110px]"
              value={requirements}
              onChange={(event) => setRequirements(event.target.value)}
            />
          </div>

          <Notice tone={engine === "deepseek" ? "success" : "info"}>
            {engine === "deepseek" ? (
              <>
                The engine searches, fetches official pages, verifies a paid signal
                offering, confirms a published contact email and saves a personalized
                draft. It never sends email — every draft waits for your review.
              </>
            ) : (
              <>
                Growth does not pretend this runs on its own. The target stays
                resumable while a connected ChatGPT/Claude session, or the founder,
                does the actual public research.
              </>
            )}
          </Notice>
          <InlineError>{error}</InlineError>
          <SubmitBar>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setOpen(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={create}
              disabled={pending || categories.length === 0 || !name.trim() || nameRejected}
            >
              {pending ? <LoaderCircle size={14} className="spin" /> : <Target size={14} />}
              {pending ? "Creating…" : "Create target"}
              {!pending && <ArrowRight size={14} />}
            </button>
          </SubmitBar>
        </div>
      </Modal>
    </>
  );
}

export function JobStatusButton({
  job,
}: {
  job: Pick<ResearchJob, "id" | "status">;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nextStatus =
    job.status === "active" ? "paused" : job.status === "paused" ? "active" : null;

  if (!nextStatus) return null;

  async function update() {
    setPending(true);
    setError(null);
    try {
      await apiRequest(`/api/research/${job.id}`, {
        method: "PATCH",
        body: { status: nextStatus },
      });
      router.refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Update failed.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={update}
        disabled={pending}
        className="btn-secondary btn-xs"
      >
        {pending ? (
          <LoaderCircle size={11} className="spin" />
        ) : nextStatus === "paused" ? (
          <Pause size={11} />
        ) : (
          <Play size={11} />
        )}
        {nextStatus === "paused" ? "Pause" : "Resume"}
      </button>
      {error && <span className="text-12 text-rust">{error}</span>}
    </div>
  );
}
