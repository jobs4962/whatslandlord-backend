-- Private communications reader. $1 company, $2 property user, $3 owner session,
-- $4 owner token digest. Only an authenticated server binding may supply them.
SELECT b."organizationId", u.id AS "communicationsUserId", b.detail->>'company' AS "companyId",
 b.detail->>'app' AS "userId", s.id AS "sessionId", n.id AS "phoneNumberId",
 n.e164 AS "businessE164", e.id AS "endpointId", e."extensionNumber" AS extension,
 o.detail->>'requestId' AS "orderId", a."inboundEnabled",
 LEAST(s."expiresAt",clock_timestamp()+interval '30 seconds') AS "validUntil"
FROM "CommunicationReceipt" b
JOIN "Organization" g ON g.id=b."organizationId" AND g.status='ACTIVE'
JOIN "User" u ON u.id::text=b.detail->>'actor' AND u.status='ACTIVE'
JOIN "Membership" m ON m."organizationId"=g.id AND m."userId"=u.id
JOIN "Session" s ON s."userId"=u.id AND s.id=$3::uuid AND s."tokenHash"=$4
 AND s."revokedAt" IS NULL AND s."expiresAt">clock_timestamp()
JOIN "CommunicationReceipt" o ON o."organizationId"=g.id AND o.source='NUMBER_ORDER_V1'
 AND o.status IN ('CONFIGURED','PARTIAL') AND o.detail->'scope'->>'company'=$1
 AND o.detail->'scope'->>'app'=$2 AND o.detail->'scope'->>'actor'=u.id::text
 AND o.detail->'scope'->>'org'=g.id::text AND o.detail->'scope'->>'link'=b.detail->>'link'
 AND o.detail->'scope'->>'plan'=b.detail->>'plan' AND o.detail->'services'->>'callerId'='CONFIGURED'
JOIN "PhoneNumber" n ON n."organizationId"=g.id AND n.id::text=o.detail->>'numberId'
 AND n.status='ACTIVE' AND n."voiceEnabled" AND n.e164=o.detail->>'e164'
 AND n."providerRef"=o.detail->>'confirmedRef' AND n."providerAccountId"::text=o.detail->>'account'
JOIN "PhoneNumberAssignment" a ON a."phoneNumberId"=n.id AND a."organizationId"=g.id
 AND a."userId"=u.id AND a."targetType"='USER' AND a."isPrimary"
JOIN "CallerIdAuthorization" c ON c."organizationId"=g.id AND c."phoneNumberId"=n.id
 AND c."userId"=u.id AND c.enabled AND c."isDefault"
JOIN "TelephonyEndpoint" e ON e."organizationId"=g.id AND e."userId"=u.id
 AND e."extensionNumber"=o.detail->>'extension' AND e.status='ACTIVE'
WHERE b.source='NUMBER_BUYER' AND b.status='BOUND' AND b.detail->>'org'=g.id::text
 AND b.detail->>'company'=$1 AND b.detail->>'app'=$2
LIMIT 2
