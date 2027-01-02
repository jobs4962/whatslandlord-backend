-- Additive MySQL 8 migration. Run once in the property schema before the v4 host.
-- Only the independent verification service writes wl_voice_devices.
CREATE TABLE wl_voice_devices (
  sessionId CHAR(36) NOT NULL PRIMARY KEY, companyId CHAR(36) NOT NULL, userId CHAR(36) NOT NULL,
  installationId CHAR(36) NOT NULL, deviceKey CHAR(71) NOT NULL,
  emailHash CHAR(64) NOT NULL, receipt CHAR(64) NOT NULL UNIQUE,
  verifiedAt BIGINT NOT NULL, validUntil BIGINT NOT NULL, revokedAt BIGINT NULL,
  CHECK (validUntil>verifiedAt), INDEX trust_expiry(validUntil)
) ENGINE=InnoDB DEFAULT CHARACTER SET ascii COLLATE ascii_bin;

-- Store the immutable scope for signed retirement. Never persist proof/credential/key material.
CREATE TABLE wl_voice_login (
  sessionId CHAR(36) NOT NULL PRIMARY KEY, companyId CHAR(36) NOT NULL, userId CHAR(36) NOT NULL,
  installationId CHAR(36) NOT NULL, deviceKey CHAR(71) NOT NULL,
  verifiedEmail VARCHAR(254) CHARACTER SET utf8mb4 NOT NULL,
  epochId CHAR(36) NOT NULL UNIQUE, expires BIGINT NOT NULL,
  phase ENUM('STARTING','CHALLENGE','CLAIMING','BOUND','REVOKING','REVOKED') NOT NULL,
  deadline BIGINT NOT NULL, changed TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX voice_recovery(phase,deadline), INDEX voice_owner(companyId,userId)
) ENGINE=InnoDB DEFAULT CHARACTER SET ascii COLLATE ascii_bin;

-- One short-lived reservation per operation. Only hashes of phone numbers enter this table.
CREATE TABLE wl_voice_call (
  operation CHAR(36) PRIMARY KEY, companyId CHAR(36) NOT NULL, userId CHAR(36) NOT NULL,
  epochId CHAR(36) NOT NULL, contactId CHAR(36) NOT NULL, binding CHAR(64) NOT NULL,
  expires BIGINT NOT NULL, created BIGINT NOT NULL,
  phase ENUM('PREVIEW','SUBMITTING','RESERVED','UNKNOWN','OUTCOME') NOT NULL,
  disposition VARCHAR(48), started VARCHAR(32), finished VARCHAR(32), seconds INT,
  INDEX history(companyId,userId,created), INDEX preview_expiry(phase,expires)
) ENGINE=InnoDB DEFAULT CHARACTER SET ascii COLLATE ascii_bin;
