# Worker binding and incoming SMS

Komal should attach this module to the existing property notification worker. The reviewed property checkout has no initialized Firebase Admin client and no verified mobile push scheduler. The adapter accepts the worker’s initialized Firebase Admin app and the SDK’s `getMessaging` function. It never schedules itself, sends SMS or changes subscriptions.

## Bind once at process startup

The following example assumes the worker shares the built property backend’s root. Keep the Firebase project and credentials in the trusted worker environment. Initialize Firebase Admin once using the existing secret manager and the project registered to the signed Android app. Set the Firebase app’s explicit `projectId` to the approved value. Use the same `WL_PUSH_PROJECT_ID`, `WL_MESSAGE_PUSH`, `WL_PROPERTY_SESSIONS` and `WL_PUSH_KEY_B64` in the matching services. Disable request and query body logging.

```js
const { bindWorker } = require('./ops/wl-push/worker.cjs')
const { getMessaging } = require('firebase-admin/messaging')
const prisma = require('./dist/config/database.js').default
const { computeCompanySubscriptionState } = require('./dist/services/auth.service.js')
const { communicationsKeysReady } = require('./dist/config/env.js')

function attachMessagePush(firebaseApp, lookupInbound) {
  return bindWorker({
    prisma, computeCompanySubscriptionState,
    keysReady: communicationsKeysReady,
    firebaseApp, getMessaging, lookupInbound
  })
}
```

- Call `await push.tick(20)` once per existing worker cycle outside the HTTP request context. Await each batch and observe returned counts. It processes up to 20 items and returns early if empty. Multiple workers can claim different rows safely. Keep one scheduling owner.
- If the existing worker lacks Firebase Admin, add the approved SDK to that service before activation. Never put service credentials in the Android build. Missing or mismatched configuration must block activation.
- On a project change, retire the old device registry and obtain fresh tokens. Never silently change the encryption key. Retire registrations and require re-registration or perform a versioned key migration.
- Start with a supervised staging user. Verify a fresh login, test token registration, one authorized chat, one vendor acceptance and one displayed alert. Use the same signed application and Firebase project throughout. A provider ID only indicates acceptance.

## Existing assigned-number inbox

The release switch for app alerts grants no authority to send conversational SMS. Leave 3056 under its existing account-notification rules. The incoming SMS adapter is optional and stays inactive without a trusted lookup. Chat can be integrated first. The pinned checkout does not expose a verified, complete inbox-to-manager view. The property team must supply that binding using their authoritative identity and the communications service’s verified receipt. Do not query or create a competing chat, read by phone number alone or introduce a second inbound webhook.

After signature validation, deduplication, persistence and assignment resolution, the existing private consumer can enqueue a reference in its property transaction. `saved` below means the verified, already persisted inbox item. No client or raw webhook values go directly into this method.

```js
await push.enqueueInbound(tx, {
  kind: 'SMS',
  companyId: saved.companyId,
  messageId: saved.messageId,
  conversationId: saved.conversationId
})
```

Implement `lookupInbound(tx, ref)` in that consumer using the same read permissions as the assigned-line inbox. The function must return an array with exactly one authorized match. The adapter reads it during enqueue and again immediately before dispatch. Return an empty array when the predicate no longer holds. Let transient database failures throw so the worker can retry. For a cross-database consumer, acknowledge the upstream event only after the property transaction commits. Duplicate event processing uses the existing unique delivery key.

| Field in the lookup result | Required evidence |
| --- | --- |
| `companyId`, `messageId`, `conversationId` | Exact match to the company and persisted SMS message and thread. Use the SMS thread identifier. |
| `managerId` | Current authorized property user UUID assigned to this business line. Never use a contact, lease, tenant or communications user ID as a substitute. |
| `direction`, `channel`, `status` | `INBOUND`, `SMS`, `RECEIVED` from the saved message. |
| `receipt` | `PROCESSED` from the verified inbound provider receipt tied to that message and account. |
| `binding`, `assignmentCurrent` | `BOUND` and Boolean true only for the exact authorized thread and unchanged number assignment. Reject reassigned numbers, ambiguous senders and expired links. |
| `recipientAuthorized`, `isControl`, `read` | Boolean true, false and false respectively. Require current inbox permission. Reject STOP, HELP and other carrier commands, outbound notices, read items and unsupported attachments. |

These fields describe the lookup result required by this adapter. They are derived by the backend, never accepted as permission flags from the mobile app. The integration suite supplies synthetic proof and verifies rejection of duplicate candidates, another company, outbound messages, commands and revoked access.

## Operations

- Monitor delivery state counts, queue age, expired claims, terminal failures and permission denials. Exclude tokens, message bodies, authentication values and phone numbers from monitoring.
- A claim lasts two minutes. Before provider submission, an expired claim can be recovered. An uncertain provider result or an abandoned in-flight send is held as `UNKNOWN`. Investigate before manually replaying. An accepted send with a failed receipt write returns `receipt_pending` and is held for reconciliation.
- Explicit transient rejection has backoff and a five-attempt ceiling. A permanently unregistered token is retired. A fresh registration uses the authenticated installation and the current login. Rotation or rebinding cancels the old device’s pending work.
- On rollback stop the worker, disable the switch, preserve pending evidence and reconcile the backlog before resuming. No campaign, sender or billing change is part of this package.
