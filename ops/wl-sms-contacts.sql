-- New tables only. MySQL 8. Review on a disposable schema first.
-- The application reads the live assignment from Hetzner. Only a previously
-- authenticated contact is retained for offline-to-assignment withdrawal.
-- The trusted phone verification writer alone can create and revoke receipts.
CREATE TABLE wl_sms_contacts (
  tenantId CHAR(36) PRIMARY KEY,
  companyId CHAR(36) NOT NULL,
  residentId CHAR(36) NOT NULL,
  senderVersion CHAR(36) NOT NULL,
  assignmentId CHAR(36) NOT NULL,
  sender VARCHAR(100) NOT NULL,
  phone VARCHAR(16) NOT NULL,
  leaseId CHAR(36),
  contactVersion CHAR(36) NOT NULL UNIQUE,
  invalidated BOOLEAN NOT NULL DEFAULT FALSE,
  INDEX wl_sms_resident (residentId),
  INDEX wl_sms_lease (leaseId),
  INDEX wl_sms_company (companyId)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE wl_sms_verified_phones (
  verifiedPhoneId CHAR(36) PRIMARY KEY,
  eventHash CHAR(64) NOT NULL UNIQUE,
  contactVersion CHAR(36) NOT NULL UNIQUE,
  companyId CHAR(36) NOT NULL,
  tenantId CHAR(36) NOT NULL,
  residentId CHAR(36) NOT NULL,
  phone VARCHAR(16) NOT NULL,
  leaseId CHAR(36) NOT NULL,
  verifiedAt BIGINT NOT NULL,
  validUntil BIGINT NOT NULL,
  revokedAt BIGINT,
  CHECK (validUntil > verifiedAt)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

-- Invalidate even when values are subsequently changed back before the next read.
-- Do not alter the property rows, notification preferences or historical receipts.
CREATE TRIGGER wl_sms_tenant_update AFTER UPDATE ON tenants FOR EACH ROW
  UPDATE wl_sms_contacts SET invalidated=TRUE WHERE tenantId=OLD.id AND
  (NOT (NEW.phone <=> OLD.phone) OR NOT (NEW.companyId <=> OLD.companyId) OR
   NOT (NEW.email <=> OLD.email) OR NOT (NEW.unitId <=> OLD.unitId) OR NEW.status<>OLD.status);
CREATE TRIGGER wl_sms_user_update AFTER UPDATE ON users FOR EACH ROW
  UPDATE wl_sms_contacts SET invalidated=TRUE WHERE residentId=OLD.id AND
  (NOT (NEW.companyId <=> OLD.companyId) OR NOT (NEW.email <=> OLD.email) OR
   NOT (NEW.roleId <=> OLD.roleId) OR NEW.status<>OLD.status);
CREATE TRIGGER wl_sms_lease_update AFTER UPDATE ON leases FOR EACH ROW
  UPDATE wl_sms_contacts SET invalidated=TRUE WHERE leaseId=OLD.id AND
  (NOT (NEW.companyId <=> OLD.companyId) OR NEW.tenantId<>OLD.tenantId OR
   NOT (NEW.unitId <=> OLD.unitId) OR NEW.propertyId<>OLD.propertyId OR NEW.status<>OLD.status OR
   NEW.startDate<>OLD.startDate OR NEW.endDate<>OLD.endDate);
CREATE TRIGGER wl_sms_tenant_remove AFTER DELETE ON tenants FOR EACH ROW
  UPDATE wl_sms_contacts SET invalidated=TRUE WHERE tenantId=OLD.id;
CREATE TRIGGER wl_sms_user_remove AFTER DELETE ON users FOR EACH ROW
  UPDATE wl_sms_contacts SET invalidated=TRUE WHERE residentId=OLD.id;
CREATE TRIGGER wl_sms_lease_remove AFTER DELETE ON leases FOR EACH ROW
  UPDATE wl_sms_contacts SET invalidated=TRUE WHERE leaseId=OLD.id;
