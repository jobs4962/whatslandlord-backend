-- Apply before activating the property confirmation adapter. No backfill.
CREATE TABLE wl_notice_confirmations (
  consentId VARCHAR(64) PRIMARY KEY,
  companyId VARCHAR(64) NOT NULL,
  tenantId VARCHAR(64) NOT NULL,
  state VARCHAR(16) NOT NULL,
  scopeHash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin,
  messageSid VARCHAR(34) UNIQUE,
  recordedAt DATETIME(3) NOT NULL,
  updatedAt DATETIME(3) NOT NULL,
  INDEX notice_state (state, recordedAt)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
