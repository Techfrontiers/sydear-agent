// Central redaction so keys never appear in logs, errors, exports or prompts.

const SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._\-+=\/]+/gi,
  /\bibk_[A-Za-z0-9]+/g,
  /\biba_[A-Za-z0-9]+/g,
  /\biboa_[A-Za-z0-9]+/g,
  /\bsk-[A-Za-z0-9_\-]+/g,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\b\d{6,12}:[A-Za-z0-9_-]{25,}\b/g,
];

export function redactSecrets(value, extras = []) {
  let text = String(value ?? "");
  for (const secret of extras) {
    if (typeof secret === "string" && secret.length >= 4)
      text = text.split(secret).join("[redacted]");
  }
  for (const pattern of SECRET_PATTERNS)
    text = text.replace(pattern, "[redacted]");
  return text;
}

export function redactError(err, extras = []) {
  const message = redactSecrets(err?.message ?? err, extras);
  const out = new Error(message);
  if (err?.name) out.name = err.name;
  if (err?.kind) out.kind = err.kind;
  return out;
}

export function containsSecret(value, extras = []) {
  const text = String(value ?? "");
  if (extras.some(secret => secret && text.includes(secret))) return true;
  return SECRET_PATTERNS.some(pattern => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}
