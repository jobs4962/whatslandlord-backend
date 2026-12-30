-- Separate, additive migration. Apply once on approved MySQL only, before enabling.
CREATE TABLE wl_property_sessions (
  sessionId CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  userId VARCHAR(191) NOT NULL,
  companyId VARCHAR(191) NOT NULL,
  roleId VARCHAR(191) NOT NULL,
  state ENUM('ACTIVE','REVOKING','REVOKED') NOT NULL,
  expires BIGINT NOT NULL,
  updatedAt TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX wl_session_recovery (state,updatedAt),
  INDEX wl_session_owner (userId,companyId,state)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
