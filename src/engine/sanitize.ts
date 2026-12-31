const SECRET_KEY_NAMES = new Set([
  "ownertoken",
  "owner_token",
  "mirrortoken",
  "mirror_token",
  "x-lite-mirror-token",
  "access_token",
  "refresh_token",
  "authorization",
  "x-lite-token",
  "password",
  "client_secret",
]);

const MAX_REDACT_DEPTH = 8;

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

// Standalone Authorization header values (e.g., "Authorization: Bearer xxx" or "Authorization: Basic xxx").
const AUTH_HEADER_RE =
  /(\bAuthorization\s*:\s*)((?:(?:Bearer|Basic|Token)\s+)?)([^\r\n"',;}]+)/gi;

// Any remaining "Bearer <token>" occurrences.
const BEARER_TOKEN_RE = /(\bBearer\s+)(\[REDACTED\]|[^\s"',;&)}\]]+)/gi;

// JSON-style secret fields: "ownerToken": "value" or 'password': 'value'.
const JSON_SECRET_FIELD_RE =
  /(["'])(ownerToken|owner_token|mirrorToken|mirror_token|x-lite-mirror-token|access_token|refresh_token|authorization|x-lite-token|password|client_secret)\1(\s*:\s*)(["'])((?:\\.|(?!\4).)*)\4/gi;

// KV-style secret fields: owner_token=value or password: value (excluding JSON-quoted forms handled above).
const KV_SECRET_FIELD_RE =
  /(\b(ownerToken|owner_token|mirrorToken|mirror_token|x-lite-mirror-token|access_token|refresh_token|authorization|x-lite-token|password|client_secret)(\s*[:=]\s*))(\[REDACTED\]|[^\s"',;&)}\]]+)/gi;

export function redactSecrets(input: string): string {
  if (!input) return input;
  let out = input.replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]");
  out = out.replace(JSON_SECRET_FIELD_RE, (_match, q1: string, key: string, sep: string, q2: string) => {
    return `${q1}${key}${q1}${sep}${q2}[REDACTED]${q2}`;
  });
  out = out.replace(AUTH_HEADER_RE, (_match, prefix: string, scheme: string, value: string) => {
    const trimmed = value.trim();
    if (!trimmed || /^\[REDACTED\]$/i.test(trimmed)) return _match;
    return `${prefix}${scheme}[REDACTED]`;
  });
  out = out.replace(BEARER_TOKEN_RE, (_match, prefix: string, token: string) => {
    if (/^\[REDACTED\]$/i.test(token)) return _match;
    return `${prefix}[REDACTED]`;
  });
  out = out.replace(
    KV_SECRET_FIELD_RE,
    (_match, prefix: string, key: string, sep: string, value: string) => {
      if (key.toLowerCase() === "authorization" && sep.trim() === ":") {
        return _match;
      }
      if (/^\[REDACTED\]$/i.test(value)) {
        return _match;
      }
      return `${prefix}[REDACTED]`;
    },
  );
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function redactRecursive(value: unknown, depth: number): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_REDACT_DEPTH) {
    return "[TRUNCATED]";
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, depth + 1));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const cloned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_KEY_NAMES.has(key.toLowerCase())) {
      cloned[key] = "[REDACTED]";
    } else {
      cloned[key] = redactRecursive(entry, depth + 1);
    }
  }
  return cloned;
}

export function redactObject<T>(value: T): T {
  return redactRecursive(value, 0) as T;
}
