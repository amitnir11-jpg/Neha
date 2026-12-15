CREATE TABLE IF NOT EXISTS "recovery_settings" (
  "id" TEXT NOT NULL,
  "data" JSONB NOT NULL DEFAULT '{}',
  "settingKey" TEXT NOT NULL,
  "questionKey" TEXT NOT NULL,
  "answerHash" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "recovery_settings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "recovery_settings_settingKey_key" ON "recovery_settings"("settingKey");
