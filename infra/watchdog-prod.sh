#!/bin/bash
# Prod self-heal watchdog — runs on the HOST via cron (every 2 min).
#
# WHY THIS EXISTS (17-Jun outage):
#   A "Promote to Prod" recreated the backend container (new docker IP). The
#   deployer then died mid-promote, so the final nginx-restart in deploy.sh
#   never ran. nginx kept routing to the dead old upstream IP → every domain
#   503'd "Connection refused" for ~40 min. Nothing healed it: the backend
#   container was *healthy*, so monitor.sh (which only restarts UNHEALTHY
#   containers, every 15 min) never acted, and all of deploy.sh's safety nets
#   live INSIDE the deployer that had just died.
#
#   This watchdog is deliberately EXTERNAL to the deployer and the backend, so
#   it still fires when either dies. It probes the real public path and, on
#   sustained failure, restarts nginx (the usual fix — flushes stale upstream
#   DNS) and only then, if needed, brings the backend back.
#
# WHY IT'S SAFE (a prior watchdog caused an all-day crashloop on 12-Jun):
#   * Acts ONLY on the real user-facing signal: public HTTPS /health.
#   * Requires TWO consecutive failures before touching anything (ignores
#     transient blips / a single slow tick).
#   * Stands down while a deploy/promote is running (pgrep deploy.sh) so it
#     never fights the deployer.
#   * Escalates gently: restart nginx first (cheap, safe, idempotent). Only if
#     that doesn't fix it does it `up -d` the backend.
#   * Rate-limited: nginx kick <= once / 5 min, backend kick <= once / 15 min,
#     so it can never enter a restart loop.
#   * Pure restart / `up -d` — never deletes data, never changes image tags.
set -uo pipefail

COMPOSE_FILE=/opt/shitaleco/docker-compose.prod.yml
ENV_FILE=/opt/shitaleco/.env
NGINX=shitaleco-nginx-1
HEALTH_URL=https://shital.org.uk/health
# Deep-health probe hits a real DB query (SELECT 1). Added after the
# 9–11 Dec 2026 incident where the liveness probe reported healthy but
# every DB call 500'd for 44h.
DEEP_HEALTH_URL=https://admin.shital.org.uk/api/v1/healthz/deep
ALERT_EMAIL=${ALERT_EMAIL:-admin@shirdisai.org.uk}
LOG=/var/log/shital-prod-watchdog.log
STATE=/run/shital-prod-watchdog

mkdir -p "$STATE"
ts()  { date -u +'%Y-%m-%dT%H:%M:%SZ'; }
log() { echo "[$(ts)] $*" >> "$LOG"; }

# 0. Stand down during an active deploy/promote — never fight the deployer.
#    The deployer runs deploy.sh; its process is visible in the host PID view.
if pgrep -f 'deploy\.sh' >/dev/null 2>&1; then
  exit 0
fi

# 1a. Shallow liveness — port 8000 responding at all?
code=$(curl -sk -o /dev/null -w '%{http_code}' -m 8 "$HEALTH_URL" 2>/dev/null || echo 000)

# 1b. Deep health — can the backend actually serve users? (DB SELECT 1).
#     This is the new signal added after the 9–11 Dec 44-hour silent
#     outage: shallow said 200, deep would have said 503.
deep_code=$(curl -sk -o /dev/null -w '%{http_code}' -m 10 "$DEEP_HEALTH_URL" 2>/dev/null || echo 000)

# Healthy = both shallow 200 AND deep 200. If deep is unhealthy the
# backend cannot process donations, kiosks, card readers — treat it
# the same as a full outage.
if [ "$code" = "200" ] && [ "$deep_code" = "200" ]; then
  rm -f "$STATE/fail" "$STATE/alert_sent"
  exit 0
fi

# 2. Require two consecutive failures before acting (~2-4 min of real downtime
#    on a 2-min cron), so a single transient blip is never enough.
if [ ! -f "$STATE/fail" ]; then
  echo "shallow=$code deep=$deep_code" > "$STATE/fail"
  log "health shallow=$code deep=$deep_code (1st failure — arming)"
  exit 0
fi
log "health shallow=$code deep=$deep_code (2nd consecutive failure — healing)"

# 2b. Fire ONE alert email per outage window (cleared on recovery).
#     Uses the installed `mail` command (mailx / ssmtp) or `sendmail`
#     if available. Silent if neither is installed — alerting is nice
#     to have, healing is the hard requirement.
if [ ! -f "$STATE/alert_sent" ]; then
  SUBJ="[SHITAL PROD] Backend unhealthy — watchdog healing"
  BODY="Watchdog detected sustained failure at $(ts)
  shallow /health   → $code
  deep /healthz/deep → $deep_code

Business impact: donations, kiosks, card readers, SSO, admin UI
cannot process until backend recovers.

Watchdog is attempting self-heal (nginx restart, then backend recreate).
Log: $LOG"
  if command -v mail >/dev/null 2>&1; then
    printf '%s\n' "$BODY" | mail -s "$SUBJ" "$ALERT_EMAIL" >/dev/null 2>&1 && touch "$STATE/alert_sent"
  elif command -v sendmail >/dev/null 2>&1; then
    { printf 'Subject: %s\nTo: %s\n\n%s\n' "$SUBJ" "$ALERT_EMAIL" "$BODY"; } \
      | sendmail -t >/dev/null 2>&1 && touch "$STATE/alert_sent"
  fi
  log "alert dispatched to $ALERT_EMAIL (if MTA configured)"
fi

now=$(date +%s)
kick_age() { local t; t=$(stat -c %Y "$1" 2>/dev/null || echo 0); echo $((now - t)); }

cd /opt/shitaleco 2>/dev/null || { log "cannot cd /opt/shitaleco — aborting"; exit 1; }
COMPOSE=(docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" -p shitaleco)

# 3. Heal strategy depends on which probe is failing.
#
#    • If deep is unhealthy but shallow is 200, the backend is alive
#      but can't talk to its DB (stale conn pool, DNS cache, postgres
#      restart). Restarting NGINX won't fix this — restart backend.
#    • Otherwise fall back to the historical path: nginx first, then
#      backend if nginx doesn't fix it.
if [ "$code" = "200" ] && [ "$deep_code" != "200" ]; then
  log "shallow OK but deep $deep_code — DB unreachable from backend; restarting backend"
  if [ "$(kick_age "$STATE/backend_kick")" -ge 600 ]; then
    "${COMPOSE[@]}" up -d --no-deps --force-recreate backend >>"$LOG" 2>&1
    touch "$STATE/backend_kick"
    sleep 15
    deep_code=$(curl -sk -o /dev/null -w '%{http_code}' -m 10 "$DEEP_HEALTH_URL" 2>/dev/null || echo 000)
    log "after backend recreate: deep=$deep_code"
    if [ "$deep_code" = "200" ]; then rm -f "$STATE/fail" "$STATE/alert_sent"; exit 0; fi
  else
    log "backend kick rate-limited (last $(kick_age "$STATE/backend_kick")s ago)"
  fi
fi

# 4. Step one: restart nginx to flush the stale upstream DNS. This is the
#    common fix and is cheap + safe + idempotent.
if [ "$(kick_age "$STATE/nginx_kick")" -ge 300 ]; then
  log "restarting nginx ($NGINX) to flush stale upstream"
  docker restart "$NGINX" >>"$LOG" 2>&1 || "${COMPOSE[@]}" up -d --no-deps nginx >>"$LOG" 2>&1
  touch "$STATE/nginx_kick"
  sleep 8
  code=$(curl -sk -o /dev/null -w '%{http_code}' -m 8 "$HEALTH_URL" 2>/dev/null || echo 000)
  deep_code=$(curl -sk -o /dev/null -w '%{http_code}' -m 10 "$DEEP_HEALTH_URL" 2>/dev/null || echo 000)
  log "after nginx restart: shallow=$code deep=$deep_code"
  if [ "$code" = "200" ] && [ "$deep_code" = "200" ]; then
    rm -f "$STATE/fail" "$STATE/alert_sent"; exit 0
  fi
else
  log "nginx kick rate-limited (last $(kick_age "$STATE/nginx_kick")s ago)"
fi

# 5. Still down: bring backend + nginx up. Heavier (backend boot runs schema
#    migrations), so limited to once / 15 min.
if [ "$(kick_age "$STATE/backend_kick")" -ge 900 ]; then
  log "still down after nginx restart — bringing backend + nginx up"
  "${COMPOSE[@]}" up -d --no-deps backend nginx >>"$LOG" 2>&1
  touch "$STATE/backend_kick"
else
  log "backend kick rate-limited (last $(kick_age "$STATE/backend_kick")s ago)"
fi

# 5. Keep the log bounded.
if [ -f "$LOG" ] && [ "$(wc -l < "$LOG")" -gt 2000 ]; then
  tail -n 2000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi
