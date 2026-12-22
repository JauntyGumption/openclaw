// A conservative duplicate guard can include ambiguous sends. Report only settled counts here.
export function describeDiscordFinal(
  final: { delivered: number; failedBeforeSend: number; failedAfterSend: number } | undefined,
  queued?: boolean,
) {
  if (!final) {
    return queued ? { failed: false, text: "final queued, delivery unconfirmed" } : undefined;
  }
  const { delivered, failedBeforeSend, failedAfterSend } = final;
  if (failedBeforeSend || failedAfterSend) {
    return {
      failed: true,
      text: `final delivered=${delivered} failedBeforeSend=${failedBeforeSend} unknownAfterSend=${failedAfterSend}`,
    };
  }
  return delivered > 0 ? { failed: false, text: `final delivered=${delivered}` } : undefined;
}
