// Text for an action the gateway refused with a Telegram limit (`code: 420` carrying `until`).
// `until` is an ISO time; `cause` names our own work that ran into the limit, if it was not the employee.
const REASON_BY_CAUSE: Record<string, string> = {
  blocklist: ': the account was blocking people from the blocklist',
  sfs_chat: ': the SFS bot was working on the account',
};

export default function getGatewayLimitMessage(until: string, cause?: string, now = new Date()) {
  const end = new Date(until);
  const time = end.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  // A limit can run for days, and a bare time would then point at the wrong day.
  const when = end.toDateString() === now.toDateString()
    ? time
    : `${end.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, ${time}`;
  const reason = (cause && REASON_BY_CAUSE[cause]) || '';

  return `Telegram limited this action for the account until ${when}${reason}`;
}
