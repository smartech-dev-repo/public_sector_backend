-- Stored BVN/NIN answers, reused for IDENTITY_LOOKUP_RECORD_DAYS instead of calling the identity
-- provider again (Adhere can take ~50 s on a new number and charges every call). Rows are found
-- by a sha256 of the number; the number itself is not stored here.
CREATE TABLE "IdentityLookupRecord" (
    "id" TEXT NOT NULL,
    "lookupType" TEXT NOT NULL,
    "identityHash" CHAR(64) NOT NULL,
    "provider" TEXT NOT NULL,
    "result" JSONB NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastUsedAt" TIMESTAMP(3),
    "reuseCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IdentityLookupRecord_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "IdentityLookupRecord_lookupType_identityHash_key" ON "IdentityLookupRecord"("lookupType", "identityHash");
