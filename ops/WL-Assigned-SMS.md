# WhatsLandlord property SMS integration

Target is jobs4962/whatslandlord-backend at c8a64f3d24ec36568525bb65fa24ef6cf74d31a1. Apply this combined change once. It includes the existing assigned-number relay, tenant consent integration and tests. Do not stack the earlier SMS patches. Review concurrent changes to communications.routes.ts, auth, sessions and the existing voice bindings together. The patch leaves the other communications host methods, SIP retirement, chat, email, notification preferences and Twilio callbacks in place.

## Komal | Property server

1. Verify the base, apply in a review branch and run the build and isolated tests described in the package README. Keep ops/wl-assigned-sms.cjs, ops/resident-care.cjs and ops/wl-sms-contacts.cjs in the server image beside dist. Confirm src/routes and dist/routes resolve the same ../../ops paths. No mobile signing keys or provider client are needed.
2. On a disposable MySQL 8 schema, compare the existing ops/wl-property-sessions.sql against wl_property_sessions. Create only if absent. Review and apply ops/wl-sms-contacts.sql once. It adds two tables and six invalidation triggers on tenants, users and leases. Check existing triggers first. DDL can commit implicitly. Confirm the deployed tenant notification migration already provides tenants.smsOptIn and sms_consent_logs. Preserve both. Keep the existing JWT access and refresh secrets distinct, non-default and unchanged. The existing chat isolation and manager logout hosts must remain available.
3. Configure WL_PROPERTY_SESSIONS=durable and WL_RESIDENT_SMS_CARE=enabled. Use the approved property-01 Ed25519 private PKCS8 PEM encoded as WL_PROPERTY_SIGNING_KEY_B64 in the property server's secret manager only. Verify its existing public key on both Hetzner services. Keep outbound trusted HTTPS to property.whatslandlord.com. The resident path is /integrations/whatslandlord/resident/sms-care. The assigned-number paths are /integrations/whatslandlord/sms/{action}. The server signs them. No mobile request can set the company, actor, sender, destination, contact, lease, consent, operation result or evidence.
4. Use the automatic assignment and resident resolution described below. Connect an authenticated phone-ownership event source separately. Before rollout, verify the resident service supports signed BINDING and LOOKUP and the assigned service enforces the same PhoneNumberAssignment.id, lease, verification and receipt at reservation and dispatch. A registered sender in the Account Notification program alone cannot authorize support texts. Keep the manager composer off until the actual program and sender authorization, carrier suppression checks, tenant proof and app path all pass.
5. For manager integration enable WL_DIRECT_TENANT_MESSAGING=enabled and WL_ASSIGNED_SMS=enabled. Restart through the normal deployment process. Manager and resident must sign in afresh with POST /api/v1/auth/login. POST /api/v1/auth/refresh preserves the current session. Existing tokens without a sid do not gain one by refresh. POST /api/v1/communications/session/logout with {} retires a resident sid locally. Manager logout still requires the original communications host. Verify the session reconciliation owner remains active. This relay adds no worker.
6. Use exactly one delivery path. Replace separate GET /direct-sms/{tenantId} and POST /direct-sms/{tenantId}/send usage in this feature. Never fall back to a shared number or dual-send. Leave existing 3040 and voice routing untouched. The already delivered notice and reply must appear once in the assigned tenant's thread. Do not send another carrier test to prove this.

## Automatic assigned line and tenant resolution

The property server derives company and actor from its authenticated durable session. The tenant portal resolves the logged-in resident and scoped tenant row automatically. Manager requests select only a tenant ID. The relay verifies the active same-company account, unique phone and active lease. It sends a signed BINDING read to the existing resident care service. Hetzner returns the exact current assignment, named business and version. No app-team sender table, manual tenant association, number selection or per-user configuration is required.

BINDING and LOOKUP are private server operations on the same care path. The binding read contains only companyId, tenantId, residentId, sessionHash, role, managerId for a manager, issuedAt, nonce and input.action set to BINDING. Neither app client can invoke it. A trusted HTTPS response contains binding with assignmentId, sender and senderVersion, or binding set to null. A null response disables direct authorization. A timeout or malformed response cannot fall back to previously accepted data.

READ, ENABLE and LOOKUP carry the assignment ID and sender version alongside the trusted identity. The property server checks them again after contact resolution. A changed assignment, business name, version, phone, resident or lease invalidates prior ownership and opt-in evidence. The service still verifies the current assignment before dispatch. Withdrawal can use the last authenticated contact for the same company, tenant and resident even if the sender is gone. This exception applies only to DISABLE. Old contacts never authorize messages.

## Verified phone ownership

The reviewed property source has tenant and user phone fields but no verified ownership receipt or authenticated verification-event source. This patch adds storage, invalidation, lookup and a binding interface. It does not turn a phone edit, reply, login, order, notice preference or supplied flag into verification. No supplier account or provider key is included. Keep ENABLE unavailable until your trusted ownership integration can attest the current phone.

Use the server-only ownershipRegistry export in ops/wl-sms-contacts.cjs. Keep the normal application database identity read-only on ownership receipts with read, insert and update access on the contact cache. Limit verification writes to the existing trusted backend operating identity. The following calls are separate events.

```js
const {ownershipRegistry} = require('../../ops/wl-sms-contacts.cjs')
const registry = ownershipRegistry({
  prisma: trustedPrisma, isPropertySessionActive, readVerifiedEvent
})
const challengeScope = await registry.context(authenticatedResidentTokenClaims)
// Bind this scope in the existing trusted backend before independent verification.
const verifiedPhoneId = await registry.claim(authenticatedResidentTokenClaims, verificationReference)
// On an authenticated revocation of this verification, invalidate it once.
await registry.revoke(verifiedPhoneId)
```

Pass only access-token claims verified by authMiddleware. The signed-in resident must be active, belong to the company, uniquely own the tenant record and have a current durable login. The server matches one active lease, active property and linked occupied or under-maintenance unit. Duplicate active phones, conflicting leases and restored or deleted records are denied. The before-and-after reads recheck identity, contact and receipt. Changing the phone, tenant, owner, unit or lease invalidates the binding even if the change is reversed.

Implement readVerifiedEvent(reference) against an independently authenticated server event store. Never expose this function or the publisher as an app route. Bind the original challenge scope to a unique event reference before verification. Require current provider success and no revocation for the exact number and scope. Query the immutable challenge and authenticated ownership result together. Return exactly these fields from those records.

```js
({
  issuer, reference, verified: true, verifiedAt, validUntil,
  companyId, tenantId, residentId, phone, leaseId, contactVersion
})
```

The issuer is an approved lowercase server identifier. The reference is an opaque unique event string up to 256 characters. The phone is normalized US/Canada E.164 in the +1 numbering plan. All IDs and contactVersion are lowercase UUIDs. verifiedAt and validUntil are integer Unix milliseconds. A failed lookup or unknown verification must return no valid event. Do not trust a browser callback or use tenant preferences as the source. The registry checks the live actor and scope, deduplicates issuer/reference and allows one verification per current contact version. It retains old receipts. On lost ownership retire the exact verifiedPhoneId. Re-read context before accepting replacement evidence. An expired or revoked receipt requires new verification and a new resident choice.

The manager relay automatically uses the same care service for a server-only signed LOOKUP. Only a matching current receipt yields a signed direct object with residentId, leaseId, assignmentId, verifiedPhoneId, consentReceiptId and validUntil. The deadline is the earliest of the returned evidence expiry, lease end, durable session expiry, JWT expiry converted from seconds and issuedAt plus 90,000 ms. History, read and operation require no fresh consent lookup. smsOptIn describes account notices alone. Withdrawing either preference leaves the other unchanged. Carrier suppression still overrides sending.

## Nalini | Resident app

Use the resident bearer session, JSON and POST /api/v1/portal/tenant/sms-care. The existing GET and PUT /api/v1/portal/tenant/sms-consent remain the separate notification choice. Keep two-way support off by default and voluntary. Reuse Resident Profile. Show the named sender, masked phone, exact returned wording, terms and privacy links. Match phoneSuffix to the resident's displayed contact. A failed read is unavailable. Never assume opt-in.

| Action | Exact JSON body |
| --- | --- |
| Read on load or resume | {"action":"READ"} |
| Enable by explicit choice | {"action":"ENABLE","operation":"<new UUID>","expected":0,"version":"care-2026-12-31.1","token":"<from READ>"} |
| Withdraw | {"action":"DISABLE","operation":"<new UUID>"} |

Use the actual numeric revision from READ as expected. A successful response contains selected, suppressed, revision, version, token, wording, phoneSuffix, terms, privacy, reason and sendAllowed=false. Render wording verbatim, including the named sender, and show the masked number using phoneSuffix. The display challenge lasts ten minutes. It belongs to the current session, contact, verified phone, lease and disclosure. A challenge from an unverified READ cannot enable texting. Withdrawal needs no current sender, fresh phone proof or active lease. Keep it available while suppressed or when the current sender is missing. Re-read after any uncertain response. On 409 STALE, REPLAY or CONFLICT require a new explicit decision. On 409 SMS_SUPPRESSED keep enable disabled. A 403 DENIED or UNBOUND means check login, the current assignment and verification. Do not create local mappings to bypass it. Do not persist display tokens across accounts, logouts or contact changes.

## Manager app

Use POST /api/v1/communications/tenant/sms/{action} with one manager Authorization Bearer token and Content-Type application/json. No query parameters. The body is exactly {"tenantId":"<tenant UUID>","input":{...}}. All identifiers below are lowercase UUIDs. Use the active assigned businessNumber returned by eligibility. Do not register webhooks or call the signed server endpoints from mobile.

| Action | input | Result |
| --- | --- | --- |
| eligibility | {"channel":"SMS"} | allowed, reason when denied or channel when allowed, businessNumber when provided |
| threads | {"limit":25} | items with id, channel, lastMessageAt, unread |
| messages | {"conversationId":"<thread id>","limit":25} | items with id, conversationId, body, direction, createdAt, status and page-level nextCursor. Add cursor from nextCursor for another page. |
| read | {"messageId":"<displayed inbound id>"} | id, read. Submit within 15 minutes after displaying the inbound item in this login session. Fetch the page again if the view expires. |
| send | {"clientRequestId":"<unique id>","body":"<text>"} | Only after explicit Send and allowed=true. Length 1 to 1600 UTF-16 units. |
| operation | {"clientRequestId":"<same id>"} | Receipt with id, conversationId, clientRequestId, channel, direction, status and needsReconciliation, or 202 PENDING. |

Use exactly 25 for the page limit. Resident failures use error and manager failures use code. Persist clientRequestId before Send. On timeout, lost response, ambiguous 403 or 503, or 202 PENDING, check operation with that original ID after authorization. If a separate send encounters 409 OPERATION_PENDING, reconcile the earlier outstanding operation before proceeding. Do not poll the rejected second ID as though it were accepted. Never automatically submit another send. REQUEST_CONFLICT forbids reusing the ID for different content or scope. NOTICES_ONLY, REGISTRATION_REQUIRED, SENDER_AUTHORIZATION_REQUIRED, SMS_SUPPRESSED and DIRECT_CONSENT_REQUIRED keep Send disabled. A 400 indicates invalid input, 401 requires login and 403 denies access. COMMUNICATIONS_UNAVAILABLE means check property bindings and flags. SMS_UNAVAILABLE or CONSENT_UNAVAILABLE means the response could not safely be served.

## Rollback

Disable the app feature and WL_ASSIGNED_SMS, then disable WL_RESIDENT_SMS_CARE and restore the prior reviewed artifact and flags. Keep withdrawal support available for existing opt-ins through the service owner. Retire resident durable sessions before reverting to a manager-only release. Preserve the manager logout owner, all session data, receipts, contact revisions, audit evidence, assignments and existing callbacks. Keep the additive tables and invalidation triggers unless a separate migration is reviewed. Do not fall back to a legacy sender or change live numbers.
