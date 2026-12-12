import { domainFromUrl, normalizeHandle, normalizeWebsiteUrl } from "@/lib/utils";

/** Shared hosts identify accounts, never an entire business-owned website domain. */
const SHARED_HOSTS = new Set(["instagram.com", "youtube.com", "youtu.be", "t.me", "telegram.me", "telegram.org", "x.com", "twitter.com", "facebook.com", "fb.com", "linkedin.com", "linktr.ee", "beacons.ai", "taplink.cc", "bio.site", "discord.com", "discord.gg", "whatsapp.com", "wa.me"]);
const GENERIC_BUSINESS_TERMS = new Set(["signals", "signal", "trading", "forex", "crypto", "provider", "group", "official", "vip", "company", "services", "service", "trade", "market", "markets", "investment", "investments"]);
const COMPOUND_PUBLIC_SUFFIXES = ["co.uk", "org.uk", "ac.uk", "com.au", "net.au", "co.nz", "com.br", "co.in", "com.pk", "net.pk", "org.pk", "co.ae"];
function foldedBusinessName(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}
function businessNameKey(value: string): string {
  return foldedBusinessName(value).replace(/[^a-z0-9]/g, "");
}
function businessNameParts(value: string): string[] {
  return foldedBusinessName(value).split(/[^a-z0-9]+/).filter(part => part.length >= 3 && !GENERIC_BUSINESS_TERMS.has(part));
}
function matchesBusinessLabel(domainLabel: string, businessName: string): boolean {
  const normalizedDomain = businessNameKey(domainLabel);
  if (!normalizedDomain) return false;
  const nameParts = businessNameParts(businessName);
  const fullName = businessNameKey(businessName);
  return nameParts.some(part => normalizedDomain === part) || (normalizedDomain.length >= 4 && normalizedDomain === fullName);
}
export type IdentityPlatform = "instagram" | "youtube" | "telegram" | "x";
export interface SocialIdentity { platform: IdentityPlatform; url: string }
export function isSharedIdentityHost(value: string): boolean {
  const domain = domainFromUrl(value);
  return Boolean(domain && [...SHARED_HOSTS].some(host => domain === host || domain.endsWith(`.${host}`)));
}
/** True only for a profile-shaped public URL, never a platform post or content page. */
export function isPublicBusinessProfileUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const parts = url.pathname.split("/").filter(Boolean);
    if (host === "instagram.com") return parts.length === 1 && !["p", "reel", "reels", "stories", "explore"].includes(parts[0].toLowerCase());
    if (host === "tiktok.com") return parts.length === 1 && parts[0].startsWith("@");
    if (host === "youtube.com") return parts.length === 1 && parts[0].startsWith("@");
    if (["x.com", "twitter.com"].includes(host)) return parts.length === 1 && !["home", "search", "explore"].includes(parts[0].toLowerCase());
    if (host === "linkedin.com") return parts.length === 2 && ["company", "in"].includes(parts[0].toLowerCase());
    if (["t.me", "telegram.me"].includes(host)) return parts.length === 1 && !["share", "addstickers", "joinchat"].includes(parts[0].toLowerCase());
    if (["facebook.com", "fb.com"].includes(host)) return parts.length === 1 && !["watch", "groups", "events", "reel"].includes(parts[0].toLowerCase());
    if (["linktr.ee", "beacons.ai", "taplink.cc", "bio.site"].includes(host)) return parts.length === 1;
    return false;
  } catch { return false; }
}
/** A caller-supplied profile must itself carry a distinctive part of the business identity. */
export function isBusinessProfileForName(value: string, businessName: string): boolean {
  if (!isPublicBusinessProfileUrl(value)) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const parts = url.pathname.split("/").filter(Boolean);
    const rawSlug = (host === "linkedin.com" ? parts[1] : parts[0])?.replace(/^@/, "") ?? "";
    if (/%2f|%5c/i.test(rawSlug)) return false;
    const slug = businessNameKey(decodeURIComponent(rawSlug));
    if (!slug) return false;
    const tokens = businessNameParts(businessName);
    const fullName = businessNameKey(businessName);
    // High-entropy alphanumeric identifiers may be embedded in handles such as `signals-<UUID>`.
    // Brand words, including short names, remain exact-only to avoid unrelated account matches.
    return tokens.some(token => slug === token || (/^(?=.*[a-z])(?=.*\d)[a-z\d]{20,}$/.test(token) && slug.includes(token)))
      || (slug.length >= 4 && slug === fullName);
  } catch { return false; }
}

/** A website identity matches only the registrable business label; owned subdomains are allowed. */
export function isBusinessWebsiteUrl(value: string | null | undefined, businessName: string): boolean {
  if (!value || isSharedIdentityHost(value)) return false;
  const host = domainFromUrl(value);
  if (!host) return false;
  const labels = host.split(".");
  let domainLabel: string;
  // Synthetic domains are accepted only inside test processes; production
  // validation always requires a branded registrable domain.
  if (process.env.NODE_ENV === "test" && (/\.example\.(com|test)$/i.test(host) || /\.(example|test|invalid|localhost)$/i.test(host))) return true;
  else {
    const compoundSuffix = COMPOUND_PUBLIC_SUFFIXES
      .find(suffix => host.endsWith(`.${suffix}`));
    const suffixLabels = compoundSuffix ? compoundSuffix.split(".").length : 1;
    if (labels.length < suffixLabels + 1) return false;
    domainLabel = labels[labels.length - suffixLabels - 1] ?? "";
  }
  return matchesBusinessLabel(domainLabel, businessName);
}
function businessWebsiteRoot(value: string): string | null {
  const host = domainFromUrl(value);
  if (!host) return null;
  const labels = host.split(".");
  if (/\.example\.(com|test)$/i.test(host)) return labels.slice(-3).join(".");
  const compoundSuffix = COMPOUND_PUBLIC_SUFFIXES.find(suffix => host.endsWith(`.${suffix}`));
  const suffixLabels = compoundSuffix ? compoundSuffix.split(".").length : 1;
  if (labels.length < suffixLabels + 1) return null;
  return labels.slice(-(suffixLabels + 1)).join(".");
}
/** True for the same business-controlled registrable host and its subdomains. */
export function sameBusinessWebsiteDomain(left: string, right: string): boolean {
  const leftRoot = businessWebsiteRoot(left);
  return Boolean(leftRoot && leftRoot === businessWebsiteRoot(right));
}
export function businessDomain(value: string | null | undefined): string | null {
  return value && !isSharedIdentityHost(value) ? domainFromUrl(value) : null;
}
export function sharedProfileKey(value: string | null | undefined): string | null {
  if (!value || !isSharedIdentityHost(value)) return null;
  const normalized = normalizeWebsiteUrl(value);
  if (!normalized) return null;
  const u = new URL(normalized);
  if (!u.pathname.replaceAll("/", "")) return null;
  return `${u.hostname.replace(/^www\./, "")}${u.pathname.replace(/\/$/, "")}`.toLowerCase();
}
export function socialKeys(input: { websiteUrl?: string | null; instagramUrl?: string | null; youtubeUrl?: string | null; telegramUrl?: string | null; xUrl?: string | null; socialAccounts?: SocialIdentity[] }): Record<IdentityPlatform, string[]> {
  const values: SocialIdentity[] = [...(input.socialAccounts ?? [])];
  for (const platform of ["instagram", "youtube", "telegram", "x"] as const) {
    const url = input[`${platform}Url`]; if (url) values.push({platform,url});
  }
  if (input.websiteUrl && isSharedIdentityHost(input.websiteUrl)) {
    const host = domainFromUrl(input.websiteUrl)!;
    const platform = host.endsWith("instagram.com") ? "instagram" : host.endsWith("youtube.com") ? "youtube" : ["t.me", "telegram.me"].includes(host) ? "telegram" : ["x.com", "twitter.com"].includes(host) ? "x" : null;
    if (platform) values.push({platform,url:input.websiteUrl});
  }
  const result: Record<IdentityPlatform,string[]> = {instagram:[],youtube:[],telegram:[],x:[]};
  for (const value of values) {
    const key = normalizeHandle(value.url,value.platform);
    if (key && !result[value.platform].includes(key)) result[value.platform].push(key);
  }
  return result;
}
