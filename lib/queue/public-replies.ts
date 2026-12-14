export function choosePublicReply(
  replies: readonly string[],
  random: () => number = Math.random
): string | null {
  if (replies.length === 0) return null;

  const index = Math.floor(random() * replies.length);
  return replies[Math.min(index, replies.length - 1)] ?? null;
}
