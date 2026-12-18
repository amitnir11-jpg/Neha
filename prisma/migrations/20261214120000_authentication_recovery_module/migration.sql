ALTER TABLE "password_reset_tokens"
ADD COLUMN "data" JSONB NOT NULL DEFAULT '{}';

ALTER TABLE "password_reset_tokens"
ADD COLUMN "adminTriggered" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "authentication_recovery_challenges" (
  "id" TEXT NOT NULL,
  "data" JSONB NOT NULL DEFAULT '{}',
  "challengeHash" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "username" TEXT,
  "codeHash" TEXT NOT NULL,
  "codeExpiresAt" TIMESTAMP(3) NOT NULL,
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "lockedUntil" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "emailVerifiedAt" TIMESTAMP(3),
  "questionKey" TEXT,
  "grantHash" TEXT,
  "grantExpiresAt" TIMESTAMP(3),
  "verifiedUserIds" JSONB NOT NULL DEFAULT '[]',
  "usedAt" TIMESTAMP(3),
  "requestIp" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "authentication_recovery_challenges_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "authentication_recovery_challenges_challengeHash_key"
ON "authentication_recovery_challenges"("challengeHash");
CREATE UNIQUE INDEX "authentication_recovery_challenges_grantHash_key"
ON "authentication_recovery_challenges"("grantHash");
CREATE INDEX "authentication_recovery_challenges_email_createdAt_idx"
ON "authentication_recovery_challenges"("email", "createdAt");
CREATE INDEX "authentication_recovery_challenges_requestIp_createdAt_idx"
ON "authentication_recovery_challenges"("requestIp", "createdAt");
CREATE INDEX "authentication_recovery_challenges_expiresAt_idx"
ON "authentication_recovery_challenges"("expiresAt");
