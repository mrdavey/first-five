/** Match an explicit, rendered system error. Normal defeat and ordinary loading are gameplay states. */
export function classifyVisibleFailure(lines: readonly string[]): string | undefined {
  const failure = /\b(?:(?:game|level|scene|world|assets?|resources?|content|save(?:d game)?|connection|server)\s+(?:(?:could(?:n't| not)|cannot|can't|failed to)\s+(?:load|start|connect|save|initialize)|(?:load(?:ing)?\s+)?failed)|(?:failed|unable) to (?:load|initialize|save|connect to)\s+(?:(?:the|this|your|next|a)\s+)*(?:game|level|scene|world|assets?|resources?|content|save|server)|(?:network|connection|runtime|loading|application|fatal|server) error|connection (?:was )?lost)\b/i;
  for (const raw of lines) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (!line || line.length > 240 || /\b(?:what if|if|when|in case|no|without|avoid)\b/i.test(line)) continue;
    if (failure.test(line.replace(/[’‘]/g, "'"))) return line;
  }
}

export const isRecoveryCaption = (value: string) =>
  /^(?:try again|retry(?: (?:loading|connection))?|reload(?: (?:game|page|level))?|reconnect)$/i.test(value.trim());
