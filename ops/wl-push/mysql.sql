-- Additive property database migration for MySQL 8. Review before applying.
-- Do not run against the communications PostgreSQL database.
CREATE TABLE wl_push_device (
  id CHAR(36) NOT NULL PRIMARY KEY,
  companyId CHAR(36) NOT NULL,
  userId CHAR(36) NOT NULL,
  sessionId CHAR(36) NOT NULL,
  installationId CHAR(36) NOT NULL,
  tokenHash CHAR(64) NOT NULL UNIQUE,
  sealedToken TEXT NULL,
  active BOOLEAN NOT NULL DEFAULT FALSE,
  activeInstallation CHAR(36) GENERATED ALWAYS AS (IF(active=1,installationId,NULL)) STORED,
  UNIQUE KEY wl_push_active_installation (activeInstallation),
  updatedAt BIGINT NOT NULL,
  INDEX wl_push_device_recipient (companyId,userId,active),
  INDEX wl_push_device_session (companyId,userId,sessionId,installationId)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE wl_push_delivery (
  id CHAR(36) NOT NULL PRIMARY KEY,
  deviceId CHAR(36) NOT NULL,
  companyId CHAR(36) NOT NULL,
  userId CHAR(36) NOT NULL,
  sessionId CHAR(36) NOT NULL,
  kind VARCHAR(8) NOT NULL,
  messageId CHAR(36) NOT NULL,
  conversationId CHAR(36) NOT NULL,
  state VARCHAR(12) NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  nextAt BIGINT NOT NULL,
  leaseUntil BIGINT NOT NULL DEFAULT 0,
  leaseToken CHAR(36) NULL,
  UNIQUE KEY wl_push_delivery_once (kind,messageId,deviceId),
  INDEX wl_push_delivery_ready (state,nextAt),
  INDEX wl_push_delivery_lease (state,leaseUntil)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;
