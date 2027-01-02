# WhatsLandlord chat notifications v2

## Komal — property API

1. Follow START-HERE.md in the update. Use the installer once on the target branch. A team with v1 already applied should retain all existing device and delivery tables.
2. After applying, use a disposable checkout with Node 24, Git, Docker and an existing local `mysql:8.0` image. Keep the test checkout free of environment files and live credentials. The fixture creates a dedicated loopback database, runs the server's chat handlers without startup migrations, simulates FCM and removes its own container.

```sh
node ops/wl-push/verify.mjs
npm ci
npm run build
node --test tests/*.test.cjs ops/wl-push/*.test.mjs
node ops/wl-push/run-mysql-test.mjs --property
```

3. Review the existing `ops/wl-property-sessions.sql` and the additive `ops/wl-push/mysql.sql` in the property MySQL 8 database. Reuse an existing equivalent registry and queue if already present. Apply only the missing structures through the approved migration path with a backup. MySQL DDL can commit implicitly. The fixture creates its own schema. Never run the fixture against a server database.
4. Keep `ops/wl-push` alongside `dist` in the API and worker deployment. The app already owns login and authorization. Keep `WL_PROPERTY_SESSIONS=durable` and `WL_TENANT_CHAT_SESSIONS=enabled` on the API regardless of the push setting. Configure the existing distinct access and refresh secrets, and a dedicated random 32-byte key encoded as standard Base64 in `WL_PUSH_KEY_B64`. Both processes must read the same key. Set `WL_PUSH_PROJECT_ID` to the approved Firebase project ID. The worker verifies it against the initialized Firebase app. No keys belong in the app, chat, logs or this package.
5. Bind the existing worker using WORKER.md, then enable `WL_MESSAGE_PUSH=enabled` in the matched API and worker during integration. Restart through the team’s release procedure. Users must sign in again to obtain a durable session. Tenant push sessions work independently of SMS consent. Keep the Direct SMS sending gate unchanged.

The patch puts message creation, conversation timestamp and alert queue writes in one transaction. Both HTTP and Socket.IO sends use the same chat service. With push on or off, primary managers and active tenants receive tenant-chat events through current authorized sockets. A company room or a room join alone cannot grant access. The existing app still owns chat history and unread counts. Legacy owner, staff and co-manager paths have no new push support.

## Nalini — Android

Use the current property API prefix. Send one current property bearer token in the Authorization header, JSON with the indicated fields only, and no query string. The backend derives the user, role, company and login.

| When | Request | Body | Success |
| --- | --- | --- | --- |
| Sign-in, app startup after login, or FCM token refresh | `POST /api/v1/push/devices` | `{"installationId":"<lowercase UUID>","token":"<current FCM registration token>"}` | 200 with `{"registered":true}` |
| Before logout, account switch or local push withdrawal | `DELETE /api/v1/push/devices` | `{"installationId":"<same UUID>"}` | 204 with no body |
| Invalidate login | `POST /api/v1/communications/session/logout` | `{}` | Existing revocation response |

- Generate one random UUID per app installation. Keep it private and stable across token refreshes. Serialize refresh requests so an older response cannot overwrite a newer token. Avoid restoring an installation ID from another device. Discard in-flight callbacks when the account changes.
- On 400, correct the request. On 401 or 403, refresh or sign in again as appropriate. On 404, the release switch is off or the route is absent. On 409, finish prior logout before reuse. Retry a 503 with bounded backoff only for the current session. A failed device removal must never prevent session logout. Clear local notifications, stop socket subscriptions and clear old identity state on sign-out.
- Obtain notification permission where required. Create the `wl_messages` channel with the intended sound before registration. Respect system settings. In the foreground, merge Socket.IO and FCM by `kind + messageId`. Suppress an extra alert for the open conversation. Use the same key as the Android notification tag. One alert per event is the target.
- The visible alert is **WhatsLandlord / New message**. Data fields are `kind` (`CHAT` or `SMS`), `messageId` and `conversationId`. The payload contains no message text or phone number. Treat identifiers as navigation hints. Recheck the current account and fetch authorized data on every tap. If access changed, show no previous content.
- For `CHAT`, open the current authorized conversation through the existing chat API. For `SMS`, resolve the current assigned tenant thread through the existing SMS API. Never insert an SMS into chat. If the mapping cannot be resolved, open the authorized SMS inbox without guessing a tenant. Notifications do not enable SMS sending.

## Acceptance and rollback

Use two approved accounts in one company and a separate company. Verify foreground, background, normal app closure, locked screen, permission denial, token refresh, logout, reconnect and account change. Test both directions. Check that recipients see one alert, the sender and other accounts see none, the tap opens the intended thread and no prior account content appears. A force-stopped app can require reopening. An alert already handed to the OS cannot be recalled by a later logout.

Report the property commit, worker revision, signed app build, test time, scenario, sanitized status and pass/fail. Never include a token, phone number, private message, key or customer screenshot. Distinguish queued, FCM accepted, displayed and opened.

Pause the worker and disable WL_MESSAGE_PUSH on both services. Keep durable sessions and WL_TENANT_CHAT_SESSIONS enabled. Retain v2 authorization controls. Use the restore checks in VERIFICATION.md before restarting. Never replay an uncertain submission automatically.
