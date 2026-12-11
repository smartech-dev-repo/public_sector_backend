-- Client login PIN override: an admin sets up a PIN for an IPPIS client from the back office,
-- skipping onboarding, once a second admin approves. The client then signs in with phone + PIN.
CREATE TABLE "ClientLoginPin" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "pinHash" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "pinSetAt" TIMESTAMP(3) NOT NULL,
    "requestedById" TEXT NOT NULL,
    "approvedById" TEXT NOT NULL,
    "disabledAt" TIMESTAMP(3),
    "disabledById" TEXT,
    "disabledReason" TEXT,
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClientLoginPin_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ClientLoginPin_clientId_key" ON "ClientLoginPin"("clientId");

ALTER TABLE "ClientLoginPin" ADD CONSTRAINT "ClientLoginPin_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ClientLoginPin" ADD CONSTRAINT "ClientLoginPin_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ClientLoginPin" ADD CONSTRAINT "ClientLoginPin_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ClientLoginPin" ADD CONSTRAINT "ClientLoginPin_disabledById_fkey" FOREIGN KEY ("disabledById") REFERENCES "AdminUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Which onboardings were skipped by an admin (no BVN/NIN check, no face match).
ALTER TABLE "ClientOnboarding" ADD COLUMN "onboardingBypassedAt" TIMESTAMP(3);
ALTER TABLE "ClientOnboarding" ADD COLUMN "onboardingBypassedById" TEXT;

-- Permissions, granted to SUPER_ADMIN straight away so the feature works after deploy.
INSERT INTO "Permission" ("id", "key", "description") VALUES
  (gen_random_uuid()::text, 'client-pins:read', 'Search IPPIS clients and see who has a login PIN set up'),
  (gen_random_uuid()::text, 'client-pins:manage', 'Request a client login PIN (skipping onboarding), request a PIN change or re-enable, and disable a PIN'),
  (gen_random_uuid()::text, 'approvals:client-pins', 'Approve client login PIN set-ups, PIN changes and re-enables')
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r, "Permission" p
WHERE r."name" = 'SUPER_ADMIN' AND p."key" IN ('client-pins:read', 'client-pins:manage', 'approvals:client-pins')
ON CONFLICT DO NOTHING;
