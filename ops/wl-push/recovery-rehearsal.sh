#!/bin/bash
# Called only by the disposable fixture, inside its local mysql:8.0 container.
set -euo pipefail
[[ "$MYSQL_DATABASE" =~ ^wl_push_test_[a-f0-9]{32}$ && "$MYSQL_USER" = push_test ]]
export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"
sql() { mysql --batch --skip-column-names -uroot "$@"; }
copy=wl_push_recovery_trial
[[ "$(sql -e 'SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name="wl_push_recovery_trial"')" = 0 ]]
sql -e "CREATE DATABASE $copy"
# Simulate outstanding delivery states without submitting anything to a provider.
for status in RETRY LEASED SENDING UNKNOWN FAILED; do
  sql "$MYSQL_DATABASE" -e "INSERT INTO wl_push_delivery
    SELECT UUID(), deviceId,companyId,userId,sessionId,kind,UUID(),conversationId,'$status',1,nextAt,leaseUntil,leaseToken
    FROM wl_push_delivery WHERE state='PENDING' LIMIT 1"
done
inventory() {
  sql "$1" -e "SELECT state,COUNT(*) FROM wl_push_delivery GROUP BY state ORDER BY state;
    SELECT active,COUNT(*) FROM wl_push_device GROUP BY active ORDER BY active"
}
before=$(inventory "$MYSQL_DATABASE")
# The snapshot flows directly to an empty schema on tmpfs.
mysqldump -uroot --no-tablespaces --single-transaction --skip-lock-tables --set-gtid-purged=OFF   --skip-add-drop-table "$MYSQL_DATABASE" wl_push_device wl_push_delivery | sql "$copy"
[[ "$(inventory "$copy")" = "$before" ]]
for table in wl_push_delivery wl_push_device; do
  a=$(sql "$MYSQL_DATABASE" -e "CHECKSUM TABLE $table EXTENDED" | cut -f2)
  b=$(sql "$copy" -e "CHECKSUM TABLE $table EXTENDED" | cut -f2)
  [[ "$a" =~ ^[0-9]+$ && "$a" = "$b" ]]
done
# Original has advanced after the snapshot. Its result cannot be inferred from the backup.
sql "$MYSQL_DATABASE" -e "UPDATE wl_push_delivery SET state='ACCEPTED' WHERE state='PENDING'"
[[ "$(sql "$copy" -e "SELECT COUNT(*) FROM wl_push_delivery WHERE state='PENDING'")" = 1 ]]
# Quarantine only in the isolated copy. Preserve the source snapshot and its evidence.
eligible=$(sql "$copy" -e "SELECT COUNT(*) FROM wl_push_delivery WHERE state IN ('PENDING','RETRY','LEASED','SENDING','UNKNOWN')")
terminal=$(sql "$copy" -e "SELECT COUNT(*) FROM wl_push_delivery WHERE state IN ('CANCELLED','ACCEPTED','FAILED')")
[[ "$eligible" -ge 5 && "$terminal" -ge 3 ]]
hold() {
  sql "$copy" -e "START TRANSACTION;
    UPDATE wl_push_delivery SET state='UNKNOWN',leaseToken=NULL,leaseUntil=0
      WHERE state IN ('PENDING','RETRY','LEASED','SENDING');
    UPDATE wl_push_device SET active=0, sealedToken=NULL WHERE active=1 OR sealedToken IS NOT NULL;
    COMMIT;"
}
hold
once=$(inventory "$copy")
hold
[[ "$once" = "$(inventory "$copy")" ]]
[[ "$(sql "$copy" -e "SELECT COUNT(*) FROM wl_push_device WHERE active=1 OR sealedToken IS NOT NULL")" = 0 ]]
[[ "$(sql "$copy" -e "SELECT COUNT(*) FROM wl_push_delivery WHERE state='UNKNOWN'")" = "$eligible" ]]
[[ "$(sql "$copy" -e "SELECT COUNT(*) FROM wl_push_delivery WHERE state IN ('CANCELLED','ACCEPTED','FAILED')")" = "$terminal" ]]
[[ "$(sql "$copy" -e "SELECT COUNT(*) FROM wl_push_delivery WHERE state IN ('PENDING','RETRY','LEASED','SENDING')")" = 0 ]]
echo 'PASS MySQL dump, independent schema restore, table checksums, uncertain-delivery hold, retired registrations and repeat recovery'
