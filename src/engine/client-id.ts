const CLIENT_ID_PREFIXES = [
  "gemini-workspace-",
  "devspace-",
  "gemini-",
  "client-",
];

/**
 * Stable short display id shared by backend snapshots and the zero-build frontend.
 * Strips the `gemini-workspace-` style prefix first so two generated UUID clients can
 * never collide on a shared prefix (e.g. `gemini-works…`).
 */
export function shortClientId(clientId: string | undefined | null, shortLength = 6): string {
  const raw = String(clientId ?? "").trim();
  if (!raw) return "未知账号";
  const len = Math.max(4, Math.min(32, Math.trunc(shortLength) || 6));

  let core = raw;
  for (const prefix of CLIENT_ID_PREFIXES) {
    if (core.toLowerCase().startsWith(prefix)) {
      core = core.slice(prefix.length);
      break;
    }
  }
  core = core.replace(/^[-_:]+/, "");
  if (!core) core = raw;

  const uuid = core.match(/^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  if (uuid) return `#${core.replace(/-/g, "").slice(0, len).toLowerCase()}`;

  if (/^[0-9a-f]{8,}$/i.test(core)) return `#${core.slice(0, len).toLowerCase()}`;

  const compact = core.replace(/[^A-Za-z0-9]/g, "");
  if (compact) return `#${compact.slice(0, len)}`;
  return `#${raw.replace(/[^A-Za-z0-9]/g, "").slice(0, len) || "client"}`;
}
