#!/usr/bin/env bash
# tokyo-notify — send an alert for Tokyo. Usage: tokyo-notify "<title>" "<message>"
# Always logs to the journal; additionally pushes to whichever channels are
# configured in /etc/tokyo-health.conf (NTFY_URL, SLACK_WEBHOOK_URL).
title="${1:-Tokyo alert}"; msg="${2:-}"
# smartd invokes this via "-M exec" and passes details in SMARTD_* environment variables
if [ -n "${SMARTD_MESSAGE:-}" ]; then
  title="Tokyo disk (SMART): ${SMARTD_FAILTYPE:-warning}"; msg="${SMARTD_MESSAGE}"
fi
[ -f /etc/tokyo-health.conf ] && . /etc/tokyo-health.conf
logger -t tokyo-health -p user.crit -- "$title: $msg"
if [ -n "${NTFY_URL:-}" ]; then
  curl -fsS -m 15 -H "Title: $title" -H "Priority: high" -d "$msg" "$NTFY_URL" >/dev/null 2>&1 || logger -t tokyo-health "ntfy push failed"
fi
if [ -n "${SLACK_WEBHOOK_URL:-}" ]; then
  payload=$(python3 -c 'import json,sys; print(json.dumps({"text": "*"+sys.argv[1]+"*\n"+sys.argv[2]}))' "$title" "$msg")
  curl -fsS -m 15 -H 'Content-Type: application/json' -d "$payload" "$SLACK_WEBHOOK_URL" >/dev/null 2>&1 || logger -t tokyo-health "slack push failed"
fi
exit 0
