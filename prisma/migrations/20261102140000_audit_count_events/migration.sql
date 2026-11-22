CREATE TABLE "audit_count_events" (
    "id" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "dealerCode" TEXT NOT NULL,
    "auditId" TEXT NOT NULL,
    "partNumber" TEXT NOT NULL,
    "binLocation" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "countMode" TEXT NOT NULL,
    "uniqueItemKey" TEXT,
    "quantity" DOUBLE PRECISION NOT NULL,
    "dlcSnapshot" DOUBLE PRECISION NOT NULL,
    "pricePolicy" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "userRole" TEXT NOT NULL,
    "approvedByUserId" TEXT,
    "approvedByUsername" TEXT,
    "approvedAt" TIMESTAMP(3),
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_count_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "audit_count_events_eventKey_key" ON "audit_count_events"("eventKey");
CREATE UNIQUE INDEX "audit_count_events_item_scope_key"
    ON "audit_count_events"("dealerCode", "auditId", "uniqueItemKey");
CREATE INDEX "audit_count_events_scope_time_idx"
    ON "audit_count_events"("dealerCode", "auditId", "partNumber", "binLocation", "timestamp");
