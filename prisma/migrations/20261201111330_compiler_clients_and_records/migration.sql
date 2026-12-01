-- CreateTable
CREATE TABLE "compiler_clients" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "keyPrefix" TEXT NOT NULL,
    "rateLimit" INTEGER NOT NULL DEFAULT 60,
    "note" TEXT,
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rotatedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "compiler_clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "compile_records" (
    "id" SERIAL NOT NULL,
    "jobId" TEXT NOT NULL,
    "client" TEXT NOT NULL,
    "source" TEXT,
    "engine" TEXT NOT NULL,
    "userId" INTEGER,
    "projectUid" TEXT,
    "outcome" TEXT NOT NULL,
    "queuedMs" INTEGER NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "files" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "compile_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "compiler_clients_name_key" ON "compiler_clients"("name");

-- CreateIndex
CREATE UNIQUE INDEX "compiler_clients_keyHash_key" ON "compiler_clients"("keyHash");

-- CreateIndex
CREATE UNIQUE INDEX "compile_records_jobId_key" ON "compile_records"("jobId");

-- CreateIndex
CREATE INDEX "compile_records_finishedAt_idx" ON "compile_records"("finishedAt");

-- CreateIndex
CREATE INDEX "compile_records_client_finishedAt_idx" ON "compile_records"("client", "finishedAt");

-- CreateIndex
CREATE INDEX "compile_records_userId_finishedAt_idx" ON "compile_records"("userId", "finishedAt");
